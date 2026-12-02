// Cinematic mode: an automatic camera operator for the selected aircraft. It cuts between shots every
// 8-12 s, never the same kind twice in a row:
//   gyro       circles around the aircraft
//   flyby      a fixed camera beside the path; the aircraft passes it
//   travel     tracks alongside, drifting from the front quarter to the rear quarter
//   tele       far-away long lens (narrow field of view) panning to follow, like a spotter's shot
//   tail       low behind, slowly pushing in
//   headon     in front looking back, slowly pulling away
// Relative shots use camera.lookAt (the camera moves with the aircraft); fixed shots place the camera
// in the world and turn it towards the aircraft every frame.

const { Cartesian3, Cartographic, Matrix4, HeadingPitchRange, Math: CMath } = Cesium;
const DEFAULT_FOV = CMath.toRadians(60);
const lerp = (a, b, t) => a + (b - a) * t;
const ease = t => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
const rand = (a, b) => a + Math.random() * (b - a);
const side = () => (Math.random() < 0.5 ? -1 : 1);

export class Cinematic {
  constructor(viewer, traffic) {
    this.viewer = viewer;
    this.traffic = traffic;
    this.entity = null;
    this.shot = null;
    this.last = null;
    this._frame = () => this.frame();
  }

  get active() { return !!this.entity; }

  start(entity) {
    this.stop();
    this.entity = entity;
    this.shot = null;
    this.viewer.scene.preRender.addEventListener(this._frame);
    document.body.classList.add('cine');
  }

  stop() {
    if (!this.entity) return;
    this.entity = null;
    this.viewer.scene.preRender.removeEventListener(this._frame);
    const cam = this.viewer.camera;
    cam.lookAtTransform(Matrix4.IDENTITY);
    cam.frustum.fov = DEFAULT_FOV;
    document.body.classList.remove('cine');
  }

  /** Aircraft position, velocity (world m/s), heading (rad), length (m), on ground. */
  state() {
    const e = this.entity, s = e.vatsim, t = this.viewer.clock.currentTime;
    const P = e.position.getValue(t);
    if (!P) return null;
    const P1 = e.position.getValue(Cesium.JulianDate.addSeconds(t, 1, new Cesium.JulianDate()));
    const vel = P1 ? Cartesian3.subtract(P1, P, new Cartesian3()) : new Cartesian3();
    const hdg = CMath.toRadians(this.traffic.state(s, this.traffic.timeAt(t))[3]);   // same instant as the model
    const len = Math.max(20, (s.model?.scale || 1) * (s.model?.length || 38));
    return { P, vel, speed: Cartesian3.magnitude(vel), hdg, len, ground: !!s.onGround };
  }

  frame() {
    const e = this.entity;
    if (!e || !e.vatsim) return this.stop();
    const st = this.state();
    if (!st) return;
    const now = performance.now() / 1000;
    if (!this.shot || now - this.shot.t0 > this.shot.dur) this.next(st, now);
    const sh = this.shot;
    sh.update(st, ease(Math.min(1, (now - sh.t0) / sh.dur)), now - sh.t0);
  }

  next(st, now, force) {
    const kinds = force ? [force] : Object.keys(SHOTS).filter(k => k !== this.last && !(SHOTS[k].moving && st.speed < 4));
    this._pick(kinds, st, now);
  }

  /** Cut to a given shot now (console: vatsim3d.cinematic.cut('tele')). */
  cut(kind) { const st = this.state(); if (st) this.next(st, performance.now() / 1000, kind); }

  _pick(kinds, st, now) {
    if (!kinds.length) kinds = ['gyro'];
    const k = kinds[Math.floor(Math.random() * kinds.length)];
    this.last = k;
    this.shot = { t0: now, ...SHOTS[k].make(this, st) };
  }

  // ---- camera helpers
  /** Camera relative to the aircraft: absolute heading, pitch (rad), range (m). */
  rel(st, heading, pitch, range, fov = DEFAULT_FOV) {
    // stay above the ground next to an aircraft on the ground
    if (st.ground) pitch = Math.min(pitch, -Math.asin(Math.min(1, 2.5 / range)));
    const cam = this.viewer.camera;
    cam.frustum.fov = fov;
    cam.lookAt(st.P, new HeadingPitchRange(heading, pitch, range));
  }

