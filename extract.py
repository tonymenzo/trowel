#!/usr/bin/env python3
"""Extract line-level authorship and rework history from git repositories.

For every non-merge commit C (with first parent P) we compute:

  * lines added by C's author
  * lines removed by C, attributed to whoever *originally wrote* them
    (``git blame -w -M -C`` on P restricted to the removed ranges), together
    with how old those lines were

From the per-commit records we also build an ownership ledger (surviving
lines per author over time) and validate its end state against a blame of
the head revision.

Surviving lines are also tracked as strata: bands keyed by author and by
where the lines came from, in three groupings. ``month`` is the month the
lines were written, ``commit`` the commit that wrote them, and ``release``
the first tag that contains that commit ("unreleased" if none does yet).

Only read-only git commands are run against the analysed repositories.

Usage:  python3 extract.py [--config config.json] [--repo NAME] [--jobs N] [--data DIR]
Output: DIR/<repo>.json, default data/   (cached per-commit results live in .cache/)
"""
from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent
EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
SHA_RE = re.compile(r"^[0-9a-f]{40} ")
SEP = "\x1f"
SCHEMA = 4  # bump when per-commit cache records change shape


def month(t: int) -> str:
    return time.strftime("%Y-%m", time.gmtime(t))


# Notebooks are diffed and blamed as the source of their code cells only, via a
# textconv filter supplied on the command line (nothing is written to the repo).
ATTRS = ROOT / ".gitattributes-trowel"
GIT_CFG = ["-c", f"core.attributesFile={ATTRS}",
           "-c", f"diff.ipynb.textconv={shlex.quote(sys.executable)} {shlex.quote(str(ROOT / 'nbsource.py'))}"]


def git(repo: str, *args: str) -> str:
    if not ATTRS.exists():
        ATTRS.write_text("*.ipynb diff=ipynb\n")
    r = subprocess.run(["git", *GIT_CFG, "-C", repo, *args], capture_output=True,
                       text=True, errors="replace")
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args[:3])}… failed: {r.stderr.strip()[:300]}")
    return r.stdout


# --------------------------------------------------------------------------
# identity & file filtering
# --------------------------------------------------------------------------
class Identity:
    """Map (name, email) to a canonical author. Alias entries containing "@"
    are exact emails or fnmatch patterns (e.g. ``ada@*.example.edu``); any
    other entry is an author name, matched case-insensitively. Names let a
    public config avoid listing anyone's email address.

    ``credit`` maps commit-sha prefixes to an author, for commits whose git
    author is not who wrote the code (e.g. a maintainer importing someone
    else's work); lines that originate in those commits are credited there."""

    def __init__(self, aliases: dict[str, list[str]], credit: dict[str, str] | None = None):
        self.credit = [(k.lower(), v) for k, v in (credit or {}).items()]
        emails = [(e.lower(), n) for n, es in aliases.items() for e in es if "@" in e]
        self.by_email = {e: n for e, n in emails if not set(e) & set("*?[")}
        self.patterns = [(e, n) for e, n in emails if set(e) & set("*?[")]
        self.by_name = {e.lower(): n for n, es in aliases.items() for e in es if "@" not in e}

    def __call__(self, name: str, email: str, sha: str = "") -> str:
        for prefix, who in self.credit:
            if sha.startswith(prefix):
                return who
        email = email.strip("<>").lower()
        if email in self.by_email:
            return self.by_email[email]
        if name.strip().lower() in self.by_name:
            return self.by_name[name.strip().lower()]
        for pat, canon in self.patterns:
            if fnmatch.fnmatch(email, pat):
                return canon
        if "[bot]" in name or email.endswith("[bot]@users.noreply.github.com"):
            return "bots"
        return name.strip() or email


