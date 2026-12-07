// 3D buildings from OpenStreetMap, via OpenFreeMap vector tiles (OpenMapTiles schema, no key).
// Zoom-14 tiles around the camera are fetched, the "building" layer decoded, and each tile becomes
// one batched Cesium Primitive of extruded footprints sitting on our Terrarium terrain.
import { loadTile as loadTerrainTile } from './terrain.js?v=e4710fd469';
import { setVectorTilesUrl } from './prefetch.js?v=e4710fd469';

const Z = 14;
const N = 2 ** Z;
const TILEJSON = 'https://tiles.openfreemap.org/planet';
const MAX_CONCURRENT = 3;
const MAX_TILES_FALLBACK = 160;  // cached building tiles (was 40: tiles reloaded when panning back)
let GROUND_LIFT = 0;            // metres added to light/lane heights (Google 3D mode, see lightsOnly)
let EXTERNAL_RUNWAYS = false;   // true once runwaylights.js has real runway data (then runways are skipped here)
export function groundLift() { return GROUND_LIFT; }
const SHOW_BELOW_M = 30000;      // camera height above ground under which buildings / lights are drawn

// ------------------------------------------------------------ night light styles
const lightStyle = (hex, size, glowAlpha, glowW) => {
  const c = Cesium.Color.fromCssColorString(hex);
  return { c, s: size, o: c.withAlpha(glowAlpha), w: glowW, ga: glowAlpha };
};

// ------------------------------------------------------------ where the lights fade out
// Light tiles cover a square of map tiles around the point the camera looks at. Instead of a hard edge
// where they stop, every light (and car) fades out smoothly before the edge of what is covered: shaders
// read this shared state (a centre and two radii: all lights / main roads), updated as the view moves.
export const LIGHT_EDGE = { centre: new Cesium.Cartesian3(), target: null, r1: 1e7, r2: 1e7 };
export function lightEdgeUniforms() {
  return { u_edgeC: LIGHT_EDGE.centre, u_edgeR: new Cesium.Cartesian2(LIGHT_EDGE.r1, LIGHT_EDGE.r2) };
}
// GLSL: fade factor (0..1) for a vertex at eye-relative position p. `code` packs two things: 0..0.5 for
// ordinary lights, 1..1.5 for main roads (outer radius), the fraction being a per-light random value.
// Towards the edge lights thin out (fewer and fewer, like suburbs) as well as dim, so there is no line.
export const EDGE_GLSL = (cName, rName) => `
  float edgeFade(vec3 p, float code) {
    vec3 wc = p + czm_viewerPositionWC;
    bool major = code >= 0.75;
    float r = major ? ${rName}.y : ${rName}.x;
    float rnd = fract(code) * 2.0;
    float f = 1.0 - smoothstep(r * 0.3, r * 0.97, length(wc - ${cName}));
    return rnd < f ? sqrt(f) : 0.0;
  }`;
/** Pack main-road flag + a random value for EDGE_GLSL. */
export const edgeCode = major => (major ? 1 : 0) + Math.random() * 0.4999;

// Street / window / airport lights: one points primitive per light tile with its own shader (soft
// distance and edge fades, which PointPrimitiveCollection cannot do).
let _lightApp = null, _lightMat = null, _lightNames = null;
function lightAppearance() {
  if (_lightApp) return _lightApp;
  _lightMat = new Cesium.Material({ fabric: {
    uniforms: lightEdgeUniforms(),
    source: 'czm_material czm_getMaterial(czm_materialInput i) { return czm_getDefaultMaterial(i); }',
  } });
  const names = Object.keys(_lightMat._uniforms);
  const C = names.find(k => k.startsWith('u_edgeC')), R = names.find(k => k.startsWith('u_edgeR'));
  _lightNames = { C, R };
  _lightApp = new Cesium.Appearance({
    material: _lightMat, translucent: false, closed: false,
    renderState: { depthTest: { enabled: true }, depthMask: false, blending: Cesium.BlendingState.ALPHA_BLEND },
    vertexShaderSource: `
      in vec3 position3DHigh;
      in vec3 position3DLow;
      in vec4 col;       // rgb, glow alpha
      in vec3 prm;       // core size (px), glow width (px), main road
      in float batchId;
      uniform vec3 ${C};
      uniform vec2 ${R};
      out vec4 v_col;
      out float v_core;
      out float v_glow;
      ${EDGE_GLSL(C, R)}
      void main() {
        vec4 p = czm_computePosition();
        float dist = length(p.xyz);
        // fade before the edge of the covered area, and into the distance haze
        float a = edgeFade(p.xyz, prm.z) * (1.0 - smoothstep(22000.0, 60000.0, dist));
        if (a < 0.004) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); gl_PointSize = 0.0; return; }
        float scale = mix(1.35, 0.45, clamp((dist - 300.0) / 14700.0, 0.0, 1.0));
        float total = prm.x + 2.0 * prm.y;
        v_core = prm.x / total;
        v_col = vec4(col.rgb, a);
        v_glow = col.a;
        gl_PointSize = total * scale * czm_pixelRatio;
        gl_Position = czm_modelViewProjectionRelativeToEye * p;
      }`,
    fragmentShaderSource: `
      in vec4 v_col;
      in float v_core;
      in float v_glow;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0) discard;
        float a = r < v_core ? 1.0 : v_glow * (1.0 - smoothstep(0.75, 1.0, r));
        out_FragColor = vec4(v_col.rgb, v_col.a * a);
      }`,
  });
  return _lightApp;
}
/** Push the current fade centre / radii into the light shader (every frame). */
function updateLightUniforms() {
  if (!_lightMat) return;
  _lightMat.uniforms.u_edgeC = LIGHT_EDGE.centre;
  _lightMat.uniforms.u_edgeR = new Cesium.Cartesian2(LIGHT_EDGE.r1, LIGHT_EDGE.r2);
}
function lightPrimitive(pos, col, prm, n) {
  const positions = new Float64Array(pos);
  const F = Cesium.ComponentDatatype.FLOAT;
  const geometry = new Cesium.Geometry({
    attributes: {
      position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
      col: new Cesium.GeometryAttribute({ componentDatatype: F, componentsPerAttribute: 4, values: new Float32Array(col) }),
      prm: new Cesium.GeometryAttribute({ componentDatatype: F, componentsPerAttribute: 3, values: new Float32Array(prm) }),
    },
    primitiveType: Cesium.PrimitiveType.POINTS,
    boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
  });
  const prim = new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({ geometry }),
    appearance: lightAppearance(), asynchronous: false, compressVertices: false,
    allowPicking: false, releaseGeometryInstances: true,
  });
  prim.length = n;                       // light count (the cache budget reads it)
  return prim;
}
// pinpoints, like real lights seen from altitude (a soft 1 px halo, not blobs)
const L_SODIUM = lightStyle('#ffae55', 1.6, 0.22, 1.2);       // residential street lights
const L_LED = lightStyle('#fff2dc', 1.5, 0.2, 1.0);           // main roads
const L_WINDOW = lightStyle('#ffcf7a', 1.3, 0.15, 0.8);
const L_WINDOW_COOL = lightStyle('#dfe9ff', 1.3, 0.15, 0.8);
const L_RWY = lightStyle('#ffffff', 2.0, 0.25, 1.2);
const L_RWY_CL = lightStyle('#f3f6ff', 1.2, 0.15, 0.6);
const L_TWY = lightStyle('#1f8040', 1.4, 0.1, 0.8);          // taxiway centreline: half brightness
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

// Performance modes (set from app.js). Changes apply to tiles built afterwards; app.js calls reset().
export const PERF_MODES = {
  low:    { buildR: 1, trees: 0,    treeDist: 0,    cars: 0,    lightRings: [{ z: 13, r: 1 }], jobMs: 3 },
  medium: { buildR: 2, trees: 1600, treeDist: 2500, cars: 3000, lightRings: [{ z: 13, r: 2 }, { z: 12, r: 2, outer: true }], jobMs: 4 },
  high:   { buildR: 2, trees: 4000, treeDist: 4500, cars: 8000, lightRings: [{ z: 13, r: 3 }, { z: 12, r: 3, outer: true }], jobMs: 6 },
  // free view (airports only): airport buildings and lights near the view, nothing else
  lite:   { buildR: 2, trees: 0,    treeDist: 0,    cars: 0,    lightRings: [{ z: 13, r: 2 }], jobMs: 4 },
};
export const PERF = { ...PERF_MODES.high };
export function setPerf(mode) { Object.assign(PERF, PERF_MODES[mode] || PERF_MODES.high); }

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

