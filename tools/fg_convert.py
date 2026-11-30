"""Convert downloaded FlightGear AI aircraft (fg-src/) into web glTF (site/models/fg/).

Per .ac model:  <model>.bin (shared geometry) + <model>.<livery>.gltf (one small JSON per livery)
Textures:       <livery>/<name>.jpg|png, max 1024 px (Pillow)
Catalog:        tools/cache/fg_catalog.json  (input for tools/build_manifest.py)

Usage: python tools/fg_convert.py [folder ...]
"""
import copy
import json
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


def convert_model(folder_name, ac_path, idx, catalog):
    folder = os.path.join(SRC, folder_name)
    stem = os.path.splitext(os.path.basename(ac_path))[0]
    t = time.time()
    try:
        ac = AC(ac_path)
    except Exception as e:
        print(f"   ! {ac_path}: {e}")
        return
    mesh = to_mesh(ac, skip=skip_object)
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
    }
    print(f"  {folder_name}/{stem}: {mesh.tri_count()} tris, L={length:.1f} S={span:.1f} H={height:.1f}, "
          f"{len(liveries)} liveries ({time.time() - t:.1f}s)")


def main():
    os.makedirs(OUT, exist_ok=True)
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
        for ac in sorted(acs):
            convert_model(fn, ac, idx, catalog)
        with open(CATALOG, "w") as f:
            json.dump(catalog, f, indent=1)


if __name__ == "__main__":
    main()
