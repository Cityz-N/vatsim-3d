"""AC3D (.ac) reader -> tools/gltf.Mesh.

FlightGear .ac axes: +X aft, +Y up, +Z left. glTF output: +Y up, nose toward +Z, +X left
(a proper rotation, so face winding is kept).
"""
import math
import os
import re
import shlex

from gltf import Mesh, Material


def _mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]


def _apply(m, t, v):
    return (m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2] + t[0],
            m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2] + t[1],
            m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2] + t[2])


def _norm(v):
    l = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    return (v[0] / l, v[1] / l, v[2] / l) if l > 1e-12 else None


def _face_normal(pts):
    # Newell's method: robust for non-planar / concave polygons
    nx = ny = nz = 0.0
    n = len(pts)
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        nx += (a[1] - b[1]) * (a[2] + b[2])
        ny += (a[2] - b[2]) * (a[0] + b[0])
        nz += (a[0] - b[0]) * (a[1] + b[1])
    return _norm((nx, ny, nz))


class AC:
    """Parsed AC3D file: list of materials and flattened objects in world space."""

    def __init__(self, path):
        self.path = path
        self.materials = []
        self.objects = []          # dicts: name, texture, texrep, texoff, crease, verts, surfs
        with open(path, "r", encoding="latin-1") as f:
            self._lines = f.read().splitlines()
        self._i = 0
        if not self._lines or not self._lines[0].startswith("AC3D"):
            raise ValueError("not an AC3D file")
        self._i = 1
        ident = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
        while self._i < len(self._lines):
            line = self._lines[self._i].strip()
            if line.startswith("MATERIAL"):
                self.materials.append(self._material(line))
                self._i += 1
            elif line.startswith("OBJECT"):
                self._object(ident, (0, 0, 0), ())
            else:
                self._i += 1

    @staticmethod
    def _material(line):
        tok = shlex.split(line, posix=True)
        d = {"name": tok[1], "rgb": (1, 1, 1), "trans": 0.0}
        for k in range(2, len(tok)):
            if tok[k] == "rgb":
                d["rgb"] = tuple(float(x) for x in tok[k + 1:k + 4])
            elif tok[k] == "trans":
                d["trans"] = float(tok[k + 1])
        return d

    def _next(self):
        line = self._lines[self._i]
        self._i += 1
        return line

    def _object(self, prot, ploc, parents):
        self._i += 1                 # OBJECT line
        ob = {"name": "", "texture": None, "texrep": (1, 1), "texoff": (0, 0), "crease": 61.0,
              "verts": [], "surfs": [], "hidden": False, "parents": parents}
        rot = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
        loc = (0.0, 0.0, 0.0)
        kids = 0
        while self._i < len(self._lines):
            line = self._next().strip()
            if not line:
                continue
            key, _, rest = line.partition(" ")
            if key == "name":
                ob["name"] = rest.strip().strip('"')
            elif key == "data":
                n = int(rest)
                got = 0
                while got < n and self._i < len(self._lines):      # data may span lines
                    got += len(self._next()) + 1
            elif key == "texture":
                ob["texture"] = rest.strip().strip('"')
            elif key == "texrep":
                ob["texrep"] = tuple(float(x) for x in rest.split()[:2])
            elif key == "texoff":
                ob["texoff"] = tuple(float(x) for x in rest.split()[:2])
            elif key == "rot":
                v = [float(x) for x in rest.split()]
                rot = [v[0:3], v[3:6], v[6:9]]
            elif key == "loc":
                loc = tuple(float(x) for x in rest.split()[:3])
            elif key == "crease":
                ob["crease"] = float(rest)
            elif key == "hidden":
                ob["hidden"] = True
            elif key == "numvert":
                n = int(rest)
                vs = []
                for _ in range(n):
                    p = self._next().split()
                    vs.append((float(p[0]), float(p[1]), float(p[2])))
                ob["verts"] = vs
            elif key == "numsurf":
                for _ in range(int(rest)):
                    self._surf(ob)
            elif key == "kids":
                kids = int(rest)
                break
        # AC3D: rot is applied to the object's vertices, then loc; all relative to the parent
        wrot = _mat_mul(prot, rot)
        wloc = _apply(prot, ploc, loc)
        ob["verts"] = [_apply(wrot, wloc, v) for v in ob["verts"]]
        if ob["surfs"]:
            self.objects.append(ob)
        for _ in range(kids):
            # skip to next OBJECT
            while self._i < len(self._lines) and not self._lines[self._i].lstrip().startswith("OBJECT"):
                self._i += 1
            if self._i < len(self._lines):
                self._object(wrot, wloc, parents + (ob["name"],))

    def _surf(self, ob):
        line = self._next().split()
        while line and line[0] != "SURF":
            line = self._next().split()
        flags = int(line[1], 16)
        mat = 0
        refs = []
        while True:
            p = self._next().split()
            if not p:
                continue
            if p[0] == "mat":
                mat = int(p[1])
            elif p[0] == "refs":
                for _ in range(int(p[1])):
                    r = self._next().split()
                    refs.append((int(r[0]), float(r[1]) if len(r) > 1 else 0.0,
                                 float(r[2]) if len(r) > 2 else 0.0))
                break
        if flags & 0x0F == 0 and len(refs) >= 3:       # polygons only; lines are skipped
            ob["surfs"].append((flags, mat, refs))


