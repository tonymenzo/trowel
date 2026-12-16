#!/usr/bin/env python3
"""git textconv filter: print only the source of a notebook's code cells.

Outputs, images and metadata are dropped so diffs and blame count lines of
code, not embedded plots. Invalid JSON is passed through unchanged.
"""
import json
import sys


def main(path: str) -> None:
    raw = open(path, "rb").read()
    try:
        nb = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        sys.stdout.buffer.write(raw)
        return
    out = sys.stdout
    for cell in nb.get("cells", []):
        if cell.get("cell_type") != "code":
            continue
        src = cell.get("source", "")
        src = "".join(src) if isinstance(src, list) else src
        if src.strip():
            out.write(src.rstrip("\n") + "\n")


if __name__ == "__main__":
    main(sys.argv[1])
