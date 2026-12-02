// Account-free terrain: AWS Open Data "Terrarium" elevation tiles (Mapzen / Tilezen, public).
// Heights are metres above mean sea level; aircraft altitudes are MSL too, so both stay consistent.
import { geoidEnabled, geoidHeight } from './geoid.js?v=8ee6be1777';

// Terrarium goes to zoom 15 (~4.8 m at the equator, finer where the source is: US 3-10 m, parts of Europe,
// NZ...). High performance mode uses 15; the others 14 (~9.5 m, a quarter of the downloads).
let MAX_Z = 14;
export function setTerrainMaxZ(z) { MAX_Z = z; }
const SIZE = 65;

const cache = new Map();     // "z/x/y" -> Promise<Float32Array(256*256) | null>

// PNG decoding without a canvas. Reading pixels back from a canvas is not exact in privacy browsers:
// Brave "farbles" getImageData with random ±1 noise, and since height = R*256 + G + B/256, one step
// in R is a 256 m spike. So the PNG is decoded here: zlib via DecompressionStream, then un-filtered.
async function decodePng(buf) {
  const b = new Uint8Array(buf), dv = new DataView(buf);
  if (dv.getUint32(0) !== 0x89504e47) throw new Error('not a PNG');
  let w = 0, h = 0, depth = 0, ctype = 0, inter = 0, palette = null;
  const idat = [];
  for (let p = 8; p < b.length;) {
    const len = dv.getUint32(p), type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    const data = b.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); depth = b[p + 16]; ctype = b[p + 17]; inter = b[p + 20];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8 || inter !== 0 || ![2, 3, 6].includes(ctype)) throw new Error(`PNG type ${ctype}/${depth}/${inter}`);
  const raw = new Uint8Array(await new Response(
    new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const bpp = ctype === 2 ? 3 : ctype === 6 ? 4 : 1;
  const stride = w * bpp;
  const px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[dst + i - bpp] : 0;
      const c = y ? px[up + i] : 0;
      const d = y && i >= bpp ? px[up + i - bpp] : 0;
      let v = raw[src + i];
      if (f === 1) v += a;
      else if (f === 2) v += c;
      else if (f === 3) v += (a + c) >> 1;
      else if (f === 4) {
        const pp = a + c - d, pa = Math.abs(pp - a), pb = Math.abs(pp - c), pc = Math.abs(pp - d);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? c : d;
      }
      px[dst + i] = v;                                   // Uint8Array wraps mod 256, as PNG requires
    }
  }
  // -> RGB triplets
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    if (ctype === 3) { const k = px[i] * 3; rgb[i * 3] = palette[k]; rgb[i * 3 + 1] = palette[k + 1]; rgb[i * 3 + 2] = palette[k + 2]; }
    else { rgb[i * 3] = px[i * bpp]; rgb[i * 3 + 1] = px[i * bpp + 1]; rgb[i * 3 + 2] = px[i * bpp + 2]; }
  }
  return { w, h, rgb };
}

export function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  let p = cache.get(key);
  if (p) return p;
  p = fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`)
    .then(r => (r.ok ? r.arrayBuffer() : null))
    .then(buf => (buf ? decodePng(buf) : null))
    .then(img => {
      if (!img || img.w !== 256 || img.h !== 256) return null;
      const d = img.rgb;
      const hts = new Float32Array(256 * 256);
      // on Cesium World Terrain / Google ground, heights are ellipsoidal: add the geoid height (tile centre;
      // it changes by well under a metre across a tile at the zoom levels used for scenery)
      let off = 0;
      if (geoidEnabled()) {
        const n = 2 ** z;
        const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / n))) * 180 / Math.PI;
        off = geoidHeight(lat, (x + 0.5) / n * 360 - 180);
      }
      for (let i = 0; i < hts.length; i++) {
        const v = d[i * 3] * 256 + d[i * 3 + 1] + d[i * 3 + 2] / 256 - 32768;
        hts[i] = (v < 0 ? 0 : v) + off;              // flatten the sea floor
      }
      return hts;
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

/** Ground height (m) at a point from a terrarium tile (deepest by default), or null if unavailable.
 *  MSL, plus the geoid height when the ground is ellipsoid-based (same frame as everything drawn). */
export async function groundHeight(lon, lat, z = MAX_Z) {
  const n = 2 ** z;
  const fx = (lon + 180) / 360 * n;
  const r = lat * Math.PI / 180;
  const fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  const h = await loadTile(z, Math.floor(fx), Math.floor(fy));
  if (!h) return null;
  const u = Math.min(255, Math.floor((fx % 1) * 256)), v = Math.min(255, Math.floor((fy % 1) * 256));
  return h[v * 256 + u];
}