class PathFilter:
    def __init__(self, include_ext: list[str], exclude_glob: list[str]):
        self.ext = {e.lower() for e in include_ext}
        self.exclude = exclude_glob

    def __call__(self, path: str) -> bool:
        ext = path.rsplit(".", 1)[-1].lower() if "." in path.rsplit("/", 1)[-1] else ""
        if ext not in self.ext:
            return False
        p = "/" + path
        return not any(fnmatch.fnmatch(p, g) or fnmatch.fnmatch(path, g) for g in self.exclude)


# --------------------------------------------------------------------------
# diff + blame
# --------------------------------------------------------------------------
def diff_path(field: str) -> str | None:
    """Path from a ---/+++ header: git appends a tab to names containing spaces
    and C-quotes names with unusual characters."""
    field = field.rstrip("\t")
    if field == "/dev/null":
        return None
    if field.startswith('"') and field.endswith('"'):
        field = field[1:-1].encode("latin-1", "backslashreplace").decode("unicode_escape").encode("latin-1").decode("utf-8", "replace")
    return field[2:]  # drop a/ or b/


def parse_diff(text: str, keep) -> list[dict]:
    """Parse `git diff --unified=0` into per-file added counts and removed ranges."""
    files, cur = [], None
    for line in text.splitlines():
        if line.startswith("diff --git "):
            cur = {"old": None, "new": None, "added": 0, "added_ranges": [], "removed": [], "binary": False}
            files.append(cur)
        elif cur is None:
            continue
        elif line.startswith("--- "):
            cur["old"] = diff_path(line[4:])
        elif line.startswith("+++ "):
            cur["new"] = diff_path(line[4:])
        elif line.startswith("Binary files"):
            cur["binary"] = True
        elif line.startswith("@@"):
            m = HUNK_RE.match(line)
            if m:
                a, b = int(m.group(1)), int(m.group(2) or 1)
                d = int(m.group(4)) if m.group(4) is not None else 1
                if b > 0:
                    cur["removed"].append((a, b))
                cur["added"] += d
                if d > 0:
                    cur["added_ranges"].append((int(m.group(3)), d))
    out = []
    for f in files:
        path = f["new"] or f["old"]
        if f["binary"] or path is None or not keep(path):
            continue
        out.append(f)
    return out


def blame_lines(repo: str, rev: str, path: str, ranges: list[tuple[int, int]] | None,
                ident: Identity) -> list[tuple[str, int, str]]:
    """Return (original author, author time, origin commit) for each blamed line."""
    args = ["blame", "--textconv", "-w", "-M", "-C", "--line-porcelain"]
    for a, n in ranges or []:
        args += ["-L", f"{a},+{n}"]
    args += [rev, "--", path]
    try:
        text = git(repo, *args)
    except RuntimeError:
        return []
    out, name, email, t, sha = [], "", "", 0, ""
    for line in text.splitlines():
        if line.startswith("\t"):
            out.append((ident(name, email, sha), t, sha))
        elif SHA_RE.match(line):
            sha = line[:40]
        elif line.startswith("author "):
            name = line[7:]
        elif line.startswith("author-mail "):
            email = line[12:]
        elif line.startswith("author-time "):
            t = int(line[12:])
    return out


