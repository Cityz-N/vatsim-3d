// Night traffic: not car models, just their lights moving along the roads (headlights white when coming
// towards the camera, taillights red when going away). Roads come from the night-light tiles (OSM via
// OpenFreeMap). Busy roads get many more cars per km than small streets.
//
// Animated on the GPU: each light tile gets one static buffer of points (segment start, segment vector,
// lane offset, speed, phase) built once, and a vertex shader moves every car along its segment from the
// clock. No per-car work in JavaScript per frame and no buffer re-uploads, however many cars there are.
// (Each car loops along one road segment; with many cars per road it reads as continuous traffic.)
import { PERF, LIGHT_EDGE, lightEdgeUniforms, EDGE_GLSL, edgeCode } from './buildings.js?v=28cde571cc';

const { Cartesian3, Cartographic } = Cesium;

// per road class: speed (m/s), cars per km (both directions, High mode), driving-lane offset (m)
const ROAD = {
  motorway:  { v: 31, perKm: 26,  off: 5.5 },
  trunk:     { v: 25, perKm: 18,  off: 4.5 },
  primary:   { v: 15, perKm: 10,  off: 3.2 },
  secondary: { v: 13, perKm: 5.5, off: 2.8 },
  tertiary:  { v: 11, perKm: 3,   off: 2.5 },
  minor:     { v: 8,  perKm: 0.6, off: 2.2 },
};
const MAX_PER_TILE = 9000;

/** Countries driving on the left (rough boxes; good enough for which lane the lights use). */
function leftHand(lat, lon) {
  if (lat > 49.8 && lat < 61 && lon > -11 && lon < 2) return true;          // UK, Ireland
  if (lat > 24 && lat < 46 && lon > 128 && lon < 146) return true;          // Japan
  if (lat < -10 && lon > 110) return true;                                    // Australia, NZ
  if (lat > 5 && lat < 37 && lon > 60 && lon < 92.5) return true;           // India, Pakistan, Bangladesh, Sri Lanka
  if (lat < -15 && lon > 14 && lon < 41) return true;                        // southern Africa
  if (lat > -11 && lat < 21 && lon > 95 && lon < 141) return true;          // Thailand, Malaysia, Indonesia, Singapore
  if (lat > 22 && lat < 22.6 && lon > 113.8 && lon < 114.5) return true;    // Hong Kong
  return false;
}

// one shared appearance; the clock comes in through a material uniform (Cesium binds material uniforms
// to the whole program, so the vertex shader can declare and use it too)
let _app = null, _mat = null, _timeName = null, _nightName = null;
function appearance() {
  if (_app) return _app;
  _mat = new Cesium.Material({ fabric: {
    uniforms: { u_carTime: 0, u_carNight: 1, ...lightEdgeUniforms() },
    source: 'czm_material czm_getMaterial(czm_materialInput i) { return czm_getDefaultMaterial(i); }',
  } });
  const names = Object.keys(_mat._uniforms);                       // Cesium adds a suffix to each name
  _timeName = names.find(k => k.startsWith('u_carTime')) || 'u_carTime_0';
  _nightName = names.find(k => k.startsWith('u_carNight')) || 'u_carNight_1';
  const eC = names.find(k => k.startsWith('u_edgeC')), eR = names.find(k => k.startsWith('u_edgeR'));
  _app = new Cesium.Appearance({
    material: _mat,
    translucent: false,
    closed: false,
    renderState: { depthTest: { enabled: true }, depthMask: false, blending: Cesium.BlendingState.ALPHA_BLEND },
    vertexShaderSource: `
      in vec3 position3DHigh;
      in vec3 position3DLow;
      in vec4 segv;      // segment vector (m), segment length
      in vec4 offv;      // lane offset vector (m), direction (+1 / -1)
      in vec3 motion;    // laps per second, phase, main road
      in float batchId;
      uniform float ${_timeName};
      uniform float ${_nightName};      // 0 day ... 1 night
      uniform vec3 ${eC};
      uniform vec2 ${eR};
      out vec4 v_col;
      out float v_core;
      ${EDGE_GLSL(eC, eR)}
      void main() {
        float u = fract(motion.y + ${_timeName} * motion.x);
        if (offv.w < 0.0) u = 1.0 - u;
        vec4 p = czm_computePosition();                  // segment start, relative to the eye
        p.xyz += segv.xyz * u + offv.xyz;
        float dist = length(p.xyz);
        // white when coming towards the camera, red when going away
        bool away = dot(segv.xyz * offv.w, p.xyz) > 0.0;
        float night = ${_nightName};
        // daylight: only ~30 % of the cars, dim white (sunlit cars / daytime running lights)
        if (fract(motion.y * 91.7) > mix(0.3, 1.0, night)) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }
        vec3 c = mix(vec3(0.93, 0.93, 0.9), away ? vec3(1.0, 0.165, 0.10) : vec3(1.0, 0.957, 0.863), night);
        float scale = mix(1.5, 0.45, clamp((dist - 250.0) / 14750.0, 0.0, 1.0)) * mix(0.75, 1.0, night);
        float fade = (1.0 - smoothstep(12000.0, 42000.0, dist)) * edgeFade(p.xyz, motion.z);
        v_col = vec4(c, fade * mix(0.45, 1.0, night));
        v_core = 2.6 / (2.6 + 2.8);                       // core / (core + glow)
        gl_PointSize = (2.6 + 2.8) * scale * czm_pixelRatio;
        gl_Position = czm_modelViewProjectionRelativeToEye * p;
        if (fade <= 0.004) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);   // clipped
      }`,
    fragmentShaderSource: `
      in vec4 v_col;
      in float v_core;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0) discard;
        float a = r < v_core ? 1.0 : 0.35 * (1.0 - (r - v_core) / (1.0 - v_core));
        out_FragColor = vec4(v_col.rgb, v_col.a * a);
      }`,
  });
  return _app;
}

