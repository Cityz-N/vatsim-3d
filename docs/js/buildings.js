// 3D buildings from OpenStreetMap, via OpenFreeMap vector tiles (OpenMapTiles schema, no key).
// Zoom-14 tiles around the camera are fetched, the "building" layer decoded, and each tile becomes
// one batched Cesium Primitive of extruded footprints sitting on our Terrarium terrain.
import { loadTile as loadTerrainTile } from './terrain.js';

const Z = 14;
const N = 2 ** Z;
const TILEJSON = 'https://tiles.openfreemap.org/planet';
const MAX_CONCURRENT = 3;
const MAX_TILES_FALLBACK = 160;  // cached building tiles (was 40: tiles reloaded when panning back)
const SHOW_BELOW_M = 30000;      // camera height above ground under which buildings / lights are drawn

// ------------------------------------------------------------ night light styles
const lightStyle = (hex, size, glowAlpha, glowW) => {
  const c = Cesium.Color.fromCssColorString(hex);
  return { c, s: size, o: c.withAlpha(glowAlpha), w: glowW };
};
// pinpoints, like real lights seen from altitude (a soft 1 px halo, not blobs)
const L_SODIUM = lightStyle('#ffae55', 1.6, 0.22, 1.2);       // residential street lights
const L_LED = lightStyle('#fff2dc', 1.5, 0.2, 1.0);           // main roads
const L_WINDOW = lightStyle('#ffcf7a', 1.3, 0.15, 0.8);
const L_WINDOW_COOL = lightStyle('#dfe9ff', 1.3, 0.15, 0.8);
const L_RWY = lightStyle('#ffffff', 2.0, 0.25, 1.2);
const L_RWY_CL = lightStyle('#f3f6ff', 1.2, 0.15, 0.6);
const L_TWY = lightStyle('#3dff80', 1.4, 0.2, 0.8);
const L_FLOOD = lightStyle('#fff0cf', 3.0, 0.3, 2.5);         // apron floodlight masts
const LIGHT_SCALE = new Cesium.NearFarScalar(300, 1.35, 15000, 0.45);
const LIGHT_FADE = new Cesium.NearFarScalar(30000, 1, 70000, 0);
// street-light spacing per OpenMapTiles road class (metres); both = poles on both sides;
// major = also lit in the outer (z12) ring
const ROAD_SPACING = {
  motorway: { m: 55, white: true, both: true, major: true }, trunk: { m: 50, white: true, major: true },
  primary: { m: 40, white: true, major: true }, secondary: { m: 38, major: true }, tertiary: { m: 36, major: true },
  minor: { m: 34 }, service: { m: 45 },
};
// light tiles: z13 (all streets, windows, airports) around the view, z12 (main roads, runways) further out
const LIGHT_RINGS = [{ z: 13, r: 3 }, { z: 12, r: 3, outer: true }];
// Cache sizes scale with device memory (navigator.deviceMemory: GB, rounded, Chromium only; 4 if unknown).
// Each light is a small JS object (~1 KB with its GPU share), so lights get a total budget, not a tile count.
const DEVICE_GB = navigator.deviceMemory || 4;
export const CACHE = DEVICE_GB >= 8 ? { tiles: 400, lights: 600000, lightTiles: 300 }
                   : DEVICE_GB >= 4 ? { tiles: 200, lights: 300000, lightTiles: 160 }
                   : { tiles: 80, lights: 110000, lightTiles: 70 };
const MAX_LIGHT_TILES = CACHE.lightTiles;

const { Cartesian3, Color, PolygonHierarchy, PolygonGeometry, GeometryInstance,
        ColorGeometryInstanceAttribute, PerInstanceColorAppearance, Primitive } = Cesium;

