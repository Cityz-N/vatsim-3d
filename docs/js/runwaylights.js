// Runway lighting from real runway ends (OurAirports runways.csv, public domain, fetched live by the
// visitor's browser the first night it is needed; the lit runways are kept compact in localStorage).
//
// Laid out like the real thing (ICAO / FAA, simplified):
//  - threshold: green row + wing bars; the same row seen from the other end is red (runway end lights)
//  - edge lights: white, yellow over the last 600 m
//  - centreline (wide runways): white, then red/white alternating from 900 m to go, red over the last 300 m
//  - touchdown zone barrettes (long wide runways)
//  - approach lights: 900 m ALSF-2 style (barrettes, red side rows, 150 m and 300 m bars, sequenced
//    flashers "the rabbit") on long runways, a shorter 420 m system on medium ones
//  - PAPI on the left at 300 m: red / white by the angle the camera sees it from
// Most of these are directional, so every light has a colour per direction (or none), and each runway
// shows the set facing the end the camera is nearer to.
import { groundHeight } from './terrain.js?v=38940d8bc5';
import { geoidHeight } from './geoid.js?v=38940d8bc5';

const CSV_URLS = [
  'https://davidmegginson.github.io/ourairports-data/runways.csv',
  'https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/runways.csv',
];
const STORE_KEY = 'vatsim3d.runways.v1';
const STORE_DAYS = 30;
const RANGE_M = 30000;            // runways within this of the view are lit
const DROP_M = 40000;
const MAX_RUNWAYS = 60;
const SHOW_BELOW_M = 30000;

const { Cartesian3, Color, NearFarScalar } = Cesium;
const SCALE = new NearFarScalar(300, 1.35, 15000, 0.45);
const FADE = new NearFarScalar(30000, 1, 70000, 0);
const st = (hex, s, glow = 0.25, w = 1.2) => { const c = Color.fromCssColorString(hex); return { c, s, o: c.withAlpha(glow), w }; };
const WHITE = st('#fff6e6', 2.0);
const YELLOW = st('#ffd23a', 2.0);
const GREEN = st('#3dff6a', 2.3, 0.3);
const RED = st('#ff2a1a', 2.1, 0.3);
const CL_WHITE = st('#f3f6ff', 1.4, 0.15, 0.6);
const CL_RED = st('#ff3322', 1.4, 0.2, 0.6);
const TDZ = st('#ffffff', 1.5, 0.15, 0.6);
const ALS = st('#fffaf0', 2.0, 0.25, 1.0);
const ALS_RED = st('#ff2a1a', 2.0, 0.3, 1.0);
const STROBE = st('#ffffff', 4.5, 0.5, 3);
const PAPI_W = st('#ffffff', 3.0, 0.35, 1.5);
const PAPI_R = st('#ff2010', 3.0, 0.35, 1.5);
const PAPI_ANG = [3.5, 3.17, 2.83, 2.5];          // inner (nearest the runway) to outer, degrees

/** Minimal CSV line splitter (quoted fields with commas). */
function splitCsv(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** -> compact rows [leLat, leLon, heLat, heLon, widthM, leDispM, heDispM, leElevM, heElevM] for lit, open runways. */
function parseRunways(text) {
  const lines = text.split(/\r?\n/);
  const h = splitCsv(lines[0]);
  const ix = n => h.indexOf(n);
  const I = {
    len: ix('length_ft'), wid: ix('width_ft'), lit: ix('lighted'), closed: ix('closed'),
    leLat: ix('le_latitude_deg'), leLon: ix('le_longitude_deg'), heLat: ix('he_latitude_deg'), heLon: ix('he_longitude_deg'),
    leDisp: ix('le_displaced_threshold_ft'), heDisp: ix('he_displaced_threshold_ft'),
    leEl: ix('le_elevation_ft'), heEl: ix('he_elevation_ft'),
  };
  const rows = [];
  const r1 = v => Math.round(v * 1e6) / 1e6;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const f = splitCsv(lines[i]);
    if (f[I.lit] !== '1' || f[I.closed] === '1') continue;
    if (+f[I.len] < 2500) continue;
    const a = [+f[I.leLat], +f[I.leLon], +f[I.heLat], +f[I.heLon]];
    if (a.some(v => !Number.isFinite(v)) || !f[I.leLat] || !f[I.heLat]) continue;
    const ft = v => Math.round((+v || 0) * 0.3048);
    rows.push([r1(a[0]), r1(a[1]), r1(a[2]), r1(a[3]), Math.max(18, Math.min(80, ft(f[I.wid]) || 45)),
      ft(f[I.leDisp]), ft(f[I.heDisp]), f[I.leEl] === '' ? null : ft(f[I.leEl]), f[I.heEl] === '' ? null : ft(f[I.heEl])]);
  }
  return rows;
}