def analyse_commit(repo: str, c: dict, keep, ident: Identity, cache_dir: Path) -> dict:
    cache = cache_dir / f"{c['sha']}.json"
    if cache.exists():
        return json.loads(cache.read_text())
    parent = c["parents"][0] if c["parents"] else EMPTY_TREE
    diff = git(repo, "diff", "--textconv", "-w", "-M", "--unified=0", "--no-color", "--no-ext-diff",
               parent, c["sha"])
    files = parse_diff(diff, keep)
    added = sum(f["added"] for f in files)
    removed: dict[str, list[float]] = defaultdict(lambda: [0, 0.0])  # author -> [n, age_sum_days]
    by_month: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    add_month: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    by_origin: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))   # removed
    add_origin: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for f in files:
        if f["added_ranges"] and f["new"]:
            got = blame_lines(repo, c["sha"], f["new"], f["added_ranges"], ident)
            for who, t, sha in got:
                add_month[who][month(t)] += 1
                add_origin[who][sha] += 1
            missing = sum(n for _, n in f["added_ranges"]) - len(got)
            if missing > 0:  # blame failed: fall back to the commit's own author
                add_month[c["author"]][month(c["t"])] += missing
                add_origin[c["author"]][c["sha"]] += missing
    for f in files:
        if f["removed"] and f["old"] and c["parents"]:
            for who, t, sha in blame_lines(repo, parent, f["old"], f["removed"], ident):
                removed[who][0] += 1
                removed[who][1] += max(0.0, (c["t"] - t) / 86400)
                by_month[who][month(t)] += 1
                by_origin[who][sha] += 1
    res = {
        "added": added,
        "removed": {k: [v[0], round(v[1] / v[0], 1) if v[0] else 0] for k, v in removed.items()},
        "removed_by_month": {k: dict(v) for k, v in by_month.items()},
        "added_by_month": {k: dict(v) for k, v in add_month.items()},
        "removed_by_origin": {k: dict(v) for k, v in by_origin.items()},
        "added_by_origin": {k: dict(v) for k, v in add_origin.items()},
        "files": len(files),
    }
    cache.write_text(json.dumps(res))
    return res


# --------------------------------------------------------------------------
# history structure
# --------------------------------------------------------------------------
def load_commits(repo: str, ref: str, ident: Identity) -> list[dict]:
    fmt = SEP.join(["%H", "%P", "%aN", "%aE", "%at", "%s"])
    text = git(repo, "log", "--topo-order", "--reverse", f"--format={fmt}", ref)
    commits = []
    for line in text.splitlines():
        sha, parents, name, email, t, subj = line.split(SEP, 5)
        commits.append({"sha": sha, "parents": parents.split(), "author": ident(name, email, sha),
                        "t": int(t), "subject": subj[:120]})
    return commits


def branch_groups(repo: str, ref: str, commits: list[dict]) -> tuple[set, dict]:
    """First-parent spine + map side-branch commit -> merge commit that brought it in."""
    spine = set(git(repo, "rev-list", "--first-parent", ref).split())
    side_of: dict[str, str] = {}
    for c in commits:
        if c["sha"] in spine and len(c["parents"]) > 1:
            for p in c["parents"][1:]:
                for s in git(repo, "rev-list", p, "--not", c["parents"][0]).split():
                    side_of.setdefault(s, c["sha"])
    return spine, side_of


def release_of(repo: str, ref: str) -> tuple[dict[str, str], list[dict]]:
    """Map each commit reachable from ``ref`` to the first tag (by tag date)
    that contains it. Only tags whose commit is reachable from ``ref`` count."""
    text = git(repo, "for-each-ref", "--sort=creatordate", "--merged", ref,
               "--format=%(refname:short)" + SEP + "%(creatordate:unix)", "refs/tags")
    tags = [(n, int(t)) for n, t in (l.split(SEP) for l in text.splitlines() if l)]
    out: dict[str, str] = {}
    seen: list[str] = []
    for name, _ in tags:
        for sha in git(repo, "rev-list", name, "--not", *seen).split() if seen else git(repo, "rev-list", name).split():
            out.setdefault(sha, name)
        seen.append(name)
    return out, [{"tag": n, "t": t} for n, t in tags]


def head_ownership(repo: str, ref: str, keep, ident: Identity, jobs: int) -> dict[str, int]:
    paths = [p for p in git(repo, "ls-tree", "-r", "--name-only", ref).splitlines() if keep(p)]
    totals: dict[str, int] = defaultdict(int)
    with ThreadPoolExecutor(jobs) as ex:
        for lines in ex.map(lambda p: blame_lines(repo, ref, p, None, ident), paths):
            for who, *_ in lines:
                totals[who] += 1
    return dict(totals)