const WANT_LAYERS = new Set(['building', 'transportation', 'aeroway', 'landcover', 'park']);

/** -> { extent, building: [...], transportation: [...], aeroway: [...] };
 *  features are { props, polygons: [[outer, hole...], ...] } or { props, lines: [[pt...], ...] } */
function decodeTile(buf) {
  const tile = new Pbf(buf);
  const out = { extent: 4096, building: [], transportation: [], aeroway: [], landcover: [], park: [] };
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
  /** lightsOnly: Google 3D mode — its tiles already have buildings, trees and airports, so only the
   *  night lights and the road lanes for car lights are built (lifted a little onto Google's surface). */
  /** airportsOnly: the free view: only buildings and lights inside airport grounds (no streets, towns,
   *  trees or car lanes; the map draws the airport surfaces). */
  constructor(viewer, { lightsOnly = false, airportsOnly = false } = {}) {
    this.viewer = viewer;
    this.lightsOnly = lightsOnly;
    this.airportsOnly = airportsOnly;
    if (lightsOnly) GROUND_LIFT = 3;
    this.enabled = !lightsOnly;
    this.tiles = new Map();       // "x/y" -> { prim, state, used }
    this.inflight = 0;
    this.url = null;
    this.collection = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.jobs = [];
    viewer.scene.preRender.addEventListener(() => this.runJobs());
    // glide the light fade centre towards the view's focus (no jumps when update() moves it)
    viewer.scene.preRender.addEventListener(() => {
      const T = LIGHT_EDGE.target;
      if (!T) return;
      if (Cartesian3.magnitude(LIGHT_EDGE.centre) < 1 || Cartesian3.distance(LIGHT_EDGE.centre, T) > 60000)
        Cartesian3.clone(T, LIGHT_EDGE.centre);
      else Cartesian3.lerp(LIGHT_EDGE.centre, T, 0.08, LIGHT_EDGE.centre);
      updateLightUniforms();
    });
    this.airportCol = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.treesCol = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.lightsCol = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.lightsCol.show = false;
    this.lightTiles = new Map();  // "z/x/y" -> { pc, used }
    this.lightInflight = 0;
    this.night = 0;
    this.inRange = false;
    fetch(TILEJSON).then(r => r.json()).then(j => { this.url = j.tiles[0]; setVectorTilesUrl(this.url); }).catch(e => console.warn('buildings', e));
    setInterval(() => this.update(), 500);
  }

  setEnabled(on) {
    this.enabled = on;
    this.collection.show = on;
    this.treesCol.show = on;
  }

  /** Ground point the camera looks at (screen centre), or under the camera. */
  focus() {
    const v = this.viewer, c = v.camera;
    const ray = c.getPickRay(new Cesium.Cartesian2(v.canvas.clientWidth / 2, v.canvas.clientHeight / 2));
    const hit = ray && (v.scene.globe.show ? v.scene.globe.pick(ray, v.scene)
      : c.pickEllipsoid(new Cesium.Cartesian2(v.canvas.clientWidth / 2, v.canvas.clientHeight / 2)));
    const carto = hit ? Cesium.Cartographic.fromCartesian(hit) : c.positionCartographic;
    return { lon: Cesium.Math.toDegrees(carto.longitude), lat: Cesium.Math.toDegrees(carto.latitude), h: hit ? carto.height : 0 };
  }

  /** Run queued tile-building jobs for at most PERF.jobMs per frame (always at least one). */
  runJobs() {
    if (!this.jobs.length) return;
    const t0 = performance.now();
    do {
      try { this.jobs.shift()(); } catch (e) { console.warn('tile job', e); }
    } while (this.jobs.length && performance.now() - t0 < PERF.jobMs);
  }

  /** Switch performance mode: drop everything built so it reloads with the new settings. */
  reset() {
    this.jobs.length = 0;
    this.collection.removeAll(); this.treesCol.removeAll(); this.airportCol.removeAll(); this.lightsCol.removeAll();
    this.tiles.clear(); this.lightTiles.clear();
  }

  /** Runway lights now come from runwaylights.js: rebuild the light tiles without their runway lights. */
  useExternalRunways() {
    if (EXTERNAL_RUNWAYS) return;
    EXTERNAL_RUNWAYS = true;
    this.lightsCol.removeAll();
    this.lightTiles.clear();
  }

  /** 0 day … 1 night: street / window / airport lights show from dusk on. */
  setNight(n) {
    this.night = n;
    this.lightsCol.show = n > 0.12 && this.inRange;
    // airport paint is drawn unlit: dim it by hand when the night level changes noticeably
    const level = Math.round(n * 10) / 10;
    if (level !== this._apLevel) {
      this._apLevel = level;
      for (const t of this.tiles.values()) if (t.airport) this.dimAirport(t);
    }
  }

  /** Apply the night dimming to a tile's airport markings (once its primitives are ready). */
  dimAirport(t) {
    const k = 1 - 0.8 * (this._apLevel || 0);
    let all = true;
    for (const a of t.airport) {
      if (!a.prim.ready) { all = false; continue; }
      if (a.level === k) continue;
      a.level = k;
      for (const { id, base } of a.list) {
        const attr = a.prim.getGeometryInstanceAttributes(id);
        if (attr) attr.color = ColorGeometryInstanceAttribute.toValue(new Color(base.red * k, base.green * k, base.blue * k, 1));
      }
    }
    t.apPending = !all;                    // update() retries until every primitive is ready
  }

  update() {
    const lightsWanted = (this.night || 0) > 0.12;
    const lanesWanted = lightsWanted || (PERF.cars || 0) > 0;      // daytime cars need the road lanes too
    if ((!this.enabled && !lanesWanted) || !this.url || (!this.viewer.scene.globe.show && !this.lightsOnly)) return;
    const cam = this.viewer.camera.positionCartographic;
    const ground = (this.viewer.scene.globe.show && this.viewer.scene.globe.getHeight(cam)) || 0;
    const agl = cam.height - ground;
    this.inRange = agl < SHOW_BELOW_M;
    this.collection.show = this.enabled && this.inRange;
    this.treesCol.show = this.enabled && this.inRange;
    this.airportCol.show = this.inRange;
    // trees only near the camera (they are the heaviest geometry): per tile, by distance to its centre
    const camWC = this.viewer.camera.positionWC;
    for (const t of this.tiles.values()) {
      if (!t.trees) continue;
      if (!t.centreWC) {
        const lon = t.cx / N * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * t.cy / N))) * 180 / Math.PI;
        t.centreWC = Cartesian3.fromDegrees(lon, lat, 0);
      }
      t.trees.show = Cartesian3.distance(camWC, t.centreWC) < PERF.treeDist + 1200;
    }
    for (const t of this.tiles.values()) if (t.apPending) this.dimAirport(t);
    this.lightsCol.show = lightsWanted && this.inRange;
    if (agl >= SHOW_BELOW_M) return;

    const { lon, lat, h } = this.focus();
    if (lanesWanted) {
      this.updateLights(lon, lat);
      // fade radii: what the rings are sure to cover around any point of the centre tile
      const tile = z => 40075016.7 * Math.cos(lat * Math.PI / 180) / 2 ** z;
      const rings = PERF.lightRings;
      const inner = rings.find(r => !r.outer) || rings[0], outer = rings.find(r => r.outer);
      LIGHT_EDGE.r1 = (Math.max(1, inner.r) + 0.3) * tile(inner.z);
      LIGHT_EDGE.r2 = outer ? (Math.max(1, outer.r) + 0.3) * tile(outer.z) : LIGHT_EDGE.r1;
      LIGHT_EDGE.target = Cartesian3.fromDegrees(lon, lat, h, undefined, LIGHT_EDGE.target || new Cartesian3());
    }
    if (!this.enabled) return;
    const fx = (lon + 180) / 360 * N;
    const r = lat * Math.PI / 180;
    const fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * N;
    const cx = Math.floor(fx), cy = Math.floor(fy);
    const R = agl < 4000 ? PERF.buildR : 1;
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
        if (t.trees) this.treesCol.remove(t.trees);
        if (t.airport) for (const a of t.airport) this.airportCol.remove(a.prim);
        this.tiles.delete(k);
      }
    }
  }

  /** Night lights over a wide area: z13 tiles (all streets) near, z12 tiles (main roads) further out. */
  updateLights(lon, lat) {
    const now = performance.now();
    for (const ring of PERF.lightRings) {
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
      this.jobs.push(() => {
        const t = this.lightTiles.get(key);
        if (!t) return;
        const pc = this.buildLights(x, y, ring, d, heights);
        if (pc) { t.pc = pc; this.lightsCol.add(pc); }
      });
      // road lanes for the car lights (outer ring: skip roads an inner tile already provides)
      if (!this.airportsOnly) this.jobs.push(() => {
        const t = this.lightTiles.get(key);
        if (!t) return;
        const inner = ring.outer
          ? (px, py) => this.lightTiles.has(`${ring.z + 1}/${Math.floor((x + px / d.extent) * 2)}/${Math.floor((y + py / d.extent) * 2)}`)
          : null;
        t.lanes = buildLanes(x, y, d, heights, ring.z, inner);
        t.z = ring.z; t.tx = x; t.ty = y;
      });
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
      // build in small jobs spread over frames (see runJobs) instead of all at once: no stutter when
      // several tiles arrive together. Each job checks the tile is still wanted.
      const alive = () => this.tiles.get(key);
      this.jobs.push(() => {
        const t = alive(); if (!t) return;
        const feats = this.airportsOnly ? airportBuildings(d) : d.building;
        const prim = feats.length ? this.build(x, y, d.extent, feats, heights) : null;
        if (prim) { t.prim = prim; this.collection.add(prim); }
        t.cx = x + 0.5; t.cy = y + 0.5;
      });
      if (PERF.trees && !this.airportsOnly) this.jobs.push(() => {
        const t = alive(); if (!t) return;
        const trees = buildTrees(x, y, d, heights);
        if (trees) { t.trees = trees; t.cx = x + 0.5; t.cy = y + 0.5; this.treesCol.add(trees); }
      });
      if (d.aeroway.length && !this.airportsOnly) this.jobs.push(() => {
        const t = alive(); if (!t) return;
        const airport = buildAirport(x, y, d);
        if (airport) { t.airport = airport; for (const a of airport) this.airportCol.add(a.prim); t.apPending = true; }
      });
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
      // bilinear between height samples (pixel centres), like the drawn terrain mesh
      const fu = Math.min(254.999, Math.max(0, px / ext * 256 - 0.5));
      const fv = Math.min(254.999, Math.max(0, py / ext * 256 - 0.5));
      const u = Math.floor(fu), v = Math.floor(fv), a = fu - u, b = fv - v;
      const i = v * 256 + u;
      return (heights[i] * (1 - a) + heights[i + 1] * a) * (1 - b)
           + (heights[i + 256] * (1 - a) + heights[i + 257] * a) * b + GROUND_LIFT;
    };
    const inside = (px, py) => px >= 0 && py >= 0 && px < ext && py < ext;
    const latC = toLat(ext / 2);
    const mpp = 40075016.7 * Math.cos(latC * Math.PI / 180) / N / ext;    // metres per tile unit
    const pos = [], col = [], prm = [], scratch = new Cartesian3();
    let n = 0, major = 0;                  // major: main-road lights (kept out to the outer radius)
    const add = (px, py, lift, style) => {
      if (!inside(px, py) || n > 22000 || coveredByInner(px, py)) return;
      n++;
      const p = Cartesian3.fromDegrees(toLon(px), toLat(py), ground(px, py) + lift, undefined, scratch);
      pos.push(p.x, p.y, p.z);
      col.push(style.c.red, style.c.green, style.c.blue, style.ga);
      prm.push(style.s, style.w, edgeCode(major));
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
    for (const f of (this.airportsOnly ? [] : d.transportation)) {
      const sp = ROAD_SPACING[f.props.class];
      if (!sp || !f.lines || f.props.brunnel === 'tunnel') continue;
      if (ring.outer && !sp.major) continue;
      const style = sp.white ? L_LED : L_SODIUM;
      major = sp.major ? 1 : 0;
      for (const ln of f.lines) along(ln, sp.m, sp.both ? 9 : 0, 8, style, (ln[0][0] * 0.37) % 1);
      if (sp.both) for (const ln of f.lines) along(ln, sp.m, -9, 8, style, (ln[0][1] * 0.53) % 1);
    }
    major = 0;
    // lit windows: most buildings show one or two lights on their roof line (as seen from above)
    for (const f of (ring.outer ? [] : this.airportsOnly ? airportBuildings(d) : d.building)) {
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
        if (cls === 'runway' && EXTERNAL_RUNWAYS) continue;          // drawn by runwaylights.js
        if (cls === 'runway') for (const ln of f.lines) {
          along(ln, 60, 23, 0.8, L_RWY); along(ln, 60, -23, 0.8, L_RWY); along(ln, 30, 0, 0.6, L_RWY_CL);
        } else if (cls === 'taxiway' && !ring.outer) for (const ln of f.lines) along(ln, 30, 0, 0.25, L_TWY);
      } else if (f.polygons && !ring.outer) {
        for (const poly of f.polygons) {
          if (cls === 'apron') along(poly[0], 90, 0, 22, L_FLOOD);
          else if (cls === 'runway' && !EXTERNAL_RUNWAYS) along(poly[0], 60, 0, 0.8, L_RWY);
        }
      }
    }
    if (!n) return null;
    return lightPrimitive(pos, col, prm, n);
  }

  /** One tile of buildings as a single custom mesh: walls carry (metres along the facade, height) so the
   *  shader can paint floors and windows; roofs are triangulated flat tops. */
  build(x, y, extent, features, heights) {
    const toLon = px => (x + px / extent) / N * 360 - 180;
    const toLat = py => Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + py / extent) / N))) * 180 / Math.PI;
    const ground = (px, py) => {
      if (!heights) return 0;
      const u = Math.min(255, Math.max(0, Math.floor(px / extent * 256)));
      const v = Math.min(255, Math.max(0, Math.floor(py / extent * 256)));
      return heights[v * 256 + u];
    };
    const pos = [], nor = [], st = [], col = [], idx = [];
    let nv = 0;
    const scratch = new Cartesian3(), up = new Cartesian3(), e = new Cartesian3(), nrm = new Cartesian3();
    const vert = (p, n, s, t, c) => {
      pos.push(p.x, p.y, p.z); nor.push(n.x, n.y, n.z); st.push(s, t); col.push(c[0], c[1], c[2], c[3]);
      return nv++;
    };
    // regional look for this tile (palettes, how common pitched roofs are)
    const style = regionStyle(toLat(extent / 2), toLon(extent / 2));
    const mpp = 40075016.7 * Math.cos(toLat(extent / 2) * Math.PI / 180) / N / extent;   // metres per tile unit
    const P = (px, py, z) => Cartesian3.fromDegrees(toLon(px), toLat(py), z);
    const faceNormal = (a, b, c) => Cartesian3.normalize(
      Cartesian3.cross(Cartesian3.subtract(b, a, new Cartesian3()), Cartesian3.subtract(c, a, new Cartesian3()), new Cartesian3()), new Cartesian3());
    // a triangle / quad with a flat normal, flipped to face `away` from point `from` (or upwards)
    const face = (pts, colour, s, t, from, upward) => {
      let n = faceNormal(pts[0], pts[1], pts[2]);
      const ref = upward ? Cartesian3.normalize(pts[0], new Cartesian3())
        : Cartesian3.subtract(pts[0], from, new Cartesian3());
      if (Cartesian3.dot(n, ref) < 0) n = Cartesian3.negate(n, n);
      const first = nv;
      pts.forEach((p, k) => vert(p, n, s[k] ?? s[0], t[k] ?? t[0], colour));
      idx.push(first, first + 1, first + 2);
      if (pts.length === 4) idx.push(first, first + 2, first + 3);
    };

    for (const f of features) {
      if (f.props.hide_3d) continue;                       // outline of a building drawn by its parts
      const h = Math.max(3, +f.props.render_height || 8);
      const minH = Math.max(0, +f.props.render_min_height || 0);
      if (minH >= h) continue;
      for (const poly of f.polygons) {
        const outer = poly[0];
        let sx = 0, sy = 0;
        for (const p of outer) { sx += p[0]; sy += p[1]; }
        sx /= outer.length; sy /= outer.length;
        if (sx < 0 || sy < 0 || sx >= extent || sy >= extent) continue;   // each building in one tile only
        const base = ground(sx, sy) - 1.5;
        const seedF = Math.abs(Math.sin(sx * 12.9898 + sy * 78.233) * 43758.5453) % 1;
        const seed = Math.floor(seedF * 255);
        const area = Math.abs(ringArea(outer)) * mpp * mpp;
        // pitched roof: small, single-ring buildings, as often as the region has them
        const pitched = poly.length === 1 && h <= 14 && minH === 0 && area > 25 && area < 900 &&
                        ((seedF * 7.31) % 1) < style.pitched;
        const box = pitched ? orientedBox(outer) : null;
        const shortM = box ? box.short * mpp : 0;
        const ridge = pitched ? Math.min(5, Math.max(1.6, shortM * 0.32)) : 0;
        const eave = pitched ? Math.max(minH + 2.4, h + 1.5 - ridge) : h + 1.5;
        const z0 = base + minH, z1 = base + eave;
        const [wall, roof] = buildingColours(f.props, h, seed, style, pitched);
        const centre = Cartesian3.fromDegrees(toLon(sx), toLat(sy), z0);
        // walls, ring by ring (holes = courtyards face inwards)
        poly.forEach((ring, ri) => {
          let s = 0;
          for (let i = 0; i < ring.length; i++) {
            const a = ring[i], b = ring[(i + 1) % ring.length];
            if (a[0] === b[0] && a[1] === b[1]) continue;
            const A0 = P(a[0], a[1], z0), A1 = P(a[0], a[1], z1), B0 = P(b[0], b[1], z0), B1 = P(b[0], b[1], z1);
            const len = Cartesian3.distance(A0, B0);
            Cartesian3.subtract(B0, A0, e);
            Cartesian3.normalize(A0, up);
            Cartesian3.normalize(Cartesian3.cross(e, up, nrm), nrm);
            // point away from the building (towards the courtyard for holes)
            Cartesian3.subtract(Cartesian3.midpoint(A0, B0, scratch), centre, scratch);
            const out = Cartesian3.dot(nrm, scratch) > 0;
            if (out === (ri > 0)) Cartesian3.negate(nrm, nrm);
            // towers (40 m+) are flagged for the shader by offsetting the facade coordinate by 100000
            const so = s + (h >= 40 ? 100000 : 0);
            const i0 = vert(A0, nrm, so, minH, wall), i1 = vert(B0, nrm, so + len, minH, wall);
            const i2 = vert(B1, nrm, so + len, eave, wall), i3 = vert(A1, nrm, so, eave, wall);
            idx.push(i0, i1, i2, i0, i2, i3);
            s += len;
          }
        });
        const zr = z1 + ridge;
        if (pitched && box.fill > 0.78) {
          // gable roof along the long axis of the footprint's oriented box
          const [c0, c1, c2, c3] = box.corners;                    // c0→c1 and c3→c2 are the long sides
          const m03 = [(c0[0] + c3[0]) / 2, (c0[1] + c3[1]) / 2], m12 = [(c1[0] + c2[0]) / 2, (c1[1] + c2[1]) / 2];
          const E = c => P(c[0], c[1], z1), R0 = P(m03[0], m03[1], zr), R1 = P(m12[0], m12[1], zr);
          face([E(c0), E(c1), R1, R0], roof, [-1], [-1], null, true);
          face([E(c2), E(c3), R0, R1], roof, [-1], [-1], null, true);
          face([E(c1), E(c2), R1], wall, [0], [-2], centre, false);      // gable ends: plain wall
          face([E(c3), E(c0), R0], wall, [0], [-2], centre, false);
        } else if (pitched) {
          // irregular footprint: hipped "pyramid" roof up to a point over the centre
          const apex = P(sx, sy, z1 + Math.min(ridge, 3));
          for (let i = 0; i < outer.length; i++) {
            const a = outer[i], b = outer[(i + 1) % outer.length];
            if (a[0] === b[0] && a[1] === b[1]) continue;
            face([P(a[0], a[1], z1), P(b[0], b[1], z1), apex], roof, [-1], [-1], null, true);
          }
        } else {
          // flat roof, triangulated in tile coordinates (st = -1 marks roof for the shader)
          const flat = [], holes = [];
          poly.forEach((ring, ri) => { if (ri) holes.push(flat.length); for (const p of ring) flat.push(new Cesium.Cartesian2(p[0], p[1])); });
          let tris;
          try { tris = Cesium.PolygonPipeline.triangulate(flat, holes); } catch { tris = null; }
          if (!tris || !tris.length) continue;
          Cartesian3.normalize(centre, up);
          const first = nv;
          for (const p of flat) vert(P(p.x, p.y, z1), up, -1, -1, roof);
          for (const t of tris) idx.push(first + t);
        }
      }
    }
    if (!nv) return null;
    const positions = new Float64Array(pos);
    const geometry = new Cesium.Geometry({
      attributes: {
        position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
        normal: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: new Float32Array(nor) }),
        st: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array(st) }),
        color: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.UNSIGNED_BYTE, componentsPerAttribute: 4, normalize: true, values: new Uint8Array(col) }),
      },
      indices: nv > 65535 ? new Uint32Array(idx) : new Uint16Array(idx),
      primitiveType: Cesium.PrimitiveType.TRIANGLES,
      boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
    });
    return new Primitive({
      geometryInstances: new GeometryInstance({ geometry }),
      appearance: buildingAppearance(),
      asynchronous: false,               // custom geometry is built here, not in a worker
      compressVertices: false,
      allowPicking: false,               // never steal clicks from aircraft
      releaseGeometryInstances: true,
    });
  }
}