async function loadRunways() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (s && Date.now() - s.t < STORE_DAYS * 864e5 && s.rows?.length) return s.rows;
  } catch { /* fall through */ }
  for (const url of CSV_URLS) {
    try {
      const r = await fetch(url);
      if (!r.ok) continue;
      const rows = parseRunways(await r.text());
      if (!rows.length) continue;
      try { localStorage.setItem(STORE_KEY, JSON.stringify({ t: Date.now(), rows })); } catch { /* quota: fine */ }
      return rows;
    } catch (e) { console.warn('runways', url, e); }
  }
  return null;
}

export class RunwayLights {
  /** lift: metres added to light heights (Google 3D ground sits a little above Terrarium). */
  constructor(viewer, { lift = 0, focus = null, onReady = null } = {}) {
    this.viewer = viewer;
    this.lift = lift;
    this.focus = focus;
    this.onReady = onReady;
    this.night = 0;
    this.rows = null;
    this.grid = null;
    this.loading = false;
    this.active = new Map();       // row index -> runway object
    this.col = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
    this.col.show = false;
    viewer.scene.preRender.addEventListener(() => this.frame());
    setInterval(() => this.update(), 500);
  }

  setNight(n) { this.night = n; }

  async ensureData() {
    if (this.rows || this.loading) return;
    this.loading = true;
    const rows = await loadRunways();
    this.loading = false;
    if (!rows) { this.failed = true; return; }
    this.rows = rows;
    this.grid = new Map();
    rows.forEach((r, i) => {
      const k = `${Math.floor(r[0])},${Math.floor(r[1])}`;
      if (!this.grid.has(k)) this.grid.set(k, []);
      this.grid.get(k).push(i);
    });
    this.onReady?.();
  }

