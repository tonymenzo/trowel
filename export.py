"""Export strata for publishing as one small JSON file.

Reads data/<repo>.json written by extract.py and keeps only what a strata
chart needs: no commit subjects, no email addresses. Authors other than `me`
are merged into "others" unless --names is given, in which case they keep
the names from the public git log.

Each repo gets two views:
  default  bands by minor release (patch releases merged: v0.8.2 -> v0.8);
           for repos without release tags, by commit
           (or by month when there are more than MAX_COMMIT_BANDS commits)
  month    bands by the month the lines were written

    python export.py --names --out site/assets/strata.json [--only a b c]
"""
import argparse
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
MAX_COMMIT_BANDS = 40


MINOR = re.compile(r"^(v?\d+\.\d+)(?:\.\d+)?(?:[-+.].*)?$")


def minor(tag):
    """v0.8.2 -> v0.8, so patch releases share their minor release's band."""
    m = MINOR.match(tag)
    return m.group(1) if m else tag


def view(series, me, keep_names, band_of=lambda b: b):
    points = []
    for p in series:
        v = {}
        for key, n in p["v"].items():
            who, band = key.split("|", 1)
            band = band_of(band)
            k = ("me" if who == me else who if keep_names else "others") + "|" + band
            v[k] = v.get(k, 0) + n
        points.append({"t": p["t"], "v": {k: n for k, n in v.items() if n > 0}})
    return points


def reduce_repo(d, keep_names=False):
    me, by = d["me"], d["strata_by"]
    # releases if the repo tags them; otherwise one band per commit, unless
    # there are so many that the bands would be hairlines
    n_commits = len({k for p in by["commit"] for k in p["v"]})
    kind = "release" if d.get("releases") else "commit" if n_commits <= MAX_COMMIT_BANDS else "month"
    # charts run to the repo's latest commit, so the newest band has width
    until = max((c["t"] for c in d.get("commits", [])), default=None)
    if d.get("private"):
        # private repo: publish line counts only, not commit ids or its url
        order = {}
        for p in by["commit"]:
            for k in p["v"]:
                order.setdefault(k.split("|", 1)[1], f"#{len(order) + 1}")
        by = {**by, "commit": [{**p, "v": {k.split("|", 1)[0] + "|" + order[k.split("|", 1)[1]]: n
                                         for k, n in p["v"].items()}} for p in by["commit"]]}
    return {"name": d["name"], "url": None if d.get("private") else d.get("url"), "until": until,
            "views": {"default": {"kind": kind, "strata": view(by[kind], me, keep_names,
                                                               minor if kind == "release" else lambda b: b)},
                      "month": {"kind": "month", "strata": view(by["month"], me, keep_names)}}}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default=HERE / "data", type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--names", action="store_true",
                    help="keep other authors' names (as in the public git log) instead of merging them into \"others\"")
    ap.add_argument("--only", nargs="*", help="export just these repos, in this order")
    ap.add_argument("--keep", action="store_true",
                    help="if a repo has no data this run, keep its entry from the existing --out file")
    args = ap.parse_args()

    names = args.only or json.loads((args.data / "index.json").read_text())
    repos, me = [], None
    for name in names:
        f = args.data / f"{name}.json"
        if not f.exists():
            print(f"skip {name}: no data")
            continue
        d = json.loads(f.read_text())
        if "strata_by" not in d:
            print(f"skip {name}: data predates release/commit strata; re-run extract.py")
            continue
        me = me or d["me"]
        repos.append(reduce_repo(d, args.names))
        print(f"keep {name}: {repos[-1]['views']['default']['kind']} view, {len(d['strata'])} events")

    if args.keep and args.out.exists():
        old = json.loads(args.out.read_text())
        have = {r["name"] for r in repos}
        for r in old.get("repos", []):
            if r["name"] not in have and (not args.only or r["name"] in args.only):
                repos.append(r)
                print(f"kept {r['name']} from the previous {args.out.name}")
        me = me or old.get("me")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({"me": me, "repos": repos}, separators=(",", ":")))
    print(f"wrote {args.out} ({args.out.stat().st_size / 1024:.0f} KB, {len(repos)} repos)")


if __name__ == "__main__":
    main()