  /** Fixed camera at C looking at the aircraft. */
  aim(C, st, fov = DEFAULT_FOV) {
    const cam = this.viewer.camera;
    cam.lookAtTransform(Matrix4.IDENTITY);
    cam.frustum.fov = fov;
    const d = Cartesian3.normalize(Cartesian3.subtract(st.P, C, new Cartesian3()), new Cartesian3());
    const n = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(C, new Cartesian3());
    const right = Cartesian3.normalize(Cartesian3.cross(d, n, new Cartesian3()), new Cartesian3());
    const up = Cartesian3.cross(right, d, new Cartesian3());
    cam.setView({ destination: C, orientation: { direction: d, up } });
  }

  /** A world point offset from the aircraft along its path / to its side / up (metres). */
  offset(st, ahead, right, up) {
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(st.P);
    const f = [Math.sin(st.hdg), Math.cos(st.hdg)];                 // forward in east/north
    const local = new Cartesian3(f[0] * ahead + f[1] * right, f[1] * ahead - f[0] * right, up);
    return Matrix4.multiplyByPoint(enu, local, new Cartesian3());
  }

  /** Same point lifted to at least `min` metres above the ground under it. */
  aboveGround(C, min) {
    const sc = this.viewer.scene, c = Cartographic.fromCartesian(C);
    const g = sc.globe.show ? sc.globe.getHeight(c) : sc.getHeight(c, Cesium.HeightReference.CLAMP_TO_GROUND);
    if (g !== undefined && Number.isFinite(g) && c.height < g + min) c.height = g + min;
    return Cartographic.toCartesian(c);
  }
}

const SHOTS = {
  gyro: {
    make: (cam, st) => {
      const dir = side(), a0 = st.hdg + rand(0, 2 * Math.PI), r = st.len * rand(1.8, 2.6);
      const p0 = rand(-4, -14), p1 = rand(-6, -20);
      return { dur: rand(11, 14), update: (s, k, t) =>
        cam.rel(s, a0 + dir * t * (2 * Math.PI / 26), CMath.toRadians(lerp(p0, p1, k)), r) };
    },
  },
  travel: {
    make: (cam, st) => {
      const sd = side(), r = st.len * rand(2.2, 3.2), pt = CMath.toRadians(rand(-2, -8));
      return { dur: rand(9, 12), update: (s, k) =>
        cam.rel(s, s.hdg + sd * CMath.toRadians(lerp(55, 125, k)), pt, r) };
    },
  },
  tail: {
    make: (cam, st) => {
      const drift = CMath.toRadians(rand(-25, 25)), r0 = st.len * 2.8, r1 = st.len * 1.7;
      const pt = CMath.toRadians(st.ground ? -7 : rand(-3, 4));
      return { dur: rand(8, 11), update: (s, k) =>
        cam.rel(s, s.hdg + Math.PI + drift * (1 - 2 * k), pt, lerp(r0, r1, k)) };
    },
  },
  headon: {
    make: (cam, st) => {
      const off = CMath.toRadians(rand(15, 35)) * side(), r0 = st.len * 1.6, r1 = st.len * 3.2;
      const pt = CMath.toRadians(st.ground ? -6 : rand(-6, 2));
      return { dur: rand(8, 10), update: (s, k) => cam.rel(s, s.hdg + off, pt, lerp(r0, r1, k)) };
    },
  },
  flyby: {
    moving: true,
    make: (cam, st) => {
      const dur = rand(7, 9);
      const ahead = st.speed * dur * 0.5;                            // passes the camera half way through
      const lateral = side() * (st.len * rand(0.9, 1.6) + 15);
      const up = st.ground ? rand(1, 4) : st.len * rand(-0.4, 0.5);
      const C = cam.aboveGround(cam.offset(st, ahead, lateral, up), st.ground ? 1.8 : 25);
      return { dur, update: s => cam.aim(C, s, CMath.toRadians(55)) };
    },
  },
  tele: {
    moving: true,
    make: (cam, st) => {
      const dur = rand(9, 12);
      const d = st.ground ? rand(500, 900) : rand(1200, 2200);
      const ahead = st.speed * dur * 0.5;
      const up = st.ground ? 12 : -d * rand(0.05, 0.2);              // a bit below an airborne aircraft
      const C = cam.aboveGround(cam.offset(st, ahead, side() * d, up), st.ground ? 10 : 40);
      return { dur, update: s => {
        // field of view so the aircraft fills about a third of the screen width
        const dist = Cartesian3.distance(C, s.P);
        cam.aim(C, s, Math.max(CMath.toRadians(2), Math.min(CMath.toRadians(30), 2 * Math.atan(s.len * 1.5 / dist))));
      } };
    },
  },
};