def tex_key(texture):
    """Texture reference -> lower-case basename (authors' absolute paths are ignored)."""
    if not texture:
        return None
    return os.path.basename(texture.replace("\\", "/")).lower()


def to_mesh(ac, skip=None, node_of=None):
    """Build a Mesh. Material names are 'm<mat>|<texkey>'; Material.image holds texkey (placeholder).

    skip: optional predicate(object_name) -> True to drop an object (e.g. shadows, light cones).
    """
    mesh = Mesh()
    for ob in ac.objects:
        if ob["hidden"] or (skip and skip(ob["name"])):
            continue
        node = node_of(ob) if node_of else "body"
        vs = [(v[2], v[1], -v[0]) for v in ob["verts"]]         # AC -> glTF axes
        key = tex_key(ob["texture"])
        rep, off = ob["texrep"], ob["texoff"]
        cos_crease = math.cos(math.radians(min(179.0, max(0.0, ob["crease"]))))

        faces = []
        for flags, mi, refs in ob["surfs"]:
            idx = [r[0] for r in refs if r[0] < len(vs)]
            if len(idx) < 3:
                continue
            fn = _face_normal([vs[i] for i in idx])
            if fn is None:
                continue
            faces.append((flags, mi, refs, fn))

        # vertex -> faces (smooth shading with crease angle)
        adj = {}
        for fi, (flags, mi, refs, fn) in enumerate(faces):
            if flags & 0x10:
                for r in refs:
                    adj.setdefault(r[0], []).append(fi)

        for fi, (flags, mi, refs, fn) in enumerate(faces):
            m = ac.materials[mi] if mi < len(ac.materials) else {"name": "x", "rgb": (1, 1, 1), "trans": 0}
            name = f"{node}#m{mi}|{key or ''}|{'2' if flags & 0x20 else '1'}"
            if name not in mesh.materials:
                alpha = 1.0 - m["trans"]
                col = tuple(m["rgb"]) + (alpha,)
                mesh.add_material(Material(name, col, image=key, roughness=0.55, metallic=0.0,
                                           double_sided=bool(flags & 0x20), alpha_blend=alpha < 0.99,
                                           node=node))
            corners = []
            for (vi, u, v) in refs:
                if vi >= len(vs):
                    continue
                if flags & 0x10:
                    s = [0.0, 0.0, 0.0]
                    for fj in adj.get(vi, ()):
                        n2 = faces[fj][3]
                        if n2[0] * fn[0] + n2[1] * fn[1] + n2[2] * fn[2] >= cos_crease:
                            s[0] += n2[0]; s[1] += n2[1]; s[2] += n2[2]
                    nn = _norm(s) or fn
                else:
                    nn = fn
                uv = (u * rep[0] + off[0], 1.0 - (v * rep[1] + off[1]))
                corners.append((vs[vi], uv, nn))
            for k in range(1, len(corners) - 1):                  # fan triangulation
                a, b, c = corners[0], corners[k], corners[k + 1]
                mesh.tri(name, a[0], b[0], c[0], a[1], b[1], c[1], normals=(a[2], b[2], c[2]))
    return mesh
