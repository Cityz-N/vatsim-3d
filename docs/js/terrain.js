// Account-free terrain: AWS Open Data "Terrarium" elevation tiles (Mapzen / Tilezen, public).
// Heights are metres above mean sea level; aircraft altitudes are MSL too, so both stay consistent.
const MAX_Z = 14;            // terrarium goes to 15; 14 (~9 m) is plenty and halves the requests
const SIZE = 65;

const cache = new Map();     // "z/x/y" -> Promise<Float32Array(256*256) | null>

export function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  let p = cache.get(key);
  if (p) return p;
  p = fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`)
    .then(r => (r.ok ? r.blob() : null))
    .then(b => (b ? createImageBitmap(b) : null))
    .then(img => {
      if (!img) return null;
      const c = new OffscreenCanvas(256, 256);
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(256 * 256);
      for (let i = 0; i < h.length; i++) {
        const v = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
        h[i] = v < 0 ? 0 : v;                        // flatten the sea floor
      }
      return h;
    })
    .catch(() => { cache.delete(key); return null; });   // network error: allow a retry later
  cache.set(key, p);
  if (cache.size > 600) cache.delete(cache.keys().next().value);
  return p;
}

export function createTerrain() {
  return new Cesium.CustomHeightmapTerrainProvider({
    width: SIZE,
    height: SIZE,
    tilingScheme: new Cesium.WebMercatorTilingScheme(),
    credit: 'Terrain: Mapzen/Tilezen Terrarium (AWS Open Data)',
    callback: async (x, y, level) => {
      const z = Math.min(level, MAX_Z);
      const s = 2 ** (level - z);                     // child tiles of the deepest level
      const px = Math.floor(x / s), py = Math.floor(y / s);
      const h = await loadTile(z, px, py);
      const out = new Float32Array(SIZE * SIZE);
      if (!h) return out;
      const ox = (x - px * s) / s, oy = (y - py * s) / s;
      for (let j = 0; j < SIZE; j++) {
        const v = (oy + (j / (SIZE - 1)) / s) * 255;
        const v0 = Math.min(254, Math.floor(v)), fv = v - v0;
        for (let i = 0; i < SIZE; i++) {
          const u = (ox + (i / (SIZE - 1)) / s) * 255;
          const u0 = Math.min(254, Math.floor(u)), fu = u - u0;
          const a = h[v0 * 256 + u0], b = h[v0 * 256 + u0 + 1];
          const c = h[(v0 + 1) * 256 + u0], d = h[(v0 + 1) * 256 + u0 + 1];
          out[j * SIZE + i] = (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
        }
      }
      return out;
    },
  });
}

/** MSL ground height (m) at a point from the deepest terrarium tile, or null if not loaded yet. */
export async function groundHeight(lon, lat) {
  const n = 2 ** MAX_Z;
  const fx = (lon + 180) / 360 * n;
  const r = lat * Math.PI / 180;
  const fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  const h = await loadTile(MAX_Z, Math.floor(fx), Math.floor(fy));
  if (!h) return null;
  const u = Math.min(255, Math.floor((fx % 1) * 256)), v = Math.min(255, Math.floor((fy % 1) * 256));
  return h[v * 256 + u];
}
