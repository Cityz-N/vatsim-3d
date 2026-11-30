"""Convert downloaded FlightGear AI aircraft (fg-src/) into web glTF (site/models/fg/).

Per .ac model:  <model>.bin (shared geometry) + <model>.<livery>.gltf (one small JSON per livery)
Textures:       <livery>/<name>.jpg|png, max 1024 px (Pillow)
Catalog:        tools/cache/fg_catalog.json  (input for tools/build_manifest.py)

Usage: python tools/fg_convert.py [folder ...]
"""
import copy
import json
import shutil
import os
import sys
import time

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ac3d import AC, to_mesh, tex_key  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "fg-src")
OUT = os.path.join(HERE, "..", "site", "models", "fg")
CATALOG = os.path.join(HERE, "cache", "fg_catalog.json")
MAX_TEX = 1024
IMG_EXT = (".png", ".rgb", ".rgba", ".sgi", ".jpg", ".jpeg", ".bmp")

# objects that are effects, not aircraft surfaces
SKIP_WORDS = ("shadow", "light-cone", "lightcone", "landing-light", "beacon", "strobe", "navlight",
              "nav-light", "lightmap", "halo", "flare", "procedural_light", "prop-disc", "propdisc", "blur")


def skip_object(name):
    n = name.lower()
    return any(w in n for w in SKIP_WORDS)


PART_WORDS = ("light", "toggle", "flash", "nav", "taxi", "wheels", "tank", "cone", "lights")

LIGHT_NAMES = ("nav-left", "nav-right", "nav-tail", "strobe-left", "strobe-right", "strobe-tail",
               "beacon-top", "beacon-bottom")


def _xml_tree(path, seen):
    """Root children of a FlightGear PropertyList file, with include= files merged in first."""
    import xml.etree.ElementTree as ET
    if path in seen or not os.path.isfile(path):
        return []
    seen.add(path)
    try:
        root = ET.parse(path).getroot()
    except Exception:
        return []
    kids = []
    inc = root.get("include")
    if inc:
        kids += _xml_tree(os.path.join(os.path.dirname(path), inc), seen)
    return kids + list(root)


def _num(el, tag):
    t = el.find(tag) if el is not None else None
    try:
        return float(t.text) if t is not None and t.text else 0.0
    except ValueError:
        return 0.0


def _scan_xml(path, folder, info, off=(0.0, 0.0, 0.0), seen=None):
    """Collect gear select-animations and light offsets from one model XML (recursing into sub-models)."""
    seen = seen if seen is not None else set()
    for el in _xml_tree(path, seen):
        if el.tag == "path" and el.text and el.text.strip().lower().endswith(".ac"):
            info.setdefault("ac", set()).add(os.path.splitext(os.path.basename(el.text.strip()))[0].lower())
        elif el.tag == "animation" and (el.findtext("type") or "").strip() == "select":
            cond = el.find("condition")
            if cond is None:
                continue
            text = "".join(cond.itertext()).lower()
            names = [on.text.strip() for on in el.findall("object-name") if on.text]
            gear_named = [n for n in names if "gear" in n.lower()]
            if gear_named:
                # gear shown/hidden on any condition (gear position, airspeed, altitude...)
                for n in gear_named:
                    up = any(w in n.lower() for w in ("closed", "_up", "retract"))
                    info.setdefault("gear_up" if up else "gear_down", set()).add(n)
                continue
            if "gear" not in text:
                continue
            ops = [c.tag for c in cond.iter()]
            down = any(o.startswith("greater-than") for o in ops)
            if any(o == "equals" for o in ops):
                v = cond.find(".//equals/value")
                down = v is not None and (v.text or "").strip() not in ("0", "false")
            if any(o.startswith("less-than") for o in ops) and not down:
                down = False
            if "not" in ops:
                down = not down
            key = "gear_down" if down else "gear_up"
            for on in el.findall("object-name"):
                if on.text:
                    info.setdefault(key, set()).add(on.text.strip())
        elif el.tag == "model":
            name = (el.findtext("name") or "").strip()
            sub = (el.findtext("path") or "").strip()
            o = el.find("offsets")
            pos = (off[0] + _num(o, "x-m"), off[1] + _num(o, "y-m"), off[2] + _num(o, "z-m"))
            if name in LIGHT_NAMES:
                info.setdefault("lights", {})[name] = pos
            elif sub.lower().endswith(".xml") and not sub.startswith(("AI/", "Aircraft/", "Models/")):
                _scan_xml(os.path.join(os.path.dirname(path), sub), folder, info, pos, seen)


