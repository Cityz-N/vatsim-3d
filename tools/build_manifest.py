"""Build site/models/manifest.json from tools/cache/fg_catalog.json.

manifest = {
  "types": { ICAO: { "name", "length", "liveries": { AIRLINE_ICAO | "default": {"uri", "name"} } } }
}
TYPE_MAP: ICAO type -> "folder" (first model in it) or "folder/model-stem".
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from airlines import codes_for  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
CATALOG = os.path.join(HERE, "cache", "fg_catalog.json")
OUT = os.path.join(HERE, "..", "site", "models", "manifest.json")

TYPE_MAP = {
    # Airbus
    "BCS1": "220/223", "BCS3": "220/223",
    "A306": "A300/AB6", "A30B": "A300/A300", "A310": "A310",
    "A318": "A319", "A319": "A319", "A19N": "A319", "A320": "A320", "A20N": "A320",
    "A321": "A321", "A21N": "A321",
    "A332": "A332/A332", "A338": "A332/A332", "A333": "A333", "A339": "A333",
    "A342": "A342", "A343": "A343", "A345": "A345", "A346": "A346",
    "A359": "A350", "A35K": "A350", "A388": "A380",
    # Boeing
    "B712": "717", "B722": "727", "B721": "727",
    "B733": "733/733", "B734": "734", "B735": "735", "B736": "736", "B737": "736",
    "B738": "738", "B38M": "738", "B739": "739", "B39M": "739", "B37M": "736",
    "B752": "757/757-200", "B753": "757/757-300",
    "B762": "767/763", "B763": "767/763", "B764": "767/767",
    "B772": "777/77L", "B77L": "777/77L", "B773": "777/77W", "B77W": "777/77W",
    "B778": "777/77W", "B779": "777/77W",
    "B788": "787/788", "B789": "787/789", "B78X": "787/789",
    "B741": "747/744", "B742": "747/744", "B743": "747/744", "B744": "747/744", "B748": "747/74N",
    # McDonnell Douglas / others
    "MD81": "MD80/md-80", "MD82": "MD80/md-80", "MD83": "MD80/md-80", "MD87": "MD80/md-80",
    "MD88": "MD80/md-80", "MD90": "MD90/md-90", "T154": "tu154b/tu154B", "B744F": "747/74F",
    # Regional
    "CRJ1": "CR2", "CRJ2": "CR2", "CRJ7": "CR7", "CRJ9": "CR9", "CRJX": "CR9",
    "E135": "ERJ145/ERJ-145", "E145": "ERJ145/ERJ-145", "E170": "E70/ERJ170", "E75S": "E70/ERJ175",
    "E75L": "E70/ERJ175", "E175": "E70/ERJ175",
    "E190": "E90", "E290": "E90", "E195": "E95", "E295": "E95",
    "F70": "Fokker-70/F70", "F100": "Fokker-100/fokker100", "F50": "Fokker-50/fokker50",
    "B461": "Bae146-200/bae146-200", "B462": "Bae146-200/bae146-200", "B463": "BAE146-300",
    "RJ70": "Bae146-200/bae146-200", "RJ85": "Bae146-200/bae146-200", "RJ1H": "BAE146-300",
    "AT43": "AT4", "AT45": "AT4", "AT46": "AT4", "AT72": "AT7", "AT75": "AT7", "AT76": "AT7",
    "DH8A": "DH3", "DH8B": "DH3", "DH8C": "DH3", "DH8D": "DH4", "DHC7": "DH7/dh7", "DHC6": "DHT",
    "SF34": "SF3", "SB20": "Saab-2000", "JS41": "JS41", "B190": "b1900d", "BN2P": "BNI",
    # Business / GA
    "CL30": "Bombardier-Challenger/chal604", "CL35": "Bombardier-Challenger/chal604",
    "CL60": "Bombardier-Challenger/chal604",
    "GLEX": "CCX/bomb-5000", "GL5T": "CCX/bomb-5000", "GL7T": "CCX/bomb-5000",
    "E35L": "Embraer-Legacy/legacy", "E135L": "Embraer-Legacy/legacy",
    "H25B": "BAe-125/bae125", "H25C": "BAe-125/bae125", "C550": "Citation-Bravo/bravo",
    "C551": "Citation-Bravo/bravo", "C560": "Citation-Bravo/bravo",
    "BE20": "beech-200", "B350": "beech-200", "BE99": "beech99",
    "C172": "c172/c172p", "C177": "c177", "C182": "c182/c182", "C82R": "c182rg/c182rg",
    "C310": "c310/c310-dpm", "C421": "Cessna-421-Golden-Eagle/c421",
    "C208": "Cessna208Caravan/caravan", "C337": "Cessna337/Cessna337_SkymasterN53472",
    "DA42": "Diamond-Da42/da42", "DR40": "DR400/dr400",
    "P28A": "pa-28", "P28B": "pa-28", "P28R": "pa-28", "P28T": "pa-28",
}

# Closest-shape stand-ins (no exact FlightGear model): scaled to the real type's length by the site.
APPROX = {
    # large-cabin bizjets, rear engines
    "C680": "Bombardier-Challenger/chal604", "C68A": "Bombardier-Challenger/chal604",
    "C700": "Bombardier-Challenger/chal604", "C750": "Bombardier-Challenger/chal604",
    "FA7X": "Bombardier-Challenger/chal604", "FA8X": "Bombardier-Challenger/chal604",
    "FA50": "Bombardier-Challenger/chal604", "F900": "Bombardier-Challenger/chal604",
    "F2TH": "Bombardier-Challenger/chal604", "G280": "Bombardier-Challenger/chal604",
    "GLF4": "CCX/bomb-5000", "GLF5": "CCX/bomb-5000", "GLF6": "CCX/bomb-5000", "GA6C": "CCX/bomb-5000",
    "LEG2": "Embraer-Legacy/legacy", "E545": "Embraer-Legacy/legacy", "E550": "Embraer-Legacy/legacy",
    # light jets
    "E55P": "Citation-Bravo/bravo", "E50P": "Citation-Bravo/bravo", "C25A": "Citation-Bravo/bravo",
    "C25B": "Citation-Bravo/bravo", "C25C": "Citation-Bravo/bravo", "C525": "Citation-Bravo/bravo",
    "C56X": "Citation-Bravo/bravo", "HDJT": "Citation-Bravo/bravo", "PRM1": "Citation-Bravo/bravo",
    "PC24": "Citation-Bravo/bravo", "BE40": "BAe-125/bae125", "LJ35": "BAe-125/bae125",
    "LJ45": "BAe-125/bae125", "LJ75": "BAe-125/bae125",
    # low-wing singles
    "SR20": "pa-28", "SR22": "pa-28", "S22T": "pa-28", "BE33": "pa-28", "BE35": "pa-28", "BE36": "pa-28",
    "PA24": "pa-28", "PA32": "pa-28", "DA40": "pa-28", "M20P": "pa-28", "M20T": "pa-28", "PA46": "pa-28",
    "TBM7": "pa-28", "TBM8": "pa-28", "TBM9": "pa-28", "DV20": "pa-28",
    # high-wing singles / twins
    "M5": "c182/c182", "C206": "c182/c182", "C210": "c182rg/c182rg", "C152": "c172/c172p",
    "C150": "c172/c172p", "P210": "c182rg/c182rg", "BE58": "c310/c310-dpm", "PA34": "c310/c310-dpm",
    "PA44": "c310/c310-dpm", "DA62": "Diamond-Da42/da42",
}
for _k, _v in APPROX.items():
    TYPE_MAP.setdefault(_k, _v)


def main():
    with open(CATALOG) as f:
        cat = json.load(f)
    types, missing, airlines = {}, [], set()
    for icao, target in TYPE_MAP.items():
        folder, _, stem = target.partition("/")
        models = cat.get(folder)
        if not models:
            missing.append(f"{icao}->{target}")
            continue
        stem = stem or sorted(models)[0]
        if stem not in models:
            missing.append(f"{icao}->{target}")
            continue
        m = models[stem]
        base = f"fg/{folder}/{stem}"
        liv = {"default": {"uri": f"{base}.default.gltf", "name": ""}}
        extra = []      # registration / private paints: used for non-airline callsigns
        for name in m["liveries"]:
            codes = codes_for(name)
            if not codes and name.lower() not in ("staralliance", "airbus", "news"):
                extra.append({"uri": f"{base}.{name}.gltf", "name": name})
            for code in codes:
                if code not in liv:
                    liv[code] = {"uri": f"{base}.{name}.gltf", "name": name}
                    airlines.add(code)
        types[icao] = {"name": f"{folder}/{stem}", "length": m["length"], "span": m.get("span"), "liveries": liv}
        if m.get("gearTop"):
            types[icao]["gear"] = {"top": m["gearTop"], "up": bool(m.get("gearUp"))}
        if m.get("lights"):
            types[icao]["lights"] = m["lights"]
        if icao in APPROX:
            types[icao]["approx"] = True
        if extra:
            types[icao]["extra"] = extra
    manifest = {"types": types}
    with open(OUT, "w") as f:
        json.dump(manifest, f, separators=(",", ":"))
    n_liv = sum(len(t["liveries"]) - 1 for t in types.values())
    print(f"{len(types)} ICAO types, {n_liv} type+airline liveries, {len(airlines)} airlines")
    if missing:
        print("missing:", ", ".join(missing))
    unmapped = sorted({n for f in cat.values() for m in f.values() for n in m["liveries"] if not codes_for(n)})
    print(f"livery folders without an airline code ({len(unmapped)}):", " ".join(unmapped))


if __name__ == "__main__":
    main()
