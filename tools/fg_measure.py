"""List FlightGear fgdata AI/Aircraft and measure file sizes (no file contents downloaded).

Writes tools/cache/fg_tree.json and prints a size summary per aircraft folder and extension.
"""
import json
import os
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

API = "https://gitlab.com/api/v4/projects/flightgear%2Ffgdata/repository"
REF = "next"
ROOT = "AI/Aircraft"
CACHE = os.path.join(os.path.dirname(__file__), "cache")
UA = {"User-Agent": "vatsim-3d-tools"}
WANT = (".ac", ".png", ".rgb", ".dds", ".jpg", ".xml")


def get(url, method="GET"):
    req = urllib.request.Request(url, headers=UA, method=method)
    return urllib.request.urlopen(req, timeout=60)


def list_tree():
    out, page = [], 1
    while True:
        q = urllib.parse.urlencode({"path": ROOT, "recursive": "true", "per_page": 100, "page": page, "ref": REF})
        with get(f"{API}/tree?{q}") as r:
            items = json.load(r)
            nxt = r.headers.get("X-Next-Page")
        out += [i["path"] for i in items if i["type"] == "blob"]
        sys.stderr.write(f"\rlisting page {page} ({len(out)} files)")
        if not nxt:
            break
        page = int(nxt)
    sys.stderr.write("\n")
    return out


def size(path):
    url = f"{API}/files/{urllib.parse.quote(path, safe='')}?ref={REF}"
    import time
    for attempt in range(6):
        try:
            with get(url, "HEAD") as r:
                return path, int(r.headers.get("X-Gitlab-Size", 0))
        except Exception:
            time.sleep(2 * (attempt + 1))
    return path, -1


def main():
    os.makedirs(CACHE, exist_ok=True)
    cache_file = os.path.join(CACHE, "fg_tree.json")
    if os.path.exists(cache_file):          # resume: only re-measure failures
        with open(cache_file) as f:
            sizes = json.load(f)
    else:
        sizes = {p: -1 for p in list_tree() if p.lower().endswith(WANT)}
    todo = [p for p, s in sizes.items() if s < 0]
    with ThreadPoolExecutor(3) as ex:
        sizes.update(dict(ex.map(size, todo)))
    with open(os.path.join(CACHE, "fg_tree.json"), "w") as f:
        json.dump(sizes, f, indent=0)

    per_folder = defaultdict(lambda: [0, 0, 0])   # bytes, files, liveries
    per_ext = defaultdict(lambda: [0, 0])
    for p, s in sizes.items():
        parts = p.split("/")
        folder = parts[2]
        per_folder[folder][0] += max(s, 0)
        per_folder[folder][1] += 1
        ext = os.path.splitext(p)[1].lower()
        per_ext[ext][0] += max(s, 0)
        per_ext[ext][1] += 1
    for p in sizes:
        parts = p.split("/")
        if len(parts) > 4 and parts[3] == "Textures" and len(parts) == 6:
            pass
    liv = defaultdict(set)
    for p in sizes:
        parts = p.split("/")
        if "Textures" in parts:
            i = parts.index("Textures")
            if len(parts) > i + 2:
                liv[parts[2]].add(parts[i + 1])
    for k in sorted(per_folder, key=lambda k: -per_folder[k][0]):
        b, n, _ = per_folder[k]
        print(f"{k:28s} {b / 1e6:8.1f} MB {n:5d} files {len(liv[k]):4d} liveries")
    print("--- by extension")
    for e, (b, n) in sorted(per_ext.items(), key=lambda x: -x[1][0]):
        print(f"{e:6s} {b / 1e6:8.1f} MB {n:6d} files")
    print(f"TOTAL {sum(max(s, 0) for s in sizes.values()) / 1e6:.1f} MB in {len(sizes)} files; "
          f"failed sizes: {sum(1 for s in sizes.values() if s < 0)}")


if __name__ == "__main__":
    main()