def model_infos(folder):
    """ac stem (lower) -> {'gear_down': names, 'gear_up': names, 'lights': {name: fg xyz}}"""
    out = {}
    for f in os.listdir(folder):
        if not f.lower().endswith(".xml"):
            continue
        info = {}
        _scan_xml(os.path.join(folder, f), folder, info)
        for stem in info.get("ac", ()):
            cur = out.setdefault(stem, {"gear_down": set(), "gear_up": set(), "lights": {}})
            cur["gear_down"] |= info.get("gear_down", set())
            cur["gear_up"] |= info.get("gear_up", set())
            for k, v in info.get("lights", {}).items():
                cur["lights"].setdefault(k, v)
    return out


def skip_part_file(fname):
    """Separate .ac files for lights, cones, wheels... are parts included by the XML, not aircraft."""
    s = os.path.splitext(fname)[0].lower()
    return any(w in s for w in PART_WORDS)


def index_images(folder):
    """lower basename (and stem) -> list of absolute paths, for every image in the aircraft folder."""
    idx = {}
    for root, _, files in os.walk(folder):
        for f in files:
            if f.lower().endswith(IMG_EXT):
                p = os.path.join(root, f)
                idx.setdefault(f.lower(), []).append(p)
                idx.setdefault(os.path.splitext(f.lower())[0], []).append(p)
    return idx


def default_texture(key, idx, folder):
    """Best default image for a texture key: Textures/Default, then next to the model, then anywhere."""
    cands = idx.get(key) or idx.get(os.path.splitext(key)[0]) or []
    if not cands:
        return None
    def rank(p):
        rel = os.path.relpath(p, folder).replace("\\", "/").lower()
        if rel.startswith("textures/default/"):
            return 0
        if not rel.startswith("textures/"):
            return 1
        return 2
    return sorted(cands, key=rank)[0]


_tex_done = {}


def convert_texture(src, out_dir, stem):
    """-> (relative file name, has_alpha). Cached per (src, out_dir)."""
    k = (src, out_dir)
    if k in _tex_done:
        return _tex_done[k]
    os.makedirs(out_dir, exist_ok=True)
    try:
        im = Image.open(src)
        im.load()
    except Exception as e:
        print(f"   ! texture {src}: {e}")
        _tex_done[k] = (None, False)
        return _tex_done[k]
    has_alpha = False
    if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
        im = im.convert("RGBA")
        lo, _ = im.getchannel("A").getextrema()
        has_alpha = lo < 250
    if max(im.size) > MAX_TEX:
        s = MAX_TEX / max(im.size)
        im = im.resize((max(1, round(im.width * s)), max(1, round(im.height * s))), Image.LANCZOS)
    if has_alpha:
        name = stem + ".png"
        im.save(os.path.join(out_dir, name), optimize=True)
    else:
        name = stem + ".jpg"
        im.convert("RGB").save(os.path.join(out_dir, name), quality=84, optimize=True, progressive=True)
    _tex_done[k] = (name, has_alpha)
    return _tex_done[k]