# --------------------------------------------------------------------------
def resolve_repo(spec: dict, fetch: bool) -> tuple[str, str]:
    """Local path + ref. Repos given by URL are cloned into .repos/ and the
    remote's default branch is analysed."""
    if "url" not in spec:
        return os.path.expanduser(spec["path"]), spec.get("ref", "HEAD")
    path = ROOT / ".repos" / spec["name"]
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    if not path.exists():
        path.parent.mkdir(exist_ok=True)
        subprocess.run(["git", "clone", "--quiet", "--no-checkout", spec["url"], str(path)], check=True, env=env)
    elif fetch:
        subprocess.run(["git", "-C", str(path), "fetch", "--quiet", "--prune", "origin"], check=True, env=env)
        subprocess.run(["git", "-C", str(path), "remote", "set-head", "origin", "--auto"],
                       capture_output=True, env=env)
    return str(path), spec.get("ref", "origin/HEAD")


def extract(cfg: dict, spec: dict, jobs: int, fetch: bool = True) -> dict:
    repo, ref = resolve_repo(spec, fetch)
    ident = Identity(cfg.get("aliases", {}), spec.get("credit"))
    keep = PathFilter(spec.get("include_ext", cfg["include_ext"]),
                      cfg.get("exclude_glob", []) + spec.get("exclude_glob", []))
    # cache key covers everything that changes a per-commit record
    key = json.dumps([SCHEMA, sorted(keep.ext), keep.exclude, cfg.get("aliases", {}),
                      spec.get("credit", {})], sort_keys=True)
    cache_dir = ROOT / ".cache" / spec["name"] / hashlib.sha1(key.encode()).hexdigest()[:12]
    cache_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    commits = load_commits(repo, ref, ident)
    spine, side_of = branch_groups(repo, ref, commits)
    work = [c for c in commits if len(c["parents"]) <= 1]
    print(f"[{spec['name']}] {len(commits)} commits ({len(work)} non-merge), "
          f"{len(side_of)} on side branches", file=sys.stderr)

    done = 0
    def run(c):
        nonlocal done
        r = analyse_commit(repo, c, keep, ident, cache_dir)
        done += 1
        if done % 50 == 0:
            print(f"  {done}/{len(work)}  ({time.time() - t0:.0f}s)", file=sys.stderr)
        return r
    with ThreadPoolExecutor(jobs) as ex:
        results = dict(zip((c["sha"] for c in work), ex.map(run, work)))

    # Ledgers advance in the order work *landed* on the ref: a side-branch
    # commit counts from the time of the merge that brought it in.
    merge_t = {c["sha"]: c["t"] for c in commits if len(c["parents"]) > 1}
    topo = {c["sha"]: i for i, c in enumerate(commits)}
    def land(c):
        return merge_t.get(side_of.get(c["sha"], ""), c["t"])
    ledger: dict[str, int] = defaultdict(int)          # author -> surviving lines
    release, releases = release_of(repo, ref)
    bucket = {   # grouping -> origin -> band label
        "commit": lambda sha: sha[:7],
        "release": lambda sha: release.get(sha, "unreleased"),
    }
    strata = {g: defaultdict(int) for g in ("month", *bucket)}   # (author, label) -> surviving lines
    series, strata_series = [], {g: [] for g in strata}
    out_commits = []
    for c in sorted(commits, key=lambda c: (land(c), topo[c["sha"]])):
        r = results.get(c["sha"])
        rec = {"sha": c["sha"][:10], "t": c["t"], "land": land(c), "author": c["author"],
               "subject": c["subject"], "merge": len(c["parents"]) > 1, "spine": c["sha"] in spine,
               "side": side_of.get(c["sha"], "")[:10] or None}
        if len(c["parents"]) > 1:
            rec["parents"] = [p[:10] for p in c["parents"]]
        if r:
            rec.update(added=r["added"], removed=r["removed"])
            for who, months in r["added_by_month"].items():
                for m, n in months.items():
                    ledger[who] += n
                    strata["month"][(who, m)] += n
            for who, (n, _) in r["removed"].items():
                ledger[who] -= n
            for who, months in r["removed_by_month"].items():
                for m, n in months.items():
                    strata["month"][(who, m)] -= n
            for g, label in bucket.items():
                for who, shas in r["added_by_origin"].items():
                    for sha, n in shas.items():
                        strata[g][(who, label(sha))] += n
                for who, shas in r["removed_by_origin"].items():
                    for sha, n in shas.items():
                        strata[g][(who, label(sha))] -= n
            if r["added"] or r["removed"]:
                # Commits that land together (one merge) are one event on the ref:
                # keep only the state after the last of them, never the in-between ones.
                if series and series[-1]["t"] == rec["land"]:
                    series.pop()
                    for ss in strata_series.values():
                        ss.pop()
                series.append({"t": rec["land"], "own": {k: v for k, v in ledger.items() if v}})
                for g, st in strata.items():
                    strata_series[g].append({"t": rec["land"], "c": rec["sha"],
                                             "v": {f"{a}|{m}": n for (a, m), n in st.items() if n}})
        out_commits.append(rec)

    head = head_ownership(repo, ref, keep, ident, jobs)
    authors = sorted({c["author"] for c in commits} | set(head),
                     key=lambda a: -(head.get(a, 0) + sum(
                         c.get("added", 0) for c in out_commits if c["author"] == a)))
    # validate the ledger against a blame of the head revision
    tot = sum(head.values()) or 1
    for a in sorted(set(head) | set(ledger)):
        d = ledger.get(a, 0) - head.get(a, 0)
        flag = "  <-- check" if abs(d) / tot > 0.02 else ""
        print(f"  {a:24s} ledger {ledger.get(a, 0):>8} head-blame {head.get(a, 0):>8}"
              f"  diff {d:+} ({100 * d / tot:+.1f}% of code){flag}", file=sys.stderr)
    print(f"[{spec['name']}] done in {time.time() - t0:.0f}s", file=sys.stderr)
    return {"name": spec["name"], "group": spec.get("group"), "url": spec.get("url"),
            "private": bool(spec.get("private")),
            "ref": ref, "me": cfg["me"], "authors": authors,
            "generated": int(time.time()), "commits": out_commits, "series": series,
            "strata": strata_series["month"], "strata_by": strata_series, "releases": releases,
            "head_ownership": head, "ledger_final": {k: v for k, v in ledger.items() if v}}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", default=str(ROOT / "config.json"))
    ap.add_argument("--repo", help="only this repo name")
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--no-fetch", action="store_true", help="don't update cloned repos")
    ap.add_argument("--data", default=str(ROOT / "data"), help="output directory (default: data/)")
    a = ap.parse_args()
    if not Path(a.config).exists():
        sys.exit(f"no config at {a.config}; copy config.example.json to config.json and edit it")
    cfg = json.loads(Path(a.config).read_text())
    out_dir = Path(a.data)
    out_dir.mkdir(parents=True, exist_ok=True)
    names, failed = [], []
    for spec in cfg["repos"]:
        if a.repo and spec["name"] != a.repo:
            continue
        try:
            data = extract(cfg, spec, a.jobs, fetch=not a.no_fetch)
        except Exception as e:  # keep going: one bad repo shouldn't stop the rest
            print(f"[{spec['name']}] FAILED: {e}", file=sys.stderr)
            failed.append(spec["name"])
            continue
        if not data["strata"]:
            print(f"[{spec['name']}] no tracked code; skipped", file=sys.stderr)
            continue
        (out_dir / f"{spec['name']}.json").write_text(json.dumps(data, separators=(",", ":")))
        names.append(spec["name"])
    index = out_dir / "index.json"
    if a.repo:  # partial run: keep the other repos listed
        existing = json.loads(index.read_text()) if index.exists() else []
        names = sorted(set(existing) | set(names))
    index.write_text(json.dumps(names))
    if failed:  # non-zero exit so callers (e.g. CI) can keep their previous output
        sys.exit(f"failed: {', '.join(failed)}")


if __name__ == "__main__":
    main()