// ------------------------------------------------------------ building look
// ------------------------------------------------------------ road lanes (for car lights)
const LANE_CLASSES = { motorway: 1, trunk: 1, primary: 1, secondary: 1, tertiary: 1, minor: 1 };

/** Road polylines of a z14 tile in world coordinates, with per-segment lengths and "right" vectors. */
function buildLanes(x, y, d, heights, z = 14, skip = null) {
  const ext = d.extent;
  const N = 2 ** z;
  const toLon = px => (x + px / ext) / N * 360 - 180;
  const toLat = py => Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + py / ext) / N))) * 180 / Math.PI;
  const ground = (px, py) => {
    if (!heights) return 0;
    const u = Math.min(255, Math.max(0, Math.floor(px / ext * 256)));
    const v = Math.min(255, Math.max(0, Math.floor(py / ext * 256)));
    return heights[v * 256 + u] + GROUND_LIFT;    // lift: Google 3D ground sits a little above Terrarium
  };
  const lanes = [];
  for (const f of d.transportation) {
    const cls = f.props.class;
    if (!LANE_CLASSES[cls] || !f.lines || f.props.brunnel === 'tunnel') continue;
    for (const ln of f.lines) {
      // keep the part inside the tile (tiles overlap by a buffer)
      const pts = ln.filter(p => p[0] >= -64 && p[1] >= -64 && p[0] < ext + 64 && p[1] < ext + 64);
      if (pts.length < 2) continue;
      const mid = pts[pts.length >> 1];
      if (skip && skip(mid[0], mid[1])) continue;              // already covered by a finer tile
      const P = pts.map(p => Cartesian3.fromDegrees(toLon(p[0]), toLat(p[1]), ground(p[0], p[1]) + 1.2));
      const seg = [], right = [];
      let total = 0;
      for (let i = 1; i < P.length; i++) {
        const dir = Cartesian3.subtract(P[i], P[i - 1], new Cartesian3());
        const len = Cartesian3.magnitude(dir);
        if (len < 0.5) { seg.push(0); right.push(new Cartesian3()); continue; }
        Cartesian3.divideByScalar(dir, len, dir);
        const up = Cartesian3.normalize(P[i], new Cartesian3());
        right.push(Cartesian3.normalize(Cartesian3.cross(dir, up, new Cartesian3()), new Cartesian3()));
        seg.push(len);
        total += len;
      }
      if (total < 40) continue;
      lanes.push({ cls, P, seg, right, total });
    }
  }
  return lanes;
}

