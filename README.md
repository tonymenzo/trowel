# trowel

Line-level authorship and rework visualizer for git repositories, meant to be
embedded on a static site.

* `extract.py` walks a repo's history (read-only git commands) and, for every
  non-merge commit, records lines added and lines removed — attributing removed
  lines to their *original* author via `git blame -w -M -C` on the parent. It
  also keeps an ownership ledger (surviving lines per author over time) and
  validates it against a blame of the head revision.
  Surviving lines are also grouped into strata by month written, by origin
  commit, and by the first release tag containing that commit.
* `export.py` slims that down to one publishable JSON (no subjects or emails;
  `--names` keeps author names from the public log, otherwise they become
  "others").
* `web/strata.html` renders the strata; `web/index.html` is the older lane view.

## Usage

```bash
conda env create -f environment.yml      # once
conda activate trowel
cp config.example.json config.json       # then edit: your name, aliases, repos
python extract.py                        # writes data/<repo>.json (cached in .cache/)
python -m http.server 8000               # then open http://localhost:8000/web/
```

To run against another project's config and write somewhere else:

```bash
python extract.py --config path/to/config.json --data out/
python export.py --names --data out/ --out site/strata.json
```

`extract.py` exits non-zero if any repo fails, so a caller can keep its
previous output.

Repos, author aliases and file filters live in `config.json` (gitignored,
since it holds real email addresses; start from `config.example.json`). Aliases map
canonical names to emails, email patterns, or other spellings of the name. `data/` is
gitignored: extracted history includes commit subjects and author names.

When a commit's git author didn't write the code (say, a maintainer importing
someone else's work), give the repo a `credit` map from commit-sha prefixes to
the real author: `{"name": "x", "url": "...", "credit": {"dead7d8": "Ada Lovelace"}}`.

Mark a repo `"private": true` to publish only its line counts: `export.py` drops
its URL and replaces commit ids with sequence numbers. Clone access is up to
git (a credential helper, or a token in CI). `export.py --keep` carries over a
repo's entry from the existing output when it has no data this run, so a
failed fetch doesn't drop a chart.
