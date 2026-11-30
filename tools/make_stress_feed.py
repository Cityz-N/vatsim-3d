"""Build site/dev/stress.json: the live VATSIM feed plus synthetic pilots for load testing.

Usage: python tools/make_stress_feed.py [extra=2400]
Open:  http://localhost:8810/?feed=dev/stress.json#EGLL
"""
import datetime
import json
import math
import os
import random
import sys
import urllib.request

OUT = os.path.join(os.path.dirname(__file__), "..", "site", "dev", "stress.json")
TYPES = ["A320", "A20N", "B738", "A321", "B77W", "B789", "A359", "A333", "E190", "CRJ9", "AT76", "B744", "A388"]
AIRLINES = ["BAW", "DLH", "AFR", "KLM", "EZY", "RYR", "UAE", "QTR", "UAL", "DAL", "AAL", "SWR", "IBE", "THY"]


def pilot(cs, lat, lon, alt, gs, hdg, typ, now):
    return {"callsign": cs, "latitude": lat, "longitude": lon, "altitude": alt, "groundspeed": gs,
            "heading": hdg, "transponder": "2000", "last_updated": now,
            "flight_plan": {"aircraft_short": typ, "departure": "EGLL", "arrival": "KJFK"}}


def main():
    extra = int(sys.argv[1]) if len(sys.argv) > 1 else 2400
    with urllib.request.urlopen(urllib.request.Request(
            "https://data.vatsim.net/v3/vatsim-data.json", headers={"User-Agent": "vatsim-3d-tools"})) as r:
        data = json.load(r)
    now = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    rnd = random.Random(42)
    n = 0
    add = []
    def cs():
        nonlocal n
        n += 1
        return f"{rnd.choice(AIRLINES)}{9000 + n}"
    # event airport: 300 parked/taxiing within ~3 km, 300 airborne within ~60 km
    for _ in range(300):
        a, d = rnd.uniform(0, 2 * math.pi), rnd.uniform(0, 0.025)
        add.append(pilot(cs(), 51.47 + d * math.sin(a), -0.454 + 1.6 * d * math.cos(a), 80,
                         rnd.choice([0, 0, 0, 12, 18]), rnd.uniform(0, 360), rnd.choice(TYPES), now))
    for _ in range(300):
        a, d = rnd.uniform(0, 2 * math.pi), rnd.uniform(0.05, 0.55)
        add.append(pilot(cs(), 51.47 + d * math.sin(a), -0.454 + 1.6 * d * math.cos(a),
                         rnd.randint(2000, 14000), rnd.randint(160, 300), rnd.uniform(0, 360), rnd.choice(TYPES), now))
    # the rest: spread over Europe and North America
    for _ in range(max(0, extra - 600)):
        if rnd.random() < 0.5:
            lat, lon = rnd.uniform(36, 60), rnd.uniform(-10, 30)
        else:
            lat, lon = rnd.uniform(26, 50), rnd.uniform(-125, -70)
        add.append(pilot(cs(), lat, lon, rnd.randint(25000, 41000), rnd.randint(380, 520), rnd.uniform(0, 360),
                         rnd.choice(TYPES), now))
    data["pilots"] += add
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(data, f)
    print(f"{len(data['pilots'])} pilots ({len(add)} synthetic) -> {OUT}")


if __name__ == "__main__":
    main()