// ------------------------------------------------------------ airport ground markings
const AP = {
  apron:    Cesium.Color.fromCssColorString('#9c9d9b'),
  taxiway:  Cesium.Color.fromCssColorString('#4a4c4e'),
  runway:   Cesium.Color.fromCssColorString('#36383a'),
  white:    Cesium.Color.fromCssColorString('#f2f2ee'),
  yellow:   Cesium.Color.fromCssColorString('#e8b423'),
};

/**
 * Airport surfaces + markings for one z14 tile, draped on the terrain (GroundPrimitives, drawn in order:
 * aprons, taxiways, runways, taxiway lines, runway markings). Returns { prims, instances } or null.
 */
function buildAirport(x, y, d) {
  const ext = d.extent;
  const toLon = px => (x + px / ext) / N * 360 - 180;
  const toLat = py => Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + py / ext) / N))) * 180 / Math.PI;
  const layers = { apron: [], twySurf: [], rwySurf: [], twyLine: [], rwyMark: [] };
  let id = 0;
  // a straight strip from local metres (a → b) of width w, as a corridor on the ground
  const strip = (frame, a, b, w, color, layer) => {
    const p0 = frame.toLL(a[0], a[1]), p1 = frame.toLL(b[0], b[1]);
    layers[layer].push(new GeometryInstance({
      id: `ap${id++}`,
      geometry: new Cesium.CorridorGeometry({ positions: Cartesian3.fromDegreesArray([p0[0], p0[1], p1[0], p1[1]]), width: w,
        cornerType: Cesium.CornerType.MITERED, vertexFormat: PerInstanceColorAppearance.FLAT_VERTEX_FORMAT }),
      attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) },
    }));
    layers[layer].at(-1).baseColor = color;
  };
  // local metre frame along a line from its first point
  const frameOf = (lon0, lat0) => {
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    return { toM: (lon, lat) => [(lon - lon0) * kx, (lat - lat0) * ky], toLL: (ex, ny) => [lon0 + ex / kx, lat0 + ny / ky] };
  };

  for (const f of d.aeroway) {
    const cls = f.props.class;
    if (f.polygons && cls === 'apron') {
      for (const poly of f.polygons) {
        const ring = poly[0].map(p => Cartesian3.fromDegrees(toLon(p[0]), toLat(p[1])));
        layers.apron.push(new GeometryInstance({
          id: `ap${id++}`,
          geometry: new PolygonGeometry({ polygonHierarchy: new PolygonHierarchy(ring), vertexFormat: PerInstanceColorAppearance.FLAT_VERTEX_FORMAT }),
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(AP.apron) },
        }));
        layers.apron.at(-1).baseColor = AP.apron;
      }
    }
    if (!f.lines) continue;
    for (const ln of f.lines) {
      if (ln.length < 2) continue;
      const ll = ln.map(p => [toLon(p[0]), toLat(p[1])]);
      const fr = frameOf(ll[0][0], ll[0][1]);
      const pts = ll.map(p => fr.toM(p[0], p[1]));
      if (cls === 'taxiway') {
        for (let i = 1; i < pts.length; i++) {
          strip(fr, pts[i - 1], pts[i], 23, AP.taxiway, 'twySurf');
          strip(fr, pts[i - 1], pts[i], 0.9, AP.yellow, 'twyLine');
        }
      } else if (cls === 'runway') {
        // runways: treat as one straight line from first to last point
        const a = pts[0], b = pts[pts.length - 1];
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (L < 300) continue;
        const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, nx = -uy, ny = ux;   // along / across
        const at = (s, o) => [a[0] + ux * s + nx * o, a[1] + uy * s + ny * o];
        const W = 45;
        strip(fr, at(-10, 0), at(L + 10, 0), W + 2, AP.runway, 'rwySurf');
        // side stripes
        strip(fr, at(0, W / 2 - 1), at(L, W / 2 - 1), 0.9, AP.white, 'rwyMark');
        strip(fr, at(0, -W / 2 + 1), at(L, -W / 2 + 1), 0.9, AP.white, 'rwyMark');
        // both ends: threshold piano keys, aiming point, touchdown zone bars
        for (const end of [0, 1]) {
          const S = s => end ? L - s : s;                       // distance from this threshold
          const seg = (s0, s1, o, w) => strip(fr, at(S(s0), o), at(S(s1), o), w, AP.white, 'rwyMark');
          for (let k = 0; k < 6; k++) { const o = 2.7 + k * 3.4; seg(6, 36, o, 1.8); seg(6, 36, -o, 1.8); }
          if (L > 1500) { seg(400, 450, 9.5, 9); seg(400, 450, -9.5, 9); }
          const tdz = [[150, 3], [300, 3], [600, 2], [750, 2], [900, 1], [1050, 1]];
          for (const [s, nbars] of tdz) {
            if (s > L / 2 - 120) break;
            for (let k = 0; k < nbars; k++) { const o = 4 + k * 2.6; seg(s, s + 22.5, o, 1.8); seg(s, s + 22.5, -o, 1.8); }
          }
        }
        // dashed centreline
        for (let s = 60; s + 30 < L - 60; s += 50) strip(fr, at(s, 0), at(s + 30, 0), 0.9, AP.white, 'rwyMark');
      }
    }
  }
  const order = ['apron', 'twySurf', 'rwySurf', 'twyLine', 'rwyMark'];
  const prims = [];
  for (const k of order) {
    if (!layers[k].length) continue;
    const list = layers[k].map(g => ({ id: g.id, base: g.baseColor }));
    prims.push({ list, prim: new Cesium.GroundPrimitive({
      geometryInstances: layers[k],
      appearance: new PerInstanceColorAppearance({ flat: true, translucent: false }),
      classificationType: Cesium.ClassificationType.TERRAIN,
      asynchronous: true, allowPicking: false, releaseGeometryInstances: true,
    }) });
  }
  return prims.length ? prims : null;
}

