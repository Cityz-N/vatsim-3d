"""Pre-publish checks for site/ (GitHub Pages is case-sensitive and runs Jekyll by default).

- every uri in every .gltf and every manifest entry exists with EXACT case
- no file over 50 MB (GitHub warns at 50, refuses at 100)
- reports file count / total size and underscore-prefixed paths (need .nojekyll)
"""
import json
import os
import sys

SITE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "site")


def exact_exists(root, rel):
    """True if rel exists under root with exactly this case on every path segment."""
    cur = root
    for part in rel.replace("\\", "/").split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            cur = os.path.dirname(cur)
            continue
        try:
            names = os.listdir(cur)
        except OSError:
            return False
        if part not in names:
            return False
        cur = os.path.join(cur, part)
    return True


def main():
    problems, total, count, under, big = [], 0, 0, set(), []
    for root, _, files in os.walk(SITE):
        for f in files:
            p = os.path.join(root, f)
            rel = os.path.relpath(p, SITE).replace("\\", "/")
            if rel.startswith("dev/"):
                continue
            s = os.path.getsize(p)
            total += s
            count += 1
            if s > 50e6:
                big.append((rel, s))
            if any(seg.startswith("_") for seg in rel.split("/")):
                under.add(rel.split("/_")[0] + "/_…")
            if f.endswith(".gltf"):
                doc = json.load(open(p))
                for k in ("buffers", "images"):
                    for item in doc.get(k, []):
                        u = item.get("uri")
                        if u and not u.startswith("data:") and not exact_exists(root, u):
                            problems.append(f"{rel}: {k} uri {u}")
    man = json.load(open(os.path.join(SITE, "models", "manifest.json")))
    for t, m in man["types"].items():
        for liv in list(m["liveries"].values()) + m.get("extra", []):
            if not exact_exists(os.path.join(SITE, "models"), liv["uri"]):
                problems.append(f"manifest {t}: {liv['uri']}")
    print(f"{count} files, {total / 1e6:.1f} MB (excluding dev/)")
    print(f"underscore paths (need .nojekyll): {len(under)}")
    print("files > 50 MB:", big or "none")
    print(f"broken / wrong-case references: {len(problems)}")
    for p in problems[:30]:
        print("  ", p)
    return 1 if problems or big else 0


if __name__ == "__main__":
    sys.exit(main())
