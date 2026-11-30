// 3D buildings from OpenStreetMap, via OpenFreeMap vector tiles (OpenMapTiles schema, no key).
// Zoom-14 tiles around the camera are fetched, the "building" layer decoded, and each tile becomes
// one batched Cesium Primitive of extruded footprints sitting on our Terrarium terrain.
import { loadTile as loadTerrainTile } from './terrain.js';

const Z = 14;
const N = 2 ** Z;
const TILEJSON = 'https://tiles.openfreemap.org/planet';
const MAX_CONCURRENT = 3;
const MAX_TILES = 40;            // cached tile primitives
const SHOW_BELOW_M = 14000;      // camera height above ground under which buildings are drawn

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

/** -> { extent, features: [{ props, polygons: [[outer, hole, ...], ...] }] } for the building layer. */
function decodeBuildings(buf) {
  const tile = new Pbf(buf);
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
    if (name !== 'building') continue;
    const features = [];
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
      if (type !== 3) continue;
      const props = {};
      for (let i = 0; i < tags.length; i += 2) props[keys[tags[i]]] = vals[tags[i + 1]];
      features.push({ props, polygons: rings(geom) });
    }
    return { extent, features };
  }
  return { extent: 4096, features: [] };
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

  update() {
    if (!this.enabled || !this.url || !this.viewer.scene.globe.show) return;
    const cam = this.viewer.camera.positionCartographic;
    const ground = this.viewer.scene.globe.getHeight(cam) || 0;
    const agl = cam.height - ground;
    this.collection.show = agl < SHOW_BELOW_M;
    if (agl >= SHOW_BELOW_M) return;

    const { lon, lat } = this.focus();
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
    if (this.tiles.size > MAX_TILES) {
      const old = [...this.tiles].sort((a, b) => a[1].used - b[1].used).slice(0, this.tiles.size - MAX_TILES);
      for (const [k, t] of old) {
        if (t.prim) this.collection.remove(t.prim);
        this.tiles.delete(k);
      }
    }
  }

  async load(x, y, key) {
    this.inflight++;
    try {
      const url = this.url.replace('{z}', Z).replace('{x}', x).replace('{y}', y);
      const [res, heights] = await Promise.all([fetch(url), loadTerrainTile(Z, x, y)]);
      if (!res.ok) { if (res.status >= 500) this.tiles.delete(key); return; }   // 404 = no data
      const buf = await gunzipIfNeeded(new Uint8Array(await res.arrayBuffer()));
      const { extent, features } = decodeBuildings(buf);
      const prim = this.build(x, y, extent, features, heights);
      const t = this.tiles.get(key);
      if (!t || !prim) { prim?.destroy(); return; }
      t.prim = prim;
      this.collection.add(prim);
    } catch (e) {
      this.tiles.delete(key);              // network hiccup: the next update() tries again
      console.warn('buildings tile', x, y, e);
    } finally {
      this.inflight--;
    }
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