/** Buildings whose centre lies inside an airport's grounds (OSM aeroway=aerodrome) in this tile. */
function airportBuildings(d) {
  const fields = d.aeroway.filter(f => f.props.class === 'aerodrome' && f.polygons).flatMap(f => f.polygons);
  if (!fields.length) return [];
  return d.building.filter(f => f.polygons.some(poly => {
    const r = poly[0];
    let sx = 0, sy = 0;
    for (const p of r) { sx += p[0]; sy += p[1]; }
    return fields.some(a => insidePoly(sx / r.length, sy / r.length, a));
  }));
}

// ------------------------------------------------------------ trees
const TREES_PER_TILE = CACHE.lights >= 600000 ? 4500 : CACHE.lights >= 300000 ? 2800 : 1200;

/** Point in polygon (rings: outer + holes), even-odd rule. */
function insidePoly(px, py, poly) {
  let inside = false;
  for (const r of poly) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Season colours for broadleaf crowns at a latitude and date; null = bare (winter). */
function seasonLook(lat, date = new Date()) {
  const doy = Math.floor((date - new Date(date.getFullYear(), 0, 0)) / 86400000);
  const tropic = Math.abs(lat) < 23;
  // shift the calendar half a year in the southern hemisphere
  const d = lat < 0 ? (doy + 182) % 365 : doy;
  const cold = Math.abs(lat) > 42;
  if (tropic) return { leaf: [[72, 118, 52], [58, 104, 46], [84, 128, 58]], snow: 0 };
  if (d < 75 || d >= 340) return { leaf: null, snow: cold ? 0.35 : 0 };                         // winter
  if (d < 110) return { leaf: [[156, 190, 104], [138, 178, 92], [176, 196, 120]], snow: 0 };      // early spring
  if (d < 150) return { leaf: [[112, 162, 72], [96, 150, 64], [128, 170, 80]], snow: 0 };         // spring
  if (d < 250) return { leaf: [[74, 116, 48], [62, 104, 44], [86, 124, 54]], snow: 0 };           // summer
  if (d < 300) return { leaf: [[200, 120, 44], [214, 168, 56], [170, 68, 40], [120, 132, 50]], snow: 0 }; // autumn
  return { leaf: [[150, 104, 64], [128, 92, 60], [168, 120, 60]], snow: 0, bareShare: 0.45 };       // late autumn: half bare
}

/** Low-poly trees scattered in OSM woods, forests and parks of one z14 tile, as a single mesh. */
function buildTrees(x, y, d, heights) {
  const ext = d.extent;
  const toLat = py => Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + py / ext) / N))) * 180 / Math.PI;
  const latC = toLat(ext / 2);
  const lonC = (x + 0.5) / N * 360 - 180;
  const mpp = 40075016.7 * Math.cos(latC * Math.PI / 180) / N / ext;
  const ground = (px, py) => {
    if (!heights) return 0;
    const u = Math.min(255, Math.max(0, Math.floor(px / ext * 256)));
    const v = Math.min(255, Math.max(0, Math.floor(py / ext * 256)));
    return heights[v * 256 + u];
  };
  // areas with trees: woods/forests dense, parks sparse
  const areas = [];
  for (const f of d.landcover) if (f.polygons && f.props.class === 'wood') for (const p of f.polygons) areas.push({ p, spacing: 13, keep: 1 });
  for (const f of d.park) if (f.polygons) for (const p of f.polygons) areas.push({ p, spacing: 22, keep: 0.45 });
  if (!areas.length) return null;

  // Everything is built in ONE local east-north-up frame at the tile centre (flat over 2.4 km: the earth
  // curves ~0.1 m there) and placed with the primitive's modelMatrix: plain arithmetic per vertex instead
  // of a frame + matrix multiply per tree (this was a ~300 ms stall per tile).
  const g0 = ground(ext / 2, ext / 2);
  const modelMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(lonC, latC, g0));
  const season = seasonLook(latC);
  const conifShare = Math.abs(latC) > 56 ? 0.8 : Math.abs(latC) > 42 ? 0.4 : Math.abs(latC) > 23 ? 0.25 : 0.03;
  const pos = [], nor = [], col = [], idx = [];
  let nv = 0, count = 0;
  const SIDES = 6;
  const cosT = [], sinT = [];
  for (let k = 0; k <= SIDES; k++) { cosT.push(Math.cos(k / SIDES * Math.PI * 2)); sinT.push(Math.sin(k / SIDES * Math.PI * 2)); }
  // vertex with a normal pointing from (cx, cy, cz) to it
  const vs = (vx, vy, vz, cx, cy, cz, c) => {
    let nx = vx - cx, ny = vy - cy, nz = vz - cz;
    const l = Math.hypot(nx, ny, nz) || 1;
    pos.push(vx, vy, vz); nor.push(nx / l, ny / l, nz / l); col.push(c[0], c[1], c[2], 128);
    return nv++;
  };
  const tree = (ex, ny, gz, rnd, conifer) => {
    const h = conifer ? 11 + rnd * 11 : 8 + rnd * 9;
    const crownR = conifer ? h * 0.24 : h * 0.36;
    const trunkTop = conifer ? h * 0.14 : h * 0.28;
    const z0 = gz - 0.5;
    const rot = rnd * Math.PI, cr = Math.cos(rot), sr = Math.sin(rot);
    const vary = 0.86 + ((rnd * 13.7) % 1) * 0.28;
    // trunk (3 sides, normals outwards)
    const tr = 0.25 + h * 0.012, trunkC = [92, 72, 52];
    for (let k = 0; k < 3; k++) {
      const a0 = k / 3 * Math.PI * 2, a1 = (k + 1) / 3 * Math.PI * 2;
      const x0 = ex + Math.cos(a0) * tr, y0 = ny + Math.sin(a0) * tr, x1 = ex + Math.cos(a1) * tr, y1 = ny + Math.sin(a1) * tr;
      const zt = z0 + trunkTop + 0.5;
      const i = vs(x0, y0, z0, ex, ny, x0 === x0 ? z0 : 0, trunkC), j = vs(x1, y1, z0, ex, ny, z0, trunkC);
      const m = vs(x1, y1, zt, ex, ny, zt, trunkC), n = vs(x0, y0, zt, ex, ny, zt, trunkC);
      idx.push(i, j, m, i, m, n);
    }
    let crown;
    if (conifer) {
      const g = [34 + rnd * 14, 64 + rnd * 18, 40 + rnd * 10];
      crown = (season.snow ? g.map(v => v + (235 - v) * season.snow) : g).map(v => Math.min(255, v * vary));
    } else if (season.leaf && !(season.bareShare && ((rnd * 5.3) % 1) < season.bareShare)) {
      crown = season.leaf[Math.floor(rnd * 97) % season.leaf.length].map(v => Math.min(255, v * vary));
    } else crown = null;
    const ring = (z, r) => {                                   // returns first vertex index of a ring
      const first = nv;
      for (let k = 0; k < SIDES; k++) {
        const c = cosT[k] * cr - sinT[k] * sr, s = sinT[k] * cr + cosT[k] * sr;
        pos.push(ex + c * r, ny + s * r, z); nv++;
      }
      return first;
    };
    // after creating ring vertices, give them normals/colours (from a centre)
    const finishRing = (first, cz, colour) => {
      for (let k = 0; k < SIDES; k++) {
        const p = (first + k) * 3;
        let nx = pos[p] - ex, nyy = pos[p + 1] - ny, nz = pos[p + 2] - cz;
        const l = Math.hypot(nx, nyy, nz) || 1;
        nor.push(nx / l, nyy / l, nz / l); col.push(colour[0], colour[1], colour[2], 128);
      }
    };
    const apex = (z, cz, colour) => vs(ex, ny, z, ex, ny, cz, colour);
    const fan = (first, ap) => { for (let k = 0; k < SIDES; k++) idx.push(first + k, first + (k + 1) % SIDES, ap); };
    const band = (lo, hi) => { for (let k = 0; k < SIDES; k++) { const k1 = (k + 1) % SIDES; idx.push(lo + k, lo + k1, hi + k1, lo + k, hi + k1, hi + k); } };
    if (conifer) {
      const c1 = z0 + trunkTop - h * 0.3, c2 = z0 + h * 0.35;
      const r1 = ring(z0 + trunkTop, crownR); finishRing(r1, c1, crown);
      fan(r1, apex(z0 + h * 0.78, c1, crown));
      const top = crown.map(v => Math.min(255, v * 1.08));
      const r2 = ring(z0 + h * 0.48, crownR * 0.68); finishRing(r2, c2, top);
      fan(r2, apex(z0 + h, c2, top));
    } else if (crown) {
      const cz = z0 + h * 0.55, span = h - trunkTop;
      const shade = crown.map(v => v * 0.8), midC = crown.map(v => v * 0.92), topC = crown.map(v => Math.min(255, v * 1.06));
      const b = apex(z0 + trunkTop, cz, shade);
      const r1 = ring(z0 + trunkTop + span * 0.15, crownR * 0.72); finishRing(r1, cz, shade);
      const r2 = ring(z0 + trunkTop + span * 0.48, crownR); finishRing(r2, cz, midC);
      const r3 = ring(z0 + trunkTop + span * 0.82, crownR * 0.62); finishRing(r3, cz, crown);
      const t = apex(z0 + h, cz, topC);
      fan(r1, b); band(r1, r2); band(r2, r3); fan(r3, t);
    } else {
      // winter broadleaf: thin bare crown
      const twig = [118, 104, 90], cz = z0 + h * 0.6;
      const r = ring(z0 + h * 0.55, crownR * 0.7); finishRing(r, cz, twig);
      fan(r, apex(z0 + h * 0.95, cz, twig));
    }
    count++;
  };

  for (const { p, spacing, keep } of areas) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of p[0]) { minX = Math.min(minX, px); minY = Math.min(minY, py); maxX = Math.max(maxX, px); maxY = Math.max(maxY, py); }
    minX = Math.max(0, minX); minY = Math.max(0, minY); maxX = Math.min(ext, maxX); maxY = Math.min(ext, maxY);
    const step = spacing / mpp;
    // scanline fill: per grid row, find where the row crosses the outline (all rings) once, then plant
    // along the inside spans. (Testing every candidate point against big forest outlines with thousands
    // of vertices was the slow part: up to ~0.3 s per tile.)
    for (let gy = minY + step / 2; gy < maxY && count < PERF.trees; gy += step) {
      const xs = [];
      for (const r of p) {
        for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
          const yi = r[i][1], yj = r[j][1];
          if ((yi > gy) !== (yj > gy)) xs.push(r[i][0] + (gy - yi) / (yj - yi) * (r[j][0] - r[i][0]));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      for (let s = 0; s + 1 < xs.length; s += 2) {
       const xa = Math.max(minX, xs[s]), xb = Math.min(maxX, xs[s + 1]);
       for (let gx = Math.ceil(xa / step) * step; gx < xb; gx += step) {
        if (count >= PERF.trees) break;
        const r1 = Math.abs(Math.sin(gx * 12.9898 + gy * 78.233) * 43758.5453) % 1;
        const r2 = Math.abs(Math.sin(gx * 39.3468 + gy * 11.135) * 24634.6345) % 1;
        if (r1 > keep) continue;
        const px = gx + (r1 - 0.5) * step * 0.6, py = gy + (r2 - 0.5) * step * 0.6;
        if (px < 0 || py < 0 || px >= ext || py >= ext) continue;
        const gz = ground(px, py);
        const conifer = ((r1 * 7.77 + r2) % 1) < conifShare + (gz > 1400 ? 0.4 : 0);
        // tile units → local metres (east, north) from the tile centre; height relative to the centre ground
        tree((px - ext / 2) * mpp, -(py - ext / 2) * mpp, gz - g0, r2, conifer);
       }
      }
    }
  }
  if (!nv) return null;
  const positions = new Float64Array(pos);
  const geometry = new Cesium.Geometry({
    attributes: {
      position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
      normal: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: new Float32Array(nor) }),
      st: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array(nv * 2).fill(-1) }),
      color: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.UNSIGNED_BYTE, componentsPerAttribute: 4, normalize: true, values: new Uint8Array(col) }),
    },
    indices: nv > 65535 ? new Uint32Array(idx) : new Uint16Array(idx),
    primitiveType: Cesium.PrimitiveType.TRIANGLES,
    boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
  });
  return new Primitive({
    geometryInstances: new GeometryInstance({ geometry, modelMatrix }),
    appearance: buildingAppearance(),
    asynchronous: false, compressVertices: false, allowPicking: false, releaseGeometryInstances: true,
  });
}