/** One tile's cars as a points primitive, or null. scale: density factor for the performance mode. */
function buildTileCars(lanes, scale) {
  if (!lanes?.length || scale <= 0) return null;
  const c0 = Cartographic.fromCartesian(lanes[0].P[0]);
  const side = leftHand(Cesium.Math.toDegrees(c0.latitude), Cesium.Math.toDegrees(c0.longitude)) ? -1 : 1;
  const pos = [], seg = [], off = [], mot = [];
  let n = 0;
  for (const lane of lanes) {
    const r = ROAD[lane.cls];
    if (!r) continue;
    for (let i = 0; i < lane.seg.length && n < MAX_PER_TILE; i++) {
      const len = lane.seg[i];
      if (len < 5) continue;
      const want = len / 1000 * r.perKm * scale;
      let k = Math.floor(want) + (Math.random() < want % 1 ? 1 : 0);
      const a = lane.P[i], b = lane.P[i + 1], rt = lane.right[i];
      for (; k > 0 && n < MAX_PER_TILE; k--, n++) {
        const dir = Math.random() < 0.5 ? 1 : -1;
        const v = r.v * (0.8 + Math.random() * 0.4);
        const o = r.off * (0.8 + Math.random() * 0.5) * side * dir;
        pos.push(a.x, a.y, a.z);
        seg.push(b.x - a.x, b.y - a.y, b.z - a.z, len);
        off.push(rt.x * o, rt.y * o, rt.z * o, dir);
        mot.push(v / len, Math.random(), edgeCode(lane.cls !== 'minor'));
      }
    }
  }
  if (!n) return null;
  const positions = new Float64Array(pos);
  const F = Cesium.ComponentDatatype.FLOAT;
  const geometry = new Cesium.Geometry({
    attributes: {
      position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
      segv: new Cesium.GeometryAttribute({ componentDatatype: F, componentsPerAttribute: 4, values: new Float32Array(seg) }),
      offv: new Cesium.GeometryAttribute({ componentDatatype: F, componentsPerAttribute: 4, values: new Float32Array(off) }),
      motion: new Cesium.GeometryAttribute({ componentDatatype: F, componentsPerAttribute: 3, values: new Float32Array(mot) }),
    },
    primitiveType: Cesium.PrimitiveType.POINTS,
    boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
  });
  const prim = new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({ geometry }),
    appearance: appearance(),
    asynchronous: false,
    compressVertices: false,
    allowPicking: false,
    releaseGeometryInstances: true,
  });
  prim._cars = n;
  return prim;
}

export class Cars {
  constructor(viewer, buildings) {
    this.viewer = viewer;
    this.buildings = buildings;
    this.col = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.tiles = new Map();      // light-tile object -> primitive (or null: nothing to draw)
    this.night = 0;
    this.scale = -1;
    this._check = 0;
    viewer.scene.preUpdate.addEventListener(() => this.update());
  }

  setNight(n) { this.night = n; }

  /** Total car lights currently built (for diagnostics). */
  get count() { let n = 0; for (const p of this.tiles.values()) if (p) n += p._cars || 0; return n; }

  update() {
    const want = PERF.cars || 0;                   // day and night (the shader thins and dims them by day)
    this.col.show = want > 0;
    if (_mat) {
      _mat.uniforms.u_carTime = (performance.now() / 1000) % 20000;
      _mat.uniforms.u_carNight = Math.min(1, Math.max(0, (this.night - 0.1) / 0.4));
      _mat.uniforms.u_edgeC = LIGHT_EDGE.centre;
      _mat.uniforms.u_edgeR = new Cesium.Cartesian2(LIGHT_EDGE.r1, LIGHT_EDGE.r2);
    }
    if (!want) return;
    const now = performance.now();
    if (now < this._check) return;
    this._check = now + 400;                       // match tiles to the light tiles a few times a second
    const scale = want / 8000;
    if (scale !== this.scale) {                    // performance mode changed: rebuild at the new density
      this.scale = scale;
      this.col.removeAll();
      this.tiles.clear();
    }
    const live = new Set();
    let built = 0;
    for (const t of this.buildings.lightTiles.values()) {
      if (!t.lanes) continue;
      live.add(t);
      if (this.tiles.has(t)) continue;
      if (built++ >= 3) continue;                  // spread the building over frames
      const prim = buildTileCars(t.lanes, scale);
      this.tiles.set(t, prim);
      if (prim) this.col.add(prim);
    }
    for (const [t, prim] of this.tiles) {
      if (live.has(t)) continue;
      if (prim) this.col.remove(prim);
      this.tiles.delete(t);
    }
  }
}