// ------------------------------------------------------------ minimal protobuf / MVT decoding
class Pbf {
  constructor(buf) { this.b = buf; this.p = 0; }
  varint() {
    let r = 0, s = 1, b;
    do { b = this.b[this.p++]; r += (b & 0x7f) * s; s *= 128; } while (b & 0x80);
    return r;
  }
  bytes() { const n = this.varint(); const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  skip(wt) {
    if (wt === 0) this.varint();
    else if (wt === 1) this.p += 8;
    else if (wt === 2) this.p += this.varint();
    else if (wt === 5) this.p += 4;
    else throw new Error('wire type ' + wt);
  }
}
const td = new TextDecoder();
const zz = n => (n % 2 ? -(n + 1) / 2 : n / 2);

function readValue(buf) {
  const p = new Pbf(buf);
  let v = null;
  while (p.p < buf.length) {
    const t = p.varint(), f = t >> 3, wt = t & 7;
    if (f === 1) v = td.decode(p.bytes());
    else if (f === 2) { v = new DataView(buf.buffer, buf.byteOffset + p.p, 4).getFloat32(0, true); p.p += 4; }
    else if (f === 3) { v = new DataView(buf.buffer, buf.byteOffset + p.p, 8).getFloat64(0, true); p.p += 8; }
    else if (f === 4 || f === 5) v = p.varint();
    else if (f === 6) v = zz(p.varint());
    else if (f === 7) v = !!p.varint();
    else p.skip(wt);
  }
  return v;
}

function packed(buf) {
  const p = new Pbf(buf), out = [];
  while (p.p < buf.length) out.push(p.varint());
  return out;
}

const WANT_LAYERS = new Set(['building', 'transportation', 'aeroway']);

/** -> { extent, building: [...], transportation: [...], aeroway: [...] };
 *  features are { props, polygons: [[outer, hole...], ...] } or { props, lines: [[pt...], ...] } */
function decodeTile(buf) {
  const tile = new Pbf(buf);
  const out = { extent: 4096, building: [], transportation: [], aeroway: [] };
  while (tile.p < buf.length) {
    const t = tile.varint();
    if (t >> 3 !== 3 || (t & 7) !== 2) { tile.skip(t & 7); continue; }
    const lbuf = tile.bytes(), L = new Pbf(lbuf);
    let name = '', extent = 4096;
    const keys = [], vals = [], feats = [];
    while (L.p < lbuf.length) {
      const lt = L.varint(), f = lt >> 3;
      if (f === 1) name = td.decode(L.bytes());
      else if (f === 2) feats.push(L.bytes());
      else if (f === 3) keys.push(td.decode(L.bytes()));
      else if (f === 4) vals.push(readValue(L.bytes()));
      else if (f === 5) extent = L.varint();
      else L.skip(lt & 7);
    }
    if (!WANT_LAYERS.has(name)) continue;
    out.extent = extent;
    const features = out[name] = [];
    for (const fb of feats) {
      const F = new Pbf(fb);
      let tags = [], type = 0, geom = [];
      while (F.p < fb.length) {
        const ft = F.varint(), f = ft >> 3;
        if (f === 2) tags = packed(F.bytes());
        else if (f === 3) type = F.varint();
        else if (f === 4) geom = packed(F.bytes());
        else F.skip(ft & 7);
      }
      if (type !== 3 && type !== 2) continue;
      const props = {};
      for (let i = 0; i < tags.length; i += 2) props[keys[tags[i]]] = vals[tags[i + 1]];
      if (type === 3) features.push({ props, polygons: rings(geom) });
      else features.push({ props, lines: lines(geom) });
    }
  }
  return out;
}

function lines(g) {
  const all = [];
  let x = 0, y = 0, line = null;
  for (let i = 0; i < g.length;) {
    const c = g[i++], cmd = c & 7, n = c >> 3;
    if (cmd === 1 || cmd === 2) {
      for (let k = 0; k < n; k++) {
        x += zz(g[i++]); y += zz(g[i++]);
        if (cmd === 1) { line = [[x, y]]; all.push(line); } else line.push([x, y]);
      }
    }
  }
  return all;
}

function rings(g) {
  const all = [];
  let x = 0, y = 0, ring = null;
  for (let i = 0; i < g.length;) {
    const c = g[i++], cmd = c & 7, n = c >> 3;
    if (cmd === 1 || cmd === 2) {
      for (let k = 0; k < n; k++) {
        x += zz(g[i++]); y += zz(g[i++]);
        if (cmd === 1) { ring = [[x, y]]; all.push(ring); } else ring.push([x, y]);
      }
    }
  }
  // group: rings with the same winding as the first are exteriors, the others are holes
  const polys = [];
  let sign0 = 0;
  for (const r of all) {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[i][1] + r[j][1]);
    if (!a) continue;
    if (!sign0) sign0 = Math.sign(a);
    if (Math.sign(a) === sign0) polys.push([r]);
    else if (polys.length) polys[polys.length - 1].push(r);
  }
  return polys;
}

async function gunzipIfNeeded(buf) {
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) return buf;
  const ds = new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')));
  return new Uint8Array(await ds.arrayBuffer());
}

// ------------------------------------------------------------ layer
export class Buildings {
  constructor(viewer) {
    this.viewer = viewer;
    this.enabled = true;
    this.tiles = new Map();       // "x/y" -> { prim, state, used }
    this.inflight = 0;
    this.url = null;
    this.collection = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.lightsCol = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.lightsCol.show = false;
    this.lightTiles = new Map();  // "z/x/y" -> { pc, used }
    this.lightInflight = 0;
    this.night = 0;
    this.inRange = false;
    fetch(TILEJSON).then(r => r.json()).then(j => { this.url = j.tiles[0]; }).catch(e => console.warn('buildings', e));
    setInterval(() => this.update(), 500);
  }