/** Signed area of a ring (tile units²). */
function ringArea(r) {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[i][1] + r[j][1]);
  return a / 2;
}

/** Minimum-area oriented box of a ring (tests each edge direction). corners: c0→c1 = long side. */
function orientedBox(ring) {
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const ux = dx / len, uy = dy / len;                         // edge axis and its normal
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of ring) {
      const u = p[0] * ux + p[1] * uy, v = -p[0] * uy + p[1] * ux;
      minU = Math.min(minU, u); maxU = Math.max(maxU, u); minV = Math.min(minV, v); maxV = Math.max(maxV, v);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) best = { area, ux, uy, minU, maxU, minV, maxV };
  }
  if (!best) return { corners: [ring[0], ring[0], ring[0], ring[0]], short: 0, fill: 0 };
  const { ux, uy, minU, maxU, minV, maxV } = best;
  const at = (u, v) => [u * ux - v * uy, u * uy + v * ux];
  let corners = [at(minU, minV), at(maxU, minV), at(maxU, maxV), at(minU, maxV)];
  const lu = maxU - minU, lv = maxV - minV;
  if (lv > lu) corners = [corners[1], corners[2], corners[3], corners[0]];   // make c0→c1 the long side
  return { corners, short: Math.min(lu, lv), fill: Math.abs(ringArea(ring)) / Math.max(1e-9, best.area) };
}

