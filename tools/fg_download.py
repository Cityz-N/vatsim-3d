"""Download the civil FlightGear AI aircraft listed in tools/cache/fg_tree.json into fg-src/.

Data files only (.ac/.png/.rgb/.xml/.jpg); nothing is executed. Resumable: files already
present with the right size are skipped.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
DEST = os.path.join(HERE, "..", "fg-src")
RAW = "https://gitlab.com/flightgear/fgdata/-/raw/next/"
UA = {"User-Agent": "vatsim-3d-tools"}

SKIP = {'A-10', 'A6M2', 'Arup-S2', 'Beechcraft-Staggerwing', 'Buccaneer', 'Dragonfly', 'Dromader', 'E-2C',
        'F-15', 'F-18', 'F-4', 'Ferry', 'Fokker-S-11', 'G-164', 'Gee-Bee', 'Hunter', 'Hurricane', 'JA37',
        'Jaguar-GR1', 'Lightning', 'MiG-21bis', 'Mirage2000', 'Polikarpov-I16', 'SR-71', 'SpaceShuttle',
        'Spitfire', 'T-38', 'b29', 'balloon', 'bf109', 'bluebird', 'bocian', 'cri-cri', 'eurofighter',
        'f-14b', 'f16', 'flash2a', 'seahawk', 'vulcanb2', 'A330-MRTT', 'DH82', 'centrair-101', 'ercoupe',
        'FK9MK2', 'M11', 'Cub', '339'}


def fetch(item):
    path, size = item
    out = os.path.join(DEST, *path.split("/")[2:])
    if os.path.exists(out) and os.path.getsize(out) == size:
        return 0
    os.makedirs(os.path.dirname(out), exist_ok=True)
    url = RAW + urllib.parse.quote(path)
    err = None
    for attempt in range(10):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                data = r.read()
            with open(out, "wb") as f:
                f.write(data)
            time.sleep(1.2)                      # stay under GitLab's raw-file rate limit
            return len(data)
        except urllib.error.HTTPError as e:
            err = e
            wait = int(e.headers.get("Retry-After") or 0) if e.code == 429 else 0
            time.sleep(max(wait, 5 * (attempt + 1)))
        except Exception as e:
            err = e
            time.sleep(5 * (attempt + 1))
    sys.stderr.write(f"FAILED {path}: {err}\n")
    return -1


def main():
    with open(os.path.join(HERE, "cache", "fg_tree.json")) as f:
        tree = json.load(f)
    items = [(p, s) for p, s in tree.items() if p.count("/") >= 3 and p.split("/")[2] not in SKIP]
    total = sum(s for _, s in items)
    done = fails = 0
    with ThreadPoolExecutor(1) as ex:
        for i, n in enumerate(ex.map(fetch, items), 1):
            if n < 0:
                fails += 1
            else:
                done += n
            if i % 100 == 0 or i == len(items):
                print(f"{i}/{len(items)} files, {done / 1e6:.0f} MB fetched this run, {fails} failed", flush=True)
    print(f"done: {len(items)} files ({total / 1e6:.0f} MB in set), {fails} failed")


if __name__ == "__main__":
    main()

