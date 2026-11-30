"""Generate low-poly stand-in aircraft (one per family) as GLB.

These are used whenever no FlightGear model matches the aircraft type.
Run:  python tools/make_fallback_models.py
"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from gltf import Mesh, Material  # noqa: E402

OUT = os.path.join(os.path.dirname(__file__), "..", "site", "models", "fallback")

WHITE = (0.93, 0.94, 0.96, 1)
GREY = (0.62, 0.65, 0.70, 1)
DARK = (0.25, 0.27, 0.30, 1)
TAIL = (0.20, 0.38, 0.62, 1)
GLASS = (0.10, 0.13, 0.18, 1)


def prism(m, mat, profile, sides=10, yscale=1.0, y0=0.0):
    """Body of revolution along +Z. profile = [(z, radius), ...] from tail to nose."""
    rings = []
    for z, r in profile:
        ring = []
        for i in range(sides):
            a = 2 * math.pi * i / sides
            ring.append((r * math.cos(a), y0 + r * math.sin(a) * yscale, z))
        rings.append(ring)
    for k in range(len(rings) - 1):
        A, B = rings[k], rings[k + 1]
        for i in range(sides):
            j = (i + 1) % sides
            m.quad(mat, A[i], A[j], B[j], B[i])
    # caps
    for ring, flip in ((rings[0], True), (rings[-1], False)):
        c = (0, y0, ring[0][2])
        for i in range(sides):
            j = (i + 1) % sides
            if flip:
                m.tri(mat, c, ring[j], ring[i])
            else:
                m.tri(mat, c, ring[i], ring[j])


def slab(m, mat, root, tip, root_chord, tip_chord, thick, mirror=True):
    """Flat tapered surface. root/tip = leading-edge (x, y, z)."""
    def one(sign):
        r = (root[0] * sign, root[1], root[2])
        t = (tip[0] * sign, tip[1], tip[2])
        pts = [r, t, (t[0], t[1], t[2] - tip_chord), (r[0], r[1], r[2] - root_chord)]
        top = [(p[0], p[1] + thick / 2, p[2]) for p in pts]
        bot = [(p[0], p[1] - thick / 2, p[2]) for p in pts]
        m.quad(mat, *top)
        m.quad(mat, *reversed(bot))
        for i in range(4):
            j = (i + 1) % 4
            m.quad(mat, top[i], bot[i], bot[j], top[j])
    one(1)
    if mirror:
        one(-1)


def fin(m, mat, base_z, root_chord, tip_chord, height, sweep, y0, thick):
    """Vertical tail. base_z = leading edge at root."""
    pts = [(0, y0, base_z), (0, y0 + height, base_z - sweep),
           (0, y0 + height, base_z - sweep - tip_chord), (0, y0, base_z - root_chord)]
    L = [(-thick / 2, p[1], p[2]) for p in pts]
    R = [(thick / 2, p[1], p[2]) for p in pts]
    m.quad(mat, *R)
    m.quad(mat, *reversed(L))
    for i in range(4):
        j = (i + 1) % 4
        m.quad(mat, R[i], L[i], L[j], R[j])


def nacelle(m, mat, x, y, z, length, r, sides=8):
    tmp = Mesh()
    tmp.add_material(Material("t"))
    prism(tmp, "t", [(z - length, r * 0.75), (z - length * 0.25, r), (z, r * 0.92)], sides=sides)
    for (a, b, c) in zip(*[iter(tmp.groups["t"][0])] * 3):
        m.tri(mat, (a[0] + x, a[1] + y, a[2]), (b[0] + x, b[1] + y, b[2]), (c[0] + x, c[1] + y, c[2]))


def airliner(L, span, R, wing_y, engines, tail="low", eng_r=None, sweep=0.35, prop=False):
    m = Mesh()
    for mat in (Material("body", WHITE, roughness=0.4), Material("wing", GREY, roughness=0.5),
                Material("tail", TAIL, roughness=0.45), Material("eng", DARK, roughness=0.5),
                Material("glass", GLASS, roughness=0.2)):
        m.add_material(mat)
    z0 = -L / 2
    prism(m, "body", [(z0, R * 0.15), (z0 + L * 0.06, R * 0.55), (z0 + L * 0.18, R),
                      (z0 + L * 0.86, R), (z0 + L * 0.95, R * 0.7), (z0 + L, R * 0.12)], sides=12)
    # cockpit windows strip
    zc = z0 + L * 0.93
    slab(m, "glass", (R * 0.05, R * 0.55, zc), (R * 0.62, R * 0.25, zc - L * 0.005), L * 0.02, L * 0.02,
         R * 0.06)
    chord = span * 0.16
    wz = z0 + L * 0.55
    slab(m, "wing", (R * 0.5, wing_y, wz), (span / 2, wing_y + span * 0.03, wz - span * sweep * 0.5),
         chord, chord * 0.32, R * 0.18)
    tz = z0 + L * 0.14
    if tail == "T":
        fin(m, "tail", tz + L * 0.04, L * 0.12, L * 0.08, R * 2.6, L * 0.06, R * 0.6, R * 0.12)
        slab(m, "wing", (0, R * 3.2, tz - L * 0.02), (span * 0.17, R * 3.2, tz - L * 0.06), L * 0.08,
             L * 0.045, R * 0.1)
    else:
        fin(m, "tail", tz + L * 0.04, L * 0.14, L * 0.07, R * 3.0, L * 0.08, R * 0.6, R * 0.12)
        slab(m, "wing", (R * 0.3, R * 0.2, tz), (span * 0.19, R * 0.4, tz - L * 0.05), L * 0.09,
             L * 0.04, R * 0.1)
    er = eng_r or R * 0.45
    for (ex, ey, ez) in engines:
        nacelle(m, "eng", ex, ey, ez, er * 4.2, er)
        nacelle(m, "eng", -ex, ey, ez, er * 4.2, er)
        if prop:
            slab(m, "eng", (0.0 + ex, ey - er * 3.5, ez + 0.1), (ex, ey + er * 3.5, ez + 0.1), 0.25, 0.25,
                 0.05, mirror=False)
            slab(m, "eng", (-ex, ey - er * 3.5, ez + 0.1), (-ex, ey + er * 3.5, ez + 0.1), 0.25, 0.25, 0.05,
                 mirror=False)
    return m


FAMILIES = {
    # name: builder
    "narrow": lambda: airliner(38, 35, 2.0, -0.9, [(5.8, -1.7, 4.0)]),
    "wide": lambda: airliner(66, 62, 3.1, -1.4, [(10.0, -2.6, 9.0)], eng_r=1.6),
    "quad": lambda: airliner(70, 65, 3.2, -1.2, [(11.0, -2.5, 8.0), (20.0, -1.7, 3.0)], eng_r=1.3),
    "regional": lambda: airliner(32, 24, 1.4, -0.7, [(2.4, 0.9, -9.5)], tail="T", eng_r=0.7, sweep=0.3),
    "bizjet": lambda: airliner(21, 19, 1.1, -0.5, [(1.9, 0.7, -5.5)], tail="T", eng_r=0.5, sweep=0.3),
    "turboprop": lambda: airliner(27, 27, 1.4, 1.2, [(4.1, 0.8, 4.0)], tail="T", eng_r=0.55, sweep=0.02,
                                  prop=True),
    "ga": lambda: airliner(8.3, 11, 0.6, 0.55, [], tail="low", sweep=0.0),
}


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, build in FAMILIES.items():
        m = build()
        # Origin on the ground contact point, so CLAMP_TO_GROUND puts the wheels on the tarmac.
        lift = 0.4 - min(p[1] for g in m.groups.values() for p in g[0])
        for g in m.groups.values():
            g[0][:] = [(p[0], p[1] + lift, p[2]) for p in g[0]]
        path = os.path.join(OUT, name + ".glb")
        m.write_glb(path)
        print(f"{name:10s} {m.tri_count():5d} tris  {os.path.getsize(path):7d} bytes")


if __name__ == "__main__":
    main()