// ------------------------------------------------------------ regional building styles
// wall palettes by building size, roof palettes (pitched / flat), and how common pitched roofs are.
const RGB = s => s.split(' ').map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
const STYLES = {
  // Scandinavia / Baltics: painted wood (white, ochre, falu red), dark roofs
  nordic: { pitched: 0.92, house: RGB('#efe9dc #e6c98e #9c3b2c #d8d2c4 #c9b48a'), mid: RGB('#e3ddd0 #d6cfc0 #cfc6b2'),
            tall: RGB('#d6dbe0 #c8d0d8'), roofP: RGB('#3b3d40 #4a4c4f #5a3a32'), roofF: RGB('#6f7378 #5f6368') },
  // NW / central Europe: brick, render, slate and red-brown tiles
  europeN: { pitched: 0.9, house: RGB('#e9e1d2 #c99a7a #b77e62 #ded4c2 #d6c3a6'), mid: RGB('#e6ded0 #d8cfbf #cdb79c #e2dccf'),
             tall: RGB('#d5dbe2 #c9d1da #e0e0dc'), roofP: RGB('#8e4a3a #6e3b30 #4a4d52 #5b5e63'), roofF: RGB('#7b7f85 #6a6e74') },
  // Mediterranean: cream/ochre render, terracotta
  europeS: { pitched: 0.75, house: RGB('#f1e6cf #ead2a6 #e6c08f #f4efe4 #e2b98a'), mid: RGB('#efe4cc #e8d6b4 #f2ece0'),
             tall: RGB('#dfe3e6 #d3dade'), roofP: RGB('#b8613f #a9553a #c06d48'), roofF: RGB('#9a948a #8c877f') },
  // Russia / eastern Europe: panel blocks, green/red metal roofs on houses
  east: { pitched: 0.6, house: RGB('#e2ddd0 #cfc5b0 #b7a58a #d9d4c8'), mid: RGB('#d8d6d0 #cac8c2 #e0ded8'),
          tall: RGB('#d6d8da #c4c8cc'), roofP: RGB('#4f6b4a #7a3a32 #5a5f66'), roofF: RGB('#6c7076 #5d6166') },
  // North America: siding (white, beige, grey, blue-grey), dark shingles; concrete/glass downtown
  namerica: { pitched: 0.9, house: RGB('#f0ede6 #e3dccd #c9ccd0 #b8c4cf #d9cbb3'), mid: RGB('#d9d4ca #c9c3b7 #b9a68f'),
              tall: RGB('#c7d2dc #b8c6d4 #d9dde0'), roofP: RGB('#4b4b4d #5e5a55 #6b5f53 #3f4246'), roofF: RGB('#8a8d90 #7a7d80') },
  // Latin America: bright render, terracotta and corrugated metal
  latam: { pitched: 0.45, house: RGB('#f2e2b6 #e9b8a0 #b9d6c8 #f4f0e6 #e7c9d6'), mid: RGB('#ece4d2 #e1d6bf'),
           tall: RGB('#d8dde2 #cfd6dc'), roofP: RGB('#b5603e #9b8f86 #a85a3c'), roofF: RGB('#8f8c86 #a09a90') },
  // Middle East / North Africa: sand, stone and white, flat roofs
  mena: { pitched: 0.04, house: RGB('#e8d9b8 #efe6d2 #dccaa2 #f4f0e6'), mid: RGB('#e6d8bc #eee6d4 #d9c8a6'),
          tall: RGB('#d9dde0 #c9d3da #e8e2d4'), roofP: RGB('#b07a55'), roofF: RGB('#d9ccb0 #cfc2a6 #e2d8c2') },
  // Sub-Saharan Africa: earth tones, metal roofs
  africa: { pitched: 0.5, house: RGB('#dcc6a2 #cfb08a #e8dcc4 #c99c74'), mid: RGB('#e2d6c0 #d6c8ae'),
            tall: RGB('#d6dade #c8ced4'), roofP: RGB('#8d8f92 #8a5a3e #707478'), roofF: RGB('#9b968c #8a857c') },
  // South Asia: pastel concrete, flat roofs
  sasia: { pitched: 0.12, house: RGB('#efe2c8 #e6d0d6 #d6e2d0 #f2ece2 #e8d2b2'), mid: RGB('#e4dccd #d9cfbd'),
           tall: RGB('#d8dcdf #cdd4d9'), roofP: RGB('#a35a3c'), roofF: RGB('#a8a296 #9b958a') },
  // East Asia: grey/white, blue-grey and dark roofs, many towers
  easia: { pitched: 0.4, house: RGB('#e6e4de #d8d6d0 #cfcac0 #eeeae2'), mid: RGB('#dcdcd8 #e4e2dc #cfd1d0'),
           tall: RGB('#cdd6de #bfcad4 #dfe3e6'), roofP: RGB('#4f5d6e #3f4650 #5a6b5a'), roofF: RGB('#8a8e93 #7b8085') },
  // Southeast Asia: white/pastel, red/orange metal roofs
  seasia: { pitched: 0.6, house: RGB('#f2efe6 #efe0c6 #d8e6dc #f0dcd0'), mid: RGB('#ebe6da #e0dacd'),
            tall: RGB('#d6dde2 #c9d3da'), roofP: RGB('#b4523c #c4683e #8a8e92'), roofF: RGB('#9c978d #8e8a82') },
  // Australia / NZ: brick and render, Colorbond / terracotta roofs
  oceania: { pitched: 0.88, house: RGB('#e9dfcc #c98f6c #ddd3c0 #f0ece2 #b9a48a'), mid: RGB('#e2dacb #d6cdbb'),
             tall: RGB('#cfd8df #c2ccd5'), roofP: RGB('#53575c #6b6f73 #a85c3e #3e4247'), roofF: RGB('#8b8e91 #7c7f82') },
};