  update() {
    const on = this.night > 0.12;
    const cam = this.viewer.camera.positionCartographic;
    const camDeg = { lat: Cesium.Math.toDegrees(cam.latitude), lon: Cesium.Math.toDegrees(cam.longitude) };
    const low = cam.height < SHOW_BELOW_M + 3000;
    this.col.show = on && low;
    if (!on || !low) return;
    if (!this.rows) { if (!this.failed) this.ensureData(); return; }
    const f = this.focus ? this.focus() : camDeg;
    // candidates in the 3x3 degree cells around the view
    const cand = [];
    const kx = Math.cos(f.lat * Math.PI / 180);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const list = this.grid.get(`${Math.floor(f.lat) + dy},${Math.floor(f.lon) + dx}`);
      if (!list) continue;
      for (const i of list) {
        const r = this.rows[i];
        const mLat = (r[0] + r[2]) / 2, mLon = (r[1] + r[3]) / 2;
        const d = Math.hypot((mLat - f.lat) * 110540, (mLon - f.lon) * 111320 * kx);
        cand.push([d, i]);
      }
    }
    cand.sort((a, b) => a[0] - b[0]);
    const want = new Set(cand.filter(c => c[0] < RANGE_M).slice(0, MAX_RUNWAYS).map(c => c[1]));
    const keep = new Set(cand.filter(c => c[0] < DROP_M).map(c => c[1]));
    for (const [i, rw] of this.active) {
      if (!keep.has(i)) { if (rw.pc) this.col.remove(rw.pc); this.active.delete(i); }
    }
    for (const i of want) if (!this.active.has(i)) { const rw = { i }; this.active.set(i, rw); this.build(rw); }
    // which way each runway faces the camera: the end the camera is nearer to
    const camWC = this.viewer.camera.positionWC;
    const fit = !this._fitAt || performance.now() - this._fitAt > 2000;
    if (fit) this._fitAt = performance.now();
    for (const rw of this.active.values()) {
      if (!rw.pc) continue;
      if (fit) this.fitToSurface(rw);
      const dir = Cartesian3.distanceSquared(camWC, rw.endWC[0]) <= Cartesian3.distanceSquared(camWC, rw.endWC[1]) ? 0 : 1;
      if (dir !== rw.dir) this.apply(rw, dir);
    }
  }

  async build(rw) {
    const r = this.rows[rw.i];
    const [laA, loA, laB, loB, W, dispA, dispB, elA, elB] = r;
    const [gA, gB] = await Promise.all([groundHeight(loA, laA, 13), groundHeight(loB, laB, 13)]);
    if (!this.active.has(rw.i)) return;                        // dropped while loading
    const hA = (gA ?? (elA ?? 0) + geoidHeight(laA, loA)) + this.lift;
    const hB = (gB ?? (elB ?? 0) + geoidHeight(laB, loB)) + this.lift;
    // local frame: metres east/north of end A
    const kx = 111320 * Math.cos(laA * Math.PI / 180), ky = 110540;
    const ex = (loB - loA) * kx, ey = (laB - laA) * ky;
    const L = Math.hypot(ex, ey);
    if (L < 600) return;
    const ux = ex / L, uy = ey / L, nx = -uy, ny = ux;          // along A->B, left of A->B
    // position seen from direction d (0: landing from A towards B, 1: from B towards A): s along, o left
    const pos = (d, s, o, lift = 0.35) => {
      const S = d ? L - s : s, O = d ? -o : o;
      const x = ux * S + nx * O, y = uy * S + ny * O;
      const t = Math.max(0, Math.min(1, S / L));
      const p = Cartesian3.fromDegrees(loA + x / kx, laA + y / ky, hA + (hB - hA) * t + lift);
      p.t = t;                                               // where along the runway (surface fit)
      return p;
    };
    const pc = new Cesium.PointPrimitiveCollection();
    const lights = [];
    const add = (p, c0, c1) => {
      const any = c0 || c1;
      const prim = pc.add({ position: p, color: any.c, pixelSize: any.s, outlineColor: any.o, outlineWidth: any.w,
                            scaleByDistance: SCALE, translucencyByDistance: FADE, show: false });
      lights.push({ prim, c: [c0, c1], base: p, t: p.t });
      return prim;
    };
    const both = (d, a, b) => (d ? [b, a] : [a, b]);            // colours given as (towards d, other way)
    const disp = [dispA, dispB];
    const wide = W >= 40;
    const long = L >= 2400 && wide;
    // edge lights (bidirectional), every 60 m
    const nEdge = Math.max(2, Math.round(L / 60));
    for (let k = 0; k <= nEdge; k++) {
      const s = L * k / nEdge;
      for (const side of [1, -1]) {
        add(pos(0, s, side * (W / 2 + 1.5)), L - s < 600 ? YELLOW : WHITE, s < 600 ? YELLOW : WHITE);
      }
    }
    // centreline every 30 m (wide runways)
    if (wide) {
      const nCl = Math.round(L / 30);
      for (let k = 1; k < nCl; k++) {
        const s = L * k / nCl;
        const col = togo => (togo <= 300 ? CL_RED : togo <= 900 ? (k % 2 ? CL_RED : CL_WHITE) : CL_WHITE);
        add(pos(0, s, 0, 0.12), col(L - s), col(s));
      }
    }
    rw.flash = [[], []];
    rw.papi = [[], []];
    for (const d of [0, 1]) {
      const th = disp[d] >= 10 ? disp[d] : 0;
      // runway end at the physical end: red for traffic towards it (the other direction), and also the
      // green threshold for d when the threshold is not displaced
      for (let o = -W / 2; o <= W / 2 + 0.01; o += 3) add(pos(d, 0, o), ...both(d, th ? null : GREEN, RED));
      if (th) for (let o = -W / 2; o <= W / 2 + 0.01; o += 3) add(pos(d, th, o), ...both(d, GREEN, null));
      // wing bars (outside the edges)
      for (const side of [1, -1]) for (let k = 1; k <= 5; k++) add(pos(d, th, side * (W / 2 + k * 3)), ...both(d, GREEN, null));
      // touchdown zone: barrettes either side of the centreline, 60 m to 900 m past the threshold
      if (long) for (let s = 60; s <= 900; s += 60) for (const side of [1, -1]) for (let j = 0; j < 3; j++) {
        add(pos(d, th + s, side * (9 + j * 1.5), 0.12), ...both(d, TDZ, null));
      }
      // approach lights before the threshold
      const alsLen = long ? 900 : L >= 1800 ? 420 : 0;
      const step = long ? 30 : 60;
      for (let s = step; s <= alsLen; s += step) {
        for (let o = -2; o <= 2; o++) add(pos(d, th - s, o * 1.0, 1.5), ...both(d, ALS, null));
        if (long && s <= 270) for (const side of [1, -1]) for (let j = 0; j < 3; j++) {
          add(pos(d, th - s, side * (11 + j * 1.5), 1.5), ...both(d, ALS_RED, null));
        }
        if (s === 300) for (let o = -15; o <= 15.01; o += 1.5) if (Math.abs(o) > 2.5) add(pos(d, th - s, o, 1.5), ...both(d, ALS, null));
        if (long && s === 150) for (let o = -9; o <= 9.01; o += 1.5) if (Math.abs(o) > 2.5) add(pos(d, th - s, o, 1.5), ...both(d, ALS, null));
        // sequenced flashers from the far end towards the 300 m bar
        if (s >= (long ? 330 : 120)) rw.flash[d].push(add(pos(d, th - s, 0, 2.5), ...both(d, STROBE, null)));
      }
      rw.flash[d].reverse();                                    // far -> near
      // PAPI: four boxes on the left, 300 m past the threshold
      if (L >= 1500) {
        const sP = th + 300;
        for (let k = 0; k < 4; k++) {
          const o = W / 2 + 15 + k * 9;
          const p = pos(d, sP, o, 0.8);
          rw.papi[d].push({ prim: add(p, ...both(d, PAPI_W, null)), ang: PAPI_ANG[k], carto: Cesium.Cartographic.fromCartesian(p) });
        }
      }
    }
    rw.lights = lights;
    rw.endWC = [pos(0, 0, 0), pos(1, 0, 0)];
    rw.up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(rw.endWC[0], new Cartesian3());
    // surface-fit samples along the centreline (t = 0 … 1) and the heights the lights were built with
    rw.fitT = [0, 0.25, 0.5, 0.75, 1];
    rw.fitCarto = rw.fitT.map(t => Cesium.Cartographic.fromDegrees(loA + ex * t / kx, laA + ey * t / ky));
    rw.fitBase = rw.fitT.map(t => hA + (hB - hA) * t);
    rw.fitD = rw.fitT.map(() => 0);
    rw.pc = pc;
    rw.dir = -1;
    this.col.add(pc);
    this.fitToSurface(rw);
    const camWC = this.viewer.camera.positionWC;
    this.apply(rw, Cartesian3.distanceSquared(camWC, rw.endWC[0]) <= Cartesian3.distanceSquared(camWC, rw.endWC[1]) ? 0 : 1);
  }

  /** Move a runway's lights onto the surface Cesium actually draws there (terrain at its current detail,
   *  or Google's 3D tiles), measured at both ends: the elevation data alone can be a metre or more off. */
  fitToSurface(rw) {
    const sc = this.viewer.scene;
    const hs = rw.fitCarto.map(c => (sc.globe.show ? sc.globe.getHeight(c)
      : sc.getHeight(c, Cesium.HeightReference.CLAMP_TO_GROUND)));
    if (hs.some(h => h === undefined || !Number.isFinite(h))) return;
    const d = hs.map((h, k) => h - rw.fitBase[k]);              // drawn surface minus what was used
    if (d.some(v => Math.abs(v) > 80)) return;                   // a bad sample (not loaded yet)
    if (d.every((v, k) => Math.abs(v - rw.fitD[k]) < 0.15)) return;
    rw.fitD = d;
    const n = d.length - 1, tmp = new Cartesian3();
    for (const l of rw.lights) {
      const x = l.t * n, k = Math.min(n - 1, Math.floor(x)), f = x - k;
      const off = d[k] * (1 - f) + d[k + 1] * f;
      l.prim.position = Cartesian3.add(l.base, Cartesian3.multiplyByScalar(rw.up, off, tmp), new Cartesian3());
    }
    for (const dir of rw.papi) for (const p of dir) p.carto = Cesium.Cartographic.fromCartesian(p.prim.position);
  }

  /** Show the light set facing direction dir. */
  apply(rw, dir) {
    rw.dir = dir;
    for (const l of rw.lights) {
      const c = l.c[dir];
      l.prim.show = !!c;
      if (c) { l.prim.color = c.c; l.prim.pixelSize = c.s; l.prim.outlineColor = c.o; l.prim.outlineWidth = c.w; }
    }
  }

  /** Per frame: the rabbit (two runs a second) and the PAPI colours for the facing direction. */
  frame() {
    if (!this.col.show) return;
    const now = performance.now();
    const cam = this.viewer.camera.positionCartographic;
    for (const rw of this.active.values()) {
      if (!rw.pc || rw.dir < 0) continue;
      const fl = rw.flash[rw.dir];
      if (fl.length) {
        const idx = Math.floor(((now % 500) / 500) * (fl.length + 3));   // short pause after each run
        for (let k = 0; k < fl.length; k++) fl[k].show = k === idx;
      }
      for (const p of rw.papi[rw.dir]) {
        const dLat = cam.latitude - p.carto.latitude, dLon = (cam.longitude - p.carto.longitude) * Math.cos(cam.latitude);
        const horiz = Math.hypot(dLat, dLon) * 6371000;
        const ang = Math.atan2(cam.height - p.carto.height, horiz) * 180 / Math.PI;
        const c = ang >= p.ang ? PAPI_W : PAPI_R;
        if (p.cur !== c) { p.cur = c; p.prim.color = c.c; p.prim.outlineColor = c.o; }
      }
    }
  }
}