  setEnabled(on) {
    this.enabled = on;
    this.collection.show = on;
  }

  /** Ground point the camera looks at (screen centre), or under the camera. */
  focus() {
    const v = this.viewer, c = v.camera;
    const ray = c.getPickRay(new Cesium.Cartesian2(v.canvas.clientWidth / 2, v.canvas.clientHeight / 2));
    const hit = ray && v.scene.globe.pick(ray, v.scene);
    const carto = hit ? Cesium.Cartographic.fromCartesian(hit) : c.positionCartographic;
    return { lon: Cesium.Math.toDegrees(carto.longitude), lat: Cesium.Math.toDegrees(carto.latitude) };
  }

  /** 0 day … 1 night: street / window / airport lights show from dusk on. */
  setNight(n) {
    this.night = n;
    this.lightsCol.show = n > 0.12 && this.inRange;
  }

  update() {
    const lightsWanted = (this.night || 0) > 0.12;
    if ((!this.enabled && !lightsWanted) || !this.url || !this.viewer.scene.globe.show) return;
    const cam = this.viewer.camera.positionCartographic;
    const ground = this.viewer.scene.globe.getHeight(cam) || 0;
    const agl = cam.height - ground;
    this.inRange = agl < SHOW_BELOW_M;
    this.collection.show = this.enabled && this.inRange;
    this.lightsCol.show = lightsWanted && this.inRange;
    if (agl >= SHOW_BELOW_M) return;

    const { lon, lat } = this.focus();
    if (lightsWanted) this.updateLights(lon, lat);
    if (!this.enabled) return;
    const fx = (lon + 180) / 360 * N;
    const r = lat * Math.PI / 180;
    const fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * N;
    const cx = Math.floor(fx), cy = Math.floor(fy);
    const R = agl < 4000 ? 2 : 1;
    const want = [];
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      want.push([(cx + dx + N) % N, cy + dy, dx * dx + dy * dy]);
    }
    want.sort((a, b) => a[2] - b[2]);
    const now = performance.now();
    for (const [x, y] of want) {
      const k = `${x}/${y}`;
      const t = this.tiles.get(k);
      if (t) { t.used = now; continue; }
      if (this.inflight >= MAX_CONCURRENT) continue;
      this.tiles.set(k, { used: now, prim: null });
      this.load(x, y, k);
    }
    // evict least recently used
    const maxTiles = CACHE.tiles || MAX_TILES_FALLBACK;
    if (this.tiles.size > maxTiles) {
      const old = [...this.tiles].sort((a, b) => a[1].used - b[1].used).slice(0, this.tiles.size - maxTiles);
      for (const [k, t] of old) {
        if (t.prim) this.collection.remove(t.prim);
        this.tiles.delete(k);
      }
    }
  }

  /** Night lights over a wide area: z13 tiles (all streets) near, z12 tiles (main roads) further out. */
  updateLights(lon, lat) {
    const now = performance.now();
    for (const ring of LIGHT_RINGS) {
      const n = 2 ** ring.z;
      const fx = (lon + 180) / 360 * n;
      const r = lat * Math.PI / 180;
      const fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
      const cx = Math.floor(fx), cy = Math.floor(fy);
      const want = [];
      for (let dy = -ring.r; dy <= ring.r; dy++) for (let dx = -ring.r; dx <= ring.r; dx++) {
        want.push([(cx + dx + n) % n, cy + dy, dx * dx + dy * dy]);
      }
      want.sort((a, b) => a[2] - b[2]);
      for (const [x, y] of want) {
        const k = `${ring.z}/${x}/${y}`;
        const t = this.lightTiles.get(k);
        if (t) { t.used = now; continue; }
        if (this.lightInflight >= 3) break;
        this.lightTiles.set(k, { used: now, pc: null });
        this.loadLights(ring, x, y, k);
      }
    }
    // evict least recently used tiles while over the tile count or the total light budget
    let total = 0;
    for (const t of this.lightTiles.values()) total += t.pc ? t.pc.length : 0;
    if (this.lightTiles.size > MAX_LIGHT_TILES || total > CACHE.lights) {
      const lru = [...this.lightTiles].sort((a, b) => a[1].used - b[1].used);
      for (const [k, t] of lru) {
        if (this.lightTiles.size <= MAX_LIGHT_TILES && total <= CACHE.lights) break;
        if (now - t.used < 1000) break;                    // never drop what the current view uses
        total -= t.pc ? t.pc.length : 0;
        if (t.pc) this.lightsCol.remove(t.pc);
        this.lightTiles.delete(k);
      }
    }
  }

  async loadLights(ring, x, y, key) {
    this.lightInflight++;
    try {
      const url = this.url.replace('{z}', ring.z).replace('{x}', x).replace('{y}', y);
      const [res, heights] = await Promise.all([fetch(url), loadTerrainTile(ring.z, x, y)]);
      if (!res.ok) { if (res.status >= 500) this.lightTiles.delete(key); return; }
      const d = decodeTile(await gunzipIfNeeded(new Uint8Array(await res.arrayBuffer())));
      const pc = this.buildLights(x, y, ring, d, heights);
      const t = this.lightTiles.get(key);
      if (!t) { pc?.destroy(); return; }
      if (pc) { t.pc = pc; this.lightsCol.add(pc); }
    } catch (e) {
      this.lightTiles.delete(key);
      console.warn('lights tile', key, e);
    } finally {
      this.lightInflight--;
    }
  }

  async load(x, y, key) {
    this.inflight++;
    try {
      const url = this.url.replace('{z}', Z).replace('{x}', x).replace('{y}', y);
      const [res, heights] = await Promise.all([fetch(url), loadTerrainTile(Z, x, y)]);
      if (!res.ok) { if (res.status >= 500) this.tiles.delete(key); return; }   // 404 = no data
      const buf = await gunzipIfNeeded(new Uint8Array(await res.arrayBuffer()));
      const d = decodeTile(buf);
      const prim = this.build(x, y, d.extent, d.building, heights);
      const t = this.tiles.get(key);
      if (!t) { prim?.destroy(); return; }
      if (prim) { t.prim = prim; this.collection.add(prim); }
    } catch (e) {
      this.tiles.delete(key);              // network hiccup: the next update() tries again
      console.warn('buildings tile', x, y, e);
    } finally {
      this.inflight--;
    }
  }

  /** Night lights for one tile, from OSM roads, buildings and airport features. */
  buildLights(x, y, ring, d, heights) {
    const ext = d.extent;
    const N = 2 ** ring.z;
    // outer ring: skip what the inner ring already covers (its tile is loaded or loading)
    const innerZ = ring.z + 1;
    const coveredByInner = (px, py) => ring.outer &&
      this.lightTiles.has(`${innerZ}/${Math.floor((x + px / ext) * 2)}/${Math.floor((y + py / ext) * 2)}`);
    const toLon = px => (x + px / ext) / N * 360 - 180;
    const toLat = py => Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + py / ext) / N))) * 180 / Math.PI;
    const ground = (px, py) => {
      if (!heights) return 0;
      const u = Math.min(255, Math.max(0, Math.floor(px / ext * 256)));
      const v = Math.min(255, Math.max(0, Math.floor(py / ext * 256)));
      return heights[v * 256 + u];
    };
    const inside = (px, py) => px >= 0 && py >= 0 && px < ext && py < ext;
    const latC = toLat(ext / 2);
    const mpp = 40075016.7 * Math.cos(latC * Math.PI / 180) / N / ext;    // metres per tile unit
    const pc = new Cesium.PointPrimitiveCollection();
    let n = 0;
    const add = (px, py, lift, style) => {
      if (!inside(px, py) || n > 22000 || coveredByInner(px, py)) return;
      n++;
      pc.add({
        position: Cartesian3.fromDegrees(toLon(px), toLat(py), ground(px, py) + lift),
        color: style.c, pixelSize: style.s, outlineColor: style.o, outlineWidth: style.w,
        scaleByDistance: LIGHT_SCALE, translucencyByDistance: LIGHT_FADE,
      });
    };
    // points every `spacing` metres along a polyline, perpendicular offset `off` metres (+ = left)
    const along = (line, spacing, off, lift, style, phase = 0) => {
      const step = spacing / mpp, o = off / mpp;
      let carry = (phase % 1) * step;
      for (let i = 1; i < line.length; i++) {
        const [x0, y0] = line[i - 1], [x1, y1] = line[i];
        const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
        if (!len) continue;
        const nx = -dy / len, ny = dx / len;
        for (let t = carry; t < len; t += step) {
          add(x0 + dx * t / len + nx * o, y0 + dy * t / len + ny * o, lift, style);
        }
        carry = (carry - len) % step;
        if (carry < 0) carry += step;
      }
    };

    // street lights
    for (const f of d.transportation) {
      const sp = ROAD_SPACING[f.props.class];
      if (!sp || !f.lines || f.props.brunnel === 'tunnel') continue;
      if (ring.outer && !sp.major) continue;
      const style = sp.white ? L_LED : L_SODIUM;
      for (const ln of f.lines) along(ln, sp.m, sp.both ? 9 : 0, 8, style, (ln[0][0] * 0.37) % 1);
      if (sp.both) for (const ln of f.lines) along(ln, sp.m, -9, 8, style, (ln[0][1] * 0.53) % 1);
    }
    // lit windows: most buildings show one or two lights on their roof line (as seen from above)
    for (const f of (ring.outer ? [] : d.building)) {
      if (f.props.hide_3d) continue;
      const h = Math.max(3, +f.props.render_height || 8);
      for (const poly of f.polygons) {
        const r = poly[0];
        let sx = 0, sy = 0;
        for (const p of r) { sx += p[0]; sy += p[1]; }
        sx /= r.length; sy /= r.length;
        const hash = Math.abs(Math.sin(sx * 12.9898 + sy * 78.233) * 43758.5453) % 1;
        if (hash > 0.45) continue;                          // a bit over half the buildings dark
        add(sx, sy, h + 0.6, hash < 0.08 ? L_WINDOW_COOL : L_WINDOW);
        if (h > 14 && hash < 0.4) add(r[0][0] * 0.3 + sx * 0.7, r[0][1] * 0.3 + sy * 0.7, h * 0.6, L_WINDOW);
      }
    }
    // airports
    for (const f of d.aeroway) {
      const cls = f.props.class;
      if (f.lines) {
        if (cls === 'runway') for (const ln of f.lines) {
          along(ln, 60, 23, 0.8, L_RWY); along(ln, 60, -23, 0.8, L_RWY); along(ln, 30, 0, 0.6, L_RWY_CL);
        } else if (cls === 'taxiway' && !ring.outer) for (const ln of f.lines) along(ln, 30, 0, 0.6, L_TWY);
      } else if (f.polygons && !ring.outer) {
        for (const poly of f.polygons) {
          if (cls === 'apron') along(poly[0], 90, 0, 22, L_FLOOD);
          else if (cls === 'runway') along(poly[0], 60, 0, 0.8, L_RWY);
        }
      }
    }
    if (!n) { pc.destroy(); return null; }
    return pc;
  }

  build(x, y, extent, features, heights) {
    const instances = [];
    const toLon = px => (x + px / extent) / N * 360 - 180;
    const toLat = py => {
      const n = Math.PI * (1 - 2 * (y + py / extent) / N);
      return Math.atan(Math.sinh(n)) * 180 / Math.PI;
    };
    const ground = (px, py) => {
      if (!heights) return 0;
      const u = Math.min(255, Math.max(0, Math.floor(px / extent * 256)));
      const v = Math.min(255, Math.max(0, Math.floor(py / extent * 256)));
      return heights[v * 256 + u];
    };
    for (const f of features) {
      if (f.props.hide_3d) continue;                       // outline of a building drawn by its parts
      const h = Math.max(3, +f.props.render_height || 8);
      const minH = Math.max(0, +f.props.render_min_height || 0);
      if (minH >= h) continue;
      for (const poly of f.polygons) {
        const outer = poly[0];
        // keep each building in exactly one tile: skip ones centred in the neighbour's buffer
        let sx = 0, sy = 0;
        for (const p of outer) { sx += p[0]; sy += p[1]; }
        sx /= outer.length; sy /= outer.length;
        if (sx < 0 || sy < 0 || sx >= extent || sy >= extent) continue;
        const base = ground(sx, sy) - 1.5;
        const pos = r => r.map(p => Cartesian3.fromDegrees(toLon(p[0]), toLat(p[1])));
        const tone = 0.93 + ((sx * 7 + sy * 13) % 5) * 0.012 - Math.min(0.08, h / 900);
        instances.push(new GeometryInstance({
          geometry: new PolygonGeometry({
            polygonHierarchy: new PolygonHierarchy(pos(outer), poly.slice(1).map(hr => new PolygonHierarchy(pos(hr)))),
            height: base + minH,
            extrudedHeight: base + h + 1.5,
            vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT,
          }),
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(new Color(tone * 0.97, tone * 0.985, tone, 1)) },
        }));
      }
    }
    if (!instances.length) return null;
    return new Primitive({
      geometryInstances: instances,
      appearance: new PerInstanceColorAppearance({ translucent: false, closed: true }),
      asynchronous: true,
      allowPicking: false,               // never steal clicks from aircraft
      releaseGeometryInstances: true,
    });
  }
}