/** Rough region from position (good enough for a look-and-feel palette). */
function regionStyle(lat, lon) {
  let k;
  if (lon >= -170 && lon < -50) k = lat > 15 ? 'namerica' : 'latam';
  else if (lon >= -50 && lon < -25) k = 'latam';
  else if (lon >= -25 && lon < 45 && lat >= 36) {
    k = lat >= 56 ? 'nordic' : (lat < 46 && lon < 30 ? 'europeS' : (lon >= 22 ? 'east' : 'europeN'));
  } else if (lon >= 45 && lat >= 46) k = lat >= 56 && lon < 60 ? 'east' : 'east';
  else if (lat >= 12 && lat < 38 && lon >= -20 && lon < 63) k = 'mena';
  else if (lat < 12 && lon >= -20 && lon < 55) k = 'africa';
  else if (lon >= 63 && lon < 92 && lat < 38) k = 'sasia';
  else if (lon >= 92 && lat >= 22) k = 'easia';
  else if (lon >= 92 && lat < 22 && lat > -11) k = 'seasia';
  else if (lon >= 110 && lat <= -11) k = 'oceania';
  else if (lon >= 165 || lon < -170) k = 'oceania';
  else k = 'europeN';
  return STYLES[k];
}

/** Wall + roof colours (RGBA bytes; alpha carries a per-building random seed for the shader). */
function buildingColours(props, h, seed, style, pitched) {
  const r = seed / 255;
  const pick = (list, salt = 0) => list[Math.floor(((r * 9.73 + salt) % 1) * list.length) % list.length];
  let wall = h >= 30 ? pick(style.tall) : h >= 13 ? pick(style.mid) : pick(style.house);
  // OSM building:colour when tagged, mixed in gently to keep the overall look calm
  const c = typeof props.colour === 'string' && /^#[0-9a-f]{6}$/i.test(props.colour) ? props.colour : null;
  if (c) {
    const v = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
    wall = wall.map((w, i) => Math.round(w * 0.7 + v[i] * 0.3));
  }
  const roof = pitched ? pick(style.roofP, 0.37) : pick(style.roofF, 0.61);
  return [[...wall, seed], [...roof, seed]];
}

let _appearance = null;
function buildingAppearance() {
  if (_appearance) return _appearance;
  _appearance = new Cesium.Appearance({
    translucent: false,
    closed: false,
    renderState: { depthTest: { enabled: true }, depthMask: true, cull: { enabled: false } },
    vertexShaderSource: `
      in vec3 position3DHigh;
      in vec3 position3DLow;
      in vec3 normal;
      in vec2 st;
      in vec4 color;
      in float batchId;
      out vec3 v_positionEC;
      out vec3 v_normalEC;
      out vec2 v_st;
      out vec4 v_color;
      void main() {
        vec4 p = czm_computePosition();
        v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
        v_normalEC = czm_normal * normal;
        v_st = st;
        v_color = color;
        gl_Position = czm_modelViewProjectionRelativeToEye * p;
      }`,
    fragmentShaderSource: `
      in vec3 v_positionEC;
      in vec3 v_normalEC;
      in vec2 v_st;
      in vec4 v_color;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void main() {
        vec3 n = normalize(v_normalEC);
        vec3 base = v_color.rgb;
        float seed = v_color.a;
        // night level from the scene light strength (the app dims the light towards night)
        float lightI = max(czm_lightColorHdr.r, max(czm_lightColorHdr.g, czm_lightColorHdr.b));
        float night = 1.0 - smoothstep(0.35, 1.1, lightI);
        vec3 emissive = vec3(0.0);
        float dist = length(v_positionEC);
        bool tall = v_st.x >= 50000.0;                                 // towers are flagged with +100000
        float sx = tall ? v_st.x - 100000.0 : v_st.x;
        if (v_st.y >= 0.0 && tall) {
          // curtain wall: big glass panels between thin mullions, a slab band per floor
          float bay = 1.5 + seed * 0.5;
          vec2 cell = vec2(sx / bay, v_st.y / 3.8);
          vec2 f = fract(cell);
          float frame = 1.0 - step(0.07, f.x) * step(f.x, 0.96);
          float slab = 1.0 - step(0.13, f.y);
          float near = 1.0 - smoothstep(300.0, 1500.0, dist);
          // glass: dark blue-grey, lighter higher up (sky reflection), slight per-building tint
          vec3 glass = mix(vec3(0.15, 0.20, 0.26), vec3(0.32, 0.42, 0.52), clamp(v_st.y / 350.0, 0.0, 1.0) * 0.6 + seed * 0.25);
          base = mix(glass, base * 0.85, max(frame, slab) * mix(0.35, 0.9, near));
          // night: whole floor sections lit together, soft; one warm or cool tone per building; a faint
          // overall glow keeps the tower's silhouette readable
          float section = floor(cell.x / (3.0 + floor(seed * 5.0)));
          float r = hash(vec2(floor(cell.y), section) + seed * 91.0);
          float on = step(0.52, r) * (1.0 - frame) * (1.0 - slab * near);
          vec3 tone = mix(vec3(1.0, 0.85, 0.6), vec3(0.86, 0.93, 1.0), step(0.55, fract(seed * 7.13)));
          emissive = night * tone * (on * mix(0.26, 0.5, near) + 0.07);
          base = mix(base, base * 0.7, night * 0.5);                    // glass reads darker than walls at night
        } else if (v_st.y >= 0.0) {
          // ordinary wall: floors every 3.1 m, window bays every 2.6-3.6 m (per building)
          float bay = 2.6 + seed * 1.0;
          vec2 cell = vec2(sx / bay, (v_st.y - 0.4) / 3.1);
          vec2 f = fract(cell);
          float win = step(0.2, f.x) * step(f.x, 0.8) * step(0.28, f.y) * step(f.y, 0.8) * step(1.0, cell.y);
          float near = 1.0 - smoothstep(220.0, 900.0, dist);            // fade the pattern out with distance
          float r = hash(floor(cell) + seed * 37.0);
          vec3 glass = mix(vec3(0.20, 0.26, 0.33), vec3(0.36, 0.45, 0.56), r * 0.6 + seed * 0.4);
          base = mix(base, glass, win * near * 0.8);
          base = mix(base, base * 0.93, (1.0 - near) * 0.5);          // far: slight average darkening
          base *= 1.0 - 0.05 * step(0.95, f.y) * near;               // floor lines
          // about 3 in 10 windows lit at night (warm, a few cool); dimmer far away
          float lit = win * step(0.7, r) * night;
          emissive = lit * mix(vec3(1.0, 0.78, 0.46), vec3(0.85, 0.92, 1.0), step(0.93, r)) * mix(0.18, 0.7, near);
        } else if (v_st.y < -1.5) {
          // gable end: plain wall, no windows
        } else {
          base *= 0.95;                                                // roof
        }
        base *= mix(1.0, 0.38, night);                                // walls and roofs go dark at night
        czm_materialInput mi;
        mi.normalEC = n;
        mi.positionToEyeEC = -v_positionEC;
        czm_material m = czm_getDefaultMaterial(mi);
        m.diffuse = czm_gammaCorrect(vec4(base, 1.0)).rgb;
        m.emission = emissive;
        m.alpha = 1.0;
        out_FragColor = czm_phong(normalize(-v_positionEC), m, czm_lightDirectionEC);
      }`,
  });
  return _appearance;
}
