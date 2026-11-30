"""Assemble ../vatsim-3d-upload: the folder that becomes the GitHub repository.

  docs/        <- site/ (without dev/), served by GitHub Pages
  tools/       <- tools/*.py
  fg-source/   <- fg-src/ (unmodified FlightGear originals, GPL corresponding source)
  README.md, LICENSE, CREDITS.md, .gitignore

Files are mirrored: copied when new/changed, deleted when gone from the source (so the folder can be
dropped into a GitHub Desktop clone and committed as-is).
"""
import filecmp
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, ".."))
OUT = os.path.normpath(os.path.join(ROOT, "..", "vatsim-3d-upload"))

MAP = [
    ("site", "docs", lambda rel: not rel.startswith("dev")),
    ("tools", "tools", lambda rel: rel.endswith(".py") and os.sep not in rel),
    ("fg-src", "fg-source", lambda rel: True),
]
FILES = ["README.md", "LICENSE", "CREDITS.md"]
GITIGNORE = "tools/cache/\n__pycache__/\n*.pyc\n"


def mirror(src, dst, keep):
    copied = removed = 0
    wanted = set()
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in ("__pycache__", "cache")]
        for f in files:
            rel = os.path.relpath(os.path.join(root, f), src)
            if not keep(rel):
                continue
            wanted.add(rel)
            s, d = os.path.join(src, rel), os.path.join(dst, rel)
            if not os.path.exists(d) or not filecmp.cmp(s, d, shallow=False):
                os.makedirs(os.path.dirname(d), exist_ok=True)
                shutil.copy2(s, d)
                copied += 1
    if os.path.isdir(dst):
        for root, _, files in os.walk(dst, topdown=False):
            for f in files:
                rel = os.path.relpath(os.path.join(root, f), dst)
                if rel not in wanted:
                    os.remove(os.path.join(root, f))
                    removed += 1
            if root != dst and not os.listdir(root):
                os.rmdir(root)
    return copied, removed


def main():
    os.makedirs(OUT, exist_ok=True)
    for src, dst, keep in MAP:
        c, r = mirror(os.path.join(ROOT, src), os.path.join(OUT, dst), keep)
        print(f"{dst + '/':12s} {c:5d} copied, {r:4d} removed")
    for f in FILES:
        shutil.copy2(os.path.join(ROOT, f), os.path.join(OUT, f))
    with open(os.path.join(OUT, ".gitignore"), "w") as f:
        f.write(GITIGNORE)
    total = n = 0
    for root, dirs, files in os.walk(OUT):
        if ".git" in dirs:
            dirs.remove(".git")
        for f in files:
            n += 1
            total += os.path.getsize(os.path.join(root, f))
    print(f"{OUT}: {n} files, {total / 1e6:.0f} MB")


if __name__ == "__main__":
    sys.exit(main())
