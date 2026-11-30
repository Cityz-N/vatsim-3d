"""Choose the airports that get OSM 3D buildings and estimate the download size.

1. Airport list: the busiest airports on VATSIM right now (flight-plan departures + arrivals in the
   live feed), with coordinates from VATSpy. Saved to tools/cache/osm_airports.json.
2. Size: Overpass "out count" for a sample of them (no geometry downloaded), extrapolated.

Usage: python tools/osm_measure.py [n_airports=300] [sample=30]
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, "cache")
UA = {"User-Agent": "vatsim-3d-tools"}
OVERPASS = "https://overpass-api.de/api/interpreter"
RADIUS_M = 4000
BYTES_RAW_PER_BUILDING = 420      # Overpass "out geom" JSON, typical small footprint
BYTES_SITE_PER_BUILDING = 60      # our compact delta-encoded format (estimate, before gzip)


def get(url, data=None):
    req = urllib.request.Request(url, data=data, headers=UA)
    with urllib.request.urlopen(req, timeout=180) as r:
        return r.read()


def airport_list(n):
    feed = json.loads(get("https://data.vatsim.net/v3/vatsim-data.json"))
    moves = Counter()
    for p in feed["pilots"] + feed.get("prefiles", []):
        fp = p.get("flight_plan") or {}
        for k in (fp.get("departure"), fp.get("arrival")):
            if k:
                moves[k.upper()] += 1
    vatspy = get("https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/VATSpy.dat").decode("utf-8", "replace")
    coords, on = {}, False
    for line in vatspy.splitlines():
        if line.startswith("["):
            on = line.startswith("[Airports]")
            continue
        if not on or not line or line.startswith(";"):
            continue
        f = line.split("|")
        if len(f) >= 7 and f[6] != "1" and f[0] not in coords:
            coords[f[0]] = (float(f[2]), float(f[3]), f[1])
    out = []
    for icao, c in moves.most_common():
        if icao in coords:
            lat, lon, name = coords[icao]
            out.append({"icao": icao, "name": name, "lat": lat, "lon": lon, "moves": c})
        if len(out) >= n:
            break
    return out


def count(a):
    q = (f'[out:json][timeout:90];(way["building"](around:{RADIUS_M},{a["lat"]},{a["lon"]});'
         f'relation["building"](around:{RADIUS_M},{a["lat"]},{a["lon"]}););out count;')
    for attempt in range(4):
        try:
            d = json.loads(get(OVERPASS, urllib.parse.urlencode({"data": q}).encode()))
            t = d["elements"][0]["tags"]
            return int(t.get("ways", 0)) + int(t.get("relations", 0))
        except Exception as e:
            print(f"  retry {a['icao']}: {e}")
            time.sleep(15 * (attempt + 1))
    return None


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 300
    k = int(sys.argv[2]) if len(sys.argv) > 2 else 30
    os.makedirs(CACHE, exist_ok=True)
    apts = airport_list(n)
    with open(os.path.join(CACHE, "osm_airports.json"), "w") as f:
        json.dump(apts, f, indent=0)
    print(f"{len(apts)} airports (busiest: {', '.join(a['icao'] for a in apts[:12])} ... "
          f"least: {apts[-1]['icao']} with {apts[-1]['moves']} moves)")
    step = max(1, len(apts) // k)
    sample = apts[::step][:k]
    counts = []
    for a in sample:
        c = count(a)
        if c is not None:
            counts.append(c)
            print(f"  {a['icao']:5s} {a['name'][:30]:30s} {c:6d} buildings within {RADIUS_M // 1000} km")
        time.sleep(3)
    avg = sum(counts) / max(1, len(counts))
    total = avg * len(apts)
    print(f"sample avg {avg:.0f} buildings/airport (min {min(counts)}, max {max(counts)})")
    print(f"estimate for {len(apts)} airports: ~{total / 1e3:.0f}k buildings, "
          f"download ~{total * BYTES_RAW_PER_BUILDING / 1e6:.0f} MB raw JSON, "
          f"site files ~{total * BYTES_SITE_PER_BUILDING / 1e6:.0f} MB")


if __name__ == "__main__":
    main()