def convert_model(folder_name, ac_path, idx, catalog, infos=None):
    folder = os.path.join(SRC, folder_name)
    stem = os.path.splitext(os.path.basename(ac_path))[0]
    t = time.time()
    try:
        ac = AC(ac_path)
    except Exception as e:
        print(f"   ! {ac_path}: {e}")
        return
    info = (infos or {}).get(stem.lower())
    if info is None and infos and len(infos) == 1:
        info = next(iter(infos.values()))
    info = info or {"gear_down": set(), "gear_up": set(), "lights": {}}
    gd = {n.lower() for n in info["gear_down"]}
    gu = {n.lower() for n in info["gear_up"]}
    if not gd:
        # no gear animation in the XML: fall back to objects named like gear in the model itself
        for ob in ac.objects:
            for n in ob["parents"] + (ob["name"],):
                ln = n.lower()
                if "gear" in ln and not any(w in ln for w in ("door", "closed", "bay", "well")):
                    gd.add(ln)

    def node_of(ob):
        names = [n.lower() for n in ob["parents"] + (ob["name"],)]
        if any(n in gd for n in names):
            return "gear_down"
        if any(n in gu for n in names):
            return "gear_up"
        return "body"

    mesh = to_mesh(ac, skip=skip_object, node_of=node_of)
    if mesh.tri_count() == 0:
        return

    # put origin at ground contact point, centred fore-aft and left-right
    pts = [p for g in mesh.groups.values() for p in g[0]]
    mn = [min(p[i] for p in pts) for i in range(3)]
    mx = [max(p[i] for p in pts) for i in range(3)]
    cx, cz = (mn[0] + mx[0]) / 2, (mn[2] + mx[2]) / 2
    for g in mesh.groups.values():
        g[0][:] = [(p[0] - cx, p[1] - mn[1], p[2] - cz) for p in g[0]]
    length, span, height = mx[2] - mn[2], mx[0] - mn[0], mx[1] - mn[1]

    # gear: top of the gear-down part (how far it travels up when retracting)
    gear_pts = [p for n, g in mesh.groups.items() if mesh.materials[n].node == "gear_down" for p in g[0]]
    gear_top = round(max(p[1] for p in gear_pts), 2) if gear_pts else None
    # lights: FlightGear body offsets (x aft, y right, z up) -> AC (x, z, -y) -> glTF (-y, z, -x), recentred
    lights = {}
    for k, (fx, fy, fz) in info["lights"].items():
        lights[k] = [round(-fy - cx, 2), round(fz - mn[1], 2), round(-fx - cz, 2)]

    keys = sorted({m.image for m in mesh.materials.values() if m.image})
    out_dir = os.path.join(OUT, folder_name)
    os.makedirs(out_dir, exist_ok=True)
    bin_name = f"{stem}.bin"
    template = mesh.write_gltf(os.path.join(out_dir, f"{stem}.default.gltf"), bin_name)

    # livery folders = Textures/<X> containing at least one of this model's texture names
    tex_root = os.path.join(folder, "Textures")
    liveries = {}
    if os.path.isdir(tex_root):
        for d in sorted(os.listdir(tex_root)):
            ld = os.path.join(tex_root, d)
            if not os.path.isdir(ld) or d.lower() == "default":
                continue
            files = {f.lower(): os.path.join(ld, f) for f in os.listdir(ld)}
            stems = {os.path.splitext(f)[0]: p for f, p in files.items()}
            hit = {k: files.get(k) or stems.get(os.path.splitext(k)[0]) for k in keys}
            hit = {k: v for k, v in hit.items() if v}
            if hit:
                liveries[d] = hit

    def write_livery(name, chosen):
        doc = copy.deepcopy(template)
        alpha_imgs = set()
        for i, img in enumerate(doc.get("images", [])):
            key = img["uri"]
            src = chosen.get(key) or default_texture(key, idx, folder)
            if not src:
                img["uri"] = "../../_blank.png"
                continue
            sub = name if key in chosen else "_default"
            fn, has_a = convert_texture(src, os.path.join(out_dir, sub), os.path.splitext(key)[0])
            img["uri"] = f"{sub}/{fn}" if fn else "../../_blank.png"
            if has_a:
                alpha_imgs.add(i)
        for m in doc["materials"]:
            t_ = m["pbrMetallicRoughness"].get("baseColorTexture")
            if t_ and doc["textures"][t_["index"]]["source"] in alpha_imgs and m.get("alphaMode") != "BLEND":
                m["alphaMode"] = "MASK"
                m["alphaCutoff"] = 0.5
        path = os.path.join(out_dir, f"{stem}.{name}.gltf")
        with open(path, "w") as f:
            json.dump(doc, f, separators=(",", ":"))

    write_livery("default", {})
    for name, chosen in liveries.items():
        write_livery(name, chosen)

    catalog.setdefault(folder_name, {})[stem] = {
        "length": round(length, 2), "span": round(span, 2), "height": round(height, 2),
        "tris": mesh.tri_count(), "liveries": sorted(liveries), "textures": keys,
        "gearTop": gear_top, "gearUp": any(m.node == "gear_up" for m in mesh.materials.values()),
        "lights": lights,
    }
    print(f"  {folder_name}/{stem}: {mesh.tri_count()} tris, L={length:.1f} S={span:.1f} H={height:.1f}, "
          f"{len(liveries)} liveries, gear={'y' if gear_top else '-'}, lights={len(lights)} "
          f"({time.time() - t:.1f}s)")


def main():
    os.makedirs(OUT, exist_ok=True)
    # the GPL text must always ship next to the converted models
    shutil.copyfile(os.path.join(HERE, "LICENSE-GPL-2.0.md"), os.path.join(OUT, "LICENSE-GPL-2.0.md"))
    blank = os.path.join(OUT, "..", "_blank.png")
    if not os.path.exists(blank):
        Image.new("RGB", (4, 4), (235, 237, 240)).save(blank)
    catalog = {}
    if os.path.exists(CATALOG):
        with open(CATALOG) as f:
            catalog = json.load(f)
    folders = sys.argv[1:] or sorted(d for d in os.listdir(SRC) if os.path.isdir(os.path.join(SRC, d)))
    for fn in folders:
        folder = os.path.join(SRC, fn)
        acs = []
        for root, _, files in os.walk(folder):
            acs += [os.path.join(root, f) for f in files
                    if f.lower().endswith(".ac") and not skip_part_file(f)]
        if not acs:
            continue
        print(fn)
        catalog.pop(fn, None)
        idx = index_images(folder)
        infos = model_infos(folder)
        for ac in sorted(acs):
            convert_model(fn, ac, idx, catalog, infos)
        with open(CATALOG, "w") as f:
            json.dump(catalog, f, indent=1)


if __name__ == "__main__":
    main()
