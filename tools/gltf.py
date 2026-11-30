"""Minimal glTF 2.0 writer (stdlib only).

A Mesh holds flat-shaded triangles grouped by material. Coordinates are glTF
convention: +Y up, nose toward +Z (CesiumJS turns +Z-forward into +X-forward).
"""
import json
import math
import struct


def _sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _norm(v):
    l = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) or 1.0
    return (v[0] / l, v[1] / l, v[2] / l)


class Material:
    def __init__(self, name, color=(1, 1, 1, 1), image=None, metallic=0.0, roughness=0.6,
                 double_sided=True, alpha_blend=False, node="body"):
        self.name = name
        self.node = node            # glTF node (part) this material's triangles belong to
        self.color = color
        self.image = image          # relative uri, or None
        self.metallic = metallic
        self.roughness = roughness
        self.double_sided = double_sided
        self.alpha_blend = alpha_blend


class Mesh:
    def __init__(self):
        self.groups = {}            # material name -> [positions, normals, uvs]
        self.materials = {}

    def add_material(self, mat):
        self.materials[mat.name] = mat
        self.groups.setdefault(mat.name, ([], [], []))
        return mat.name

    def tri(self, mat, a, b, c, ua=(0, 0), ub=(0, 0), uc=(0, 0), normals=None):
        p, n, u = self.groups[mat]
        if normals is None:
            fn = _norm(_cross(_sub(b, a), _sub(c, a)))
            normals = (fn, fn, fn)
        p.extend((a, b, c))
        n.extend(normals)
        u.extend((ua, ub, uc))

    def quad(self, mat, a, b, c, d):
        self.tri(mat, a, b, c)
        self.tri(mat, a, c, d)

    def tri_count(self):
        return sum(len(g[0]) // 3 for g in self.groups.values())

    # ------------------------------------------------------------------ output
    def _pack(self):
        buf = bytearray()
        views, accessors = [], []
        node_prims = {}             # node name -> primitives

        def add_view(data, target=34962):
            while len(buf) % 4:
                buf.append(0)
            views.append({"buffer": 0, "byteOffset": len(buf), "byteLength": len(data), "target": target})
            buf.extend(data)
            return len(views) - 1

        mat_index = {}
        mats_json, images, textures = [], [], []
        for name, (pos, nor, uv) in self.groups.items():
            if not pos:
                continue
            m = self.materials[name]
            if name not in mat_index:
                pbr = {"baseColorFactor": list(m.color), "metallicFactor": m.metallic,
                       "roughnessFactor": m.roughness}
                if m.image:
                    uris = [i["uri"] for i in images]
                    if m.image not in uris:
                        images.append({"uri": m.image})
                        textures.append({"source": len(images) - 1, "sampler": 0})
                        uris.append(m.image)
                    pbr["baseColorTexture"] = {"index": uris.index(m.image)}
                mj = {"name": name, "pbrMetallicRoughness": pbr, "doubleSided": m.double_sided}
                if m.alpha_blend:
                    mj["alphaMode"] = "BLEND"
                mats_json.append(mj)
                mat_index[name] = len(mats_json) - 1

            # weld identical corners (position + normal + uv, rounded) and index them
            seen, indices = {}, []
            upos, unor, uuv = [], [], []
            for p_, n_, t_ in zip(pos, nor, uv):
                k = (round(p_[0], 4), round(p_[1], 4), round(p_[2], 4),
                     round(n_[0], 3), round(n_[1], 3), round(n_[2], 3),
                     round(t_[0], 5) if m.image else 0, round(t_[1], 5) if m.image else 0)
                i = seen.get(k)
                if i is None:
                    i = seen[k] = len(upos)
                    upos.append(p_); unor.append(n_); uuv.append(t_)
                indices.append(i)
            pos, nor, uv = upos, unor, uuv

            count = len(pos)
            if count < 65536:
                iv = add_view(struct.pack(f"<{len(indices)}H", *indices), 34963)
                ictype = 5123
            else:
                iv = add_view(struct.pack(f"<{len(indices)}I", *indices), 34963)
                ictype = 5125
            accessors.append({"bufferView": iv, "componentType": ictype, "count": len(indices), "type": "SCALAR"})
            ia = len(accessors) - 1
            mn = [min(v[i] for v in pos) for i in range(3)]
            mx = [max(v[i] for v in pos) for i in range(3)]
            pv = add_view(b"".join(struct.pack("<3f", *v) for v in pos))
            accessors.append({"bufferView": pv, "componentType": 5126, "count": count, "type": "VEC3",
                              "min": mn, "max": mx})
            pa = len(accessors) - 1
            nv = add_view(b"".join(struct.pack("<3f", *v) for v in nor))
            accessors.append({"bufferView": nv, "componentType": 5126, "count": count, "type": "VEC3"})
            na = len(accessors) - 1
            attrs = {"POSITION": pa, "NORMAL": na}
            if m.image:
                tv = add_view(b"".join(struct.pack("<2f", *v) for v in uv))
                accessors.append({"bufferView": tv, "componentType": 5126, "count": count, "type": "VEC2"})
                attrs["TEXCOORD_0"] = len(accessors) - 1
            node_prims.setdefault(m.node, []).append(
                {"attributes": attrs, "indices": ia, "material": mat_index[name], "mode": 4})

        while len(buf) % 4:
            buf.append(0)
        order = sorted(node_prims, key=lambda n: (n != "body", n))     # body first
        doc = {
            "asset": {"version": "2.0", "generator": "vatsim-3d tools/gltf.py"},
            "scene": 0,
            "scenes": [{"nodes": list(range(len(order)))}],
            "nodes": [{"name": n, "mesh": i} for i, n in enumerate(order)],
            "meshes": [{"name": n, "primitives": node_prims[n]} for n in order],
            "materials": mats_json,
            "accessors": accessors,
            "bufferViews": views,
            "buffers": [{"byteLength": len(buf)}],
        }
        if images:
            doc["images"] = images
            doc["textures"] = textures
            doc["samplers"] = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]
        return doc, bytes(buf)

    def write_glb(self, path):
        doc, buf = self._pack()
        js = json.dumps(doc, separators=(",", ":")).encode()
        js += b" " * ((4 - len(js) % 4) % 4)
        total = 12 + 8 + len(js) + 8 + len(buf)
        with open(path, "wb") as f:
            f.write(struct.pack("<III", 0x46546C67, 2, total))
            f.write(struct.pack("<II", len(js), 0x4E4F534A))
            f.write(js)
            f.write(struct.pack("<II", len(buf), 0x004E4942))
            f.write(buf)

    def write_gltf(self, path, bin_name):
        """Write <path>.gltf + shared bin. Returns the glTF dict for reuse as a livery template."""
        doc, buf = self._pack()
        doc["buffers"][0]["uri"] = bin_name
        import os
        with open(os.path.join(os.path.dirname(path), bin_name), "wb") as f:
            f.write(buf)
        with open(path, "w") as f:
            json.dump(doc, f, separators=(",", ":"))
        return doc
