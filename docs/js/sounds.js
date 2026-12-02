// Aircraft sounds, synthesised live with the Web Audio API (no recordings to download or license).
//
// The nearest few aircraft around the camera each get a "voice" built from noise and oscillators:
//   jets       broadband exhaust roar + fan/compressor whine (+ "buzz-saw" tone at take-off power on big fans)
//   props      blade-pass buzz (sawtooth) + engine firing pulses (pistons) or turbine whine (turboprops)
// The engine power follows what the aircraft is doing, worked out from the VATSIM data:
//   stopped on the ground (silent), taxiing (a low, quiet idle), take-off roll (spooling up to full power), climb, cruise, descent/approach, and the
//   landing roll-out after a touchdown (thrust reversers on jets, reverse pitch roar on turboprops).
// Each voice is placed in 3D around the camera (HRTF panning), gets quieter and duller with distance
// (air absorbs the highs), and is Doppler-shifted when it moves towards or away from the camera.
import { soundClass } from './models.js?v=2f7cd9790e';

const { Cartesian3, Math: CMath } = Cesium;
const KT = 0.514444;
const C_SOUND = 343;
const MAX_VOICES = 6;

// per sound group: kind, reference distance (m, full volume), audible range (m), volume, spool time (s)
const CLASS = {
  'prop-s': { kind: 'prop', ref: 12, range: 1800, vol: 0.55, spool: 0.8, blades: 2, rpm: [750, 2650], cyl: 4 },
  'prop-m': { kind: 'prop', ref: 28, range: 3500, vol: 0.75, spool: 1.6, blades: 6, rpm: [650, 1200], turbine: 6200 },
  'jet-s':  { kind: 'jet', ref: 22, range: 3000, vol: 0.65, spool: 2.5, whine: 2600, buzz: 0, roar: 1.3 },
  'jet-m':  { kind: 'jet', ref: 38, range: 5000, vol: 0.85, spool: 3.5, whine: 1600, buzz: 105, roar: 1.0 },
  'heavy':  { kind: 'jet', ref: 60, range: 7000, vol: 1.0,  spool: 4.5, whine: 1150, buzz: 70, roar: 0.75 },
};

export class Sounds {
  constructor(viewer, traffic) {
    this.viewer = viewer;
    this.traffic = traffic;
    this.ctx = null;
    this.on = false;
    this.volume = 0.45;
    this.voices = new Map();         // aircraft state -> voice
    this.mem = new Map();             // aircraft state -> { gs, at, landedAt, liftoffAt, moved, ground }
    this._pick = 0;
    this._last = 0;
    this._frame = () => this.frame();
    document.addEventListener('visibilitychange', () => {
      if (!this.ctx) return;
      if (document.hidden) this.ctx.suspend(); else if (this.on) this.ctx.resume();
    });
    // remember what every aircraft did (touchdowns, lift-offs) even while sound is off
    setInterval(() => this.watch(), 1000);
  }

  /** Volume 0..1 (the slider); squared so the slider feels even to the ear. */
  setVolume(x) {
    this.volume = CMath.clamp(x, 0, 1);
    if (this.master) this.master.gain.setTargetAtTime(this.volume * this.volume * 1.2, this.ctx.currentTime, 0.05);
  }

  /** Turn sound on/off (must be called from a click the first time: browsers need a user gesture). */
  setOn(on) {
    this.on = on;
    if (on) {
      if (!this.ctx) this.init();
      this.ctx.resume();
      this.viewer.scene.postRender.addEventListener(this._frame);
    } else if (this.ctx) {
      this.viewer.scene.postRender.removeEventListener(this._frame);
      for (const v of this.voices.values()) this.dropVoice(v);
      this.voices.clear();
      this.ctx.suspend();
    }
  }

  init() {
    const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.master = ctx.createGain();
    this.setVolume(this.volume);
    const comp = ctx.createDynamicsCompressor();             // many loud jets at once: no clipping
    comp.threshold.value = -14; comp.knee.value = 12; comp.ratio.value = 4;
    this.master.connect(comp).connect(ctx.destination);
    // pink noise, 4 s, shared by every voice (Paul Kellet's filter)
    const n = ctx.sampleRate * 4, buf = ctx.createBuffer(1, n, ctx.sampleRate), d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    }
    this.noise = buf;
  }

  // ---------------------------------------------------------------- what each aircraft is doing
  watch() {
    const now = performance.now() / 1000;
    for (const s of this.traffic.ac.values()) {
      let m = this.mem.get(s);
      if (!m) { m = { gs: s.gs, at: now, accel: 0, ground: s.onGround, landedAt: -1e9, liftoffAt: -1e9, moved: !s.onGround }; this.mem.set(s, m); continue; }
      if (s.gs !== m.gs) {                                   // a new report: acceleration in kt/s
        const dt = Math.max(1, now - m.at);
        m.accel = m.accel * 0.3 + 0.7 * (s.gs - m.gs) / dt;
        m.gs = s.gs; m.at = now;
      }
      if (s.gs > 2) m.moved = true;
      if (s.onGround !== m.ground) {
        if (s.onGround) m.landedAt = now; else m.liftoffAt = now;
        m.ground = s.onGround;
      }
    }
    for (const s of this.mem.keys()) if (!this.traffic.ac.has(s)) this.mem.delete(s);
  }

  /** Target engine power 0..1 and reverser 0..1 for an aircraft right now. */
  phase(s, c) {
    const m = this.mem.get(s), now = performance.now() / 1000;
    if (!m) return { power: 0.3, rev: 0, on: true };
    const gs = s.gs, acc = m.accel;
    if (s.onGround) {
      if (!m.moved) return { power: 0, rev: 0, on: false };                       // parked, engines off
      const sinceLand = now - m.landedAt;
      // landing roll-out: just touched down, or fast and braking hard (touchdown before we were watching)
      if (gs > 35 && (sinceLand < 40 || acc < -1.5)) {
        const rev = c.kind === 'jet' ? CMath.clamp((gs - 45) / 40, 0, 1) : c.turbine ? CMath.clamp((gs - 40) / 40, 0, 1) * 0.7 : 0;
        return { power: 0.15 + rev * 0.55, rev, on: true };
      }
      if (gs > 45 && acc > -0.5) return { power: 1, rev: 0, on: true };          // take-off roll
      if (gs > 20 && acc > 2.5) return { power: 0.85, rev: 0, on: true };        // spooling up for take-off
      if (gs > 1) return { power: 0.1, rev: 0, on: true, level: 0.3 };           // taxiing: a low idle
      return { power: 0, rev: 0, on: false };                                     // stopped: silent
    }
    if (now - m.liftoffAt < 60) return { power: 0.95, rev: 0, on: true };        // initial climb
    if (s.vs > 1.5) return { power: 0.85, rev: 0, on: true };                     // climb
    if (s.vs < -1.5) return { power: s.alt < 1500 ? 0.45 : 0.3, rev: 0, on: true };   // approach / descent
    return { power: 0.7, rev: 0, on: true };                                      // cruise
  }

  // ---------------------------------------------------------------- voices
  makeVoice(s) {
    const ctx = this.ctx, cls = soundClass(s.pilot.flight_plan), c = CLASS[cls];
    const v = { s, c, cls, power: 0, rev: 0, dop: 1, dist: null, nodes: [], src: [] };
    const out = v.out = ctx.createGain(); out.gain.value = 0;
    const air = v.air = ctx.createBiquadFilter(); air.type = 'lowpass'; air.frequency.value = 12000;
    const pan = v.pan = ctx.createPanner();
    Object.assign(pan, { panningModel: 'HRTF', distanceModel: 'inverse', refDistance: c.ref, rolloffFactor: 1.1, maxDistance: 1e5 });
    out.connect(air).connect(pan).connect(this.master);
    const noise = () => {
      const n = ctx.createBufferSource(); n.buffer = this.noise; n.loop = true;
      n.start(0, Math.random() * 3.5); v.src.push(n); return n;
    };
    const osc = (type, f) => { const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; o.start(); v.src.push(o); return o; };
    const filt = (type, f, q = 0.7) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };
    const gain = g => { const x = ctx.createGain(); x.gain.value = g; return x; };

    if (c.kind === 'jet') {
      // mostly noise, like the real thing heard from outside: a deep rumble, a broad roar whose centre
      // rises with power, a little upper "air" texture; the fan tone is only a faint hint
      const n0 = noise(); v.rumbleF = filt('lowpass', 140, 0.6); v.rumbleG = gain(0); n0.connect(v.rumbleF).connect(v.rumbleG).connect(out);
      const n1 = noise(); v.roarF = filt('bandpass', 250, 0.45); v.roarG = gain(0); n1.connect(v.roarF).connect(v.roarG).connect(out);
      const n2 = noise(); v.hissF = filt('lowpass', 900, 0.5); v.hissG = gain(0); n2.connect(v.hissF).connect(v.hissG).connect(out);
      v.whine = osc('sine', c.whine * 0.4); v.whineG = gain(0); v.whine.connect(v.whineG).connect(out);
      if (c.buzz) { v.buzz = osc('sawtooth', c.buzz); v.buzzF = filt('lowpass', 500, 0.8); v.buzzG = gain(0); v.buzz.connect(v.buzzF).connect(v.buzzG).connect(out); }
      const n3 = noise(); v.revF = filt('lowpass', 600, 0.5); v.revG = gain(0); n3.connect(v.revF).connect(v.revG).connect(out);
      v.noiseSrc = [n0, n1, n2, n3];
    } else {
      v.prop = osc('sawtooth', 60); v.prop2 = osc('sawtooth', 60.7);
      v.propF = filt('lowpass', 700, 1.2); v.propG = gain(0);
      v.prop.connect(v.propF); v.prop2.connect(v.propF); v.propF.connect(v.propG).connect(out);
      if (c.cyl) {                                            // piston: lumpy firing pulses
        v.fire = osc('square', 40); v.fireF = filt('lowpass', 320, 2); v.fireG = gain(0);
        v.fire.connect(v.fireF).connect(v.fireG).connect(out);
      }
      if (c.turbine) { v.turb = osc('sine', c.turbine); v.turbG = gain(0); v.turb.connect(v.turbG).connect(out); }
      const n1 = noise(); v.roarF = filt('lowpass', 600, 0.5); v.roarG = gain(0); n1.connect(v.roarF).connect(v.roarG).connect(out);
      v.noiseSrc = [n1];
    }
    return v;                                                 // drive() fades it in
  }

  dropVoice(v) {
    const t = this.ctx.currentTime;
    v.out.gain.cancelScheduledValues(t);
    v.out.gain.setTargetAtTime(0, t, 0.25);
    setTimeout(() => { for (const x of v.src) try { x.stop(); } catch { } v.pan.disconnect(); }, 1500);
  }

  /** Update one voice: power smoothing, tones, position, Doppler. */
  drive(v, dt, rel, dist) {
    const t = this.ctx.currentTime, c = v.c, k = 0.08;      // k: smoothing of audio params (s)
    const ph = this.phase(v.s, c);
    const up = ph.power > v.power;
    v.power += (ph.power - v.power) * Math.min(1, dt / (up ? c.spool : c.spool * 0.7));
    v.rev += (ph.rev - v.rev) * Math.min(1, dt / 1.2);
    // overall loudness of this aircraft (taxiing aircraft are kept low); slow so changes are smooth
    v.out.gain.setTargetAtTime(c.vol * (ph.on ? ph.level ?? 1 : 0), t, 0.8);
    const p = v.power, live = ph.on || p > 0.02 ? 1 : 0;
    // Doppler from how fast the distance changes
    if (v.dist !== null && this._rawDt > 0.005) {
      const vr = CMath.clamp((v.dist - dist) / this._rawDt, -200, 200);     // + approaching
      const target = C_SOUND / (C_SOUND - vr);
      v.dop += (target - v.dop) * Math.min(1, dt / 0.25);
    }
    v.dist = dist;
    const dop = v.dop;
    for (const n of v.noiseSrc) n.playbackRate.setTargetAtTime(dop, t, k);

    if (c.kind === 'jet') {
      const n1 = 0.22 + 0.78 * p;                                   // fan speed
      v.rumbleF.frequency.setTargetAtTime((90 + 90 * p) * c.roar * dop, t, k);
      v.rumbleG.gain.setTargetAtTime(live * (0.9 + 2.2 * p), t, k);
      v.roarF.frequency.setTargetAtTime((160 + 480 * p) * c.roar * dop, t, k);
      v.roarG.gain.setTargetAtTime(live * (0.5 + 2.4 * p * p), t, k);
      v.hissF.frequency.setTargetAtTime((500 + 1100 * p) * c.roar * dop, t, k);
      v.hissG.gain.setTargetAtTime(live * (0.08 + 0.45 * p * p), t, k);
      v.whine.frequency.setTargetAtTime(c.whine * n1 * dop, t, k);
      v.whineG.gain.setTargetAtTime(live * 0.006 * (1.3 - p * 0.8), t, k);   // faint, mostly at idle
      if (v.buzz) {
        v.buzz.frequency.setTargetAtTime(c.buzz * n1 * dop, t, k);
        v.buzzG.gain.setTargetAtTime(live * 0.03 * CMath.clamp((p - 0.85) / 0.15, 0, 1), t, k);
      }
      v.revG.gain.setTargetAtTime(2.2 * v.rev, t, 0.3);
      v.revF.frequency.setTargetAtTime((350 + 700 * v.rev) * dop, t, k);
    } else {
      const rpm = c.rpm[0] + (c.rpm[1] - c.rpm[0]) * Math.min(1, p + v.rev * 0.6);
      const bpf = rpm / 60 * c.blades;                              // blade-pass frequency
      v.prop.frequency.setTargetAtTime(bpf * dop, t, k);
      v.prop2.frequency.setTargetAtTime(bpf * 1.012 * dop, t, k);
      v.propF.frequency.setTargetAtTime((500 + 1800 * p + 1500 * v.rev) * dop, t, k);
      v.propG.gain.setTargetAtTime(live * (0.12 + 0.4 * p + 0.5 * v.rev), t, k);
      if (v.fire) {
        v.fire.frequency.setTargetAtTime(rpm / 60 * c.cyl / 2 * dop, t, k);
        v.fireG.gain.setTargetAtTime(live * (0.25 + 0.3 * p), t, k);
      }
      if (v.turb) {
        v.turb.frequency.setTargetAtTime(c.turbine * (0.75 + 0.25 * p) * dop, t, k);
        v.turbG.gain.setTargetAtTime(live * 0.025, t, k);
      }
      v.roarF.frequency.setTargetAtTime((500 + 1600 * p + 1800 * v.rev) * dop, t, k);
      v.roarG.gain.setTargetAtTime(live * (0.15 + 0.5 * p + 0.8 * v.rev), t, k);
    }
    // air absorbs high frequencies with distance
    v.air.frequency.setTargetAtTime(Math.max(350, 16000 * Math.exp(-dist / 1100)), t, k);
    v.pan.positionX.setTargetAtTime(rel.x, t, 0.05);
    v.pan.positionY.setTargetAtTime(rel.y, t, 0.05);
    v.pan.positionZ.setTargetAtTime(rel.z, t, 0.05);
  }

  frame() {
    if (!this.ctx || !this.on) return;
    const now = performance.now() / 1000;
    this._rawDt = now - (this._last || now);                        // real time between frames (Doppler)
    const dt = Math.min(0.25, this._rawDt);                         // capped (smoothing)
    this._last = now;
    const cam = this.viewer.camera, time = this.viewer.clock.currentTime;
    const cpos = cam.positionWC, right = cam.rightWC, upv = cam.upWC, dir = cam.directionWC;
    const tmp = new Cartesian3();
    const where = s => {
      const P = s.entity?.position?.getValue(time, tmp);
      if (!P) return null;
      const d = Cartesian3.subtract(P, cpos, tmp);
      return { x: Cartesian3.dot(d, right), y: Cartesian3.dot(d, upv), z: -Cartesian3.dot(d, dir), dist: Cartesian3.magnitude(d) };
    };
    // choose the voices a few times a second: the nearest audible aircraft
    if (now > this._pick) {
      this._pick = now + 0.4;
      const cand = [];
      for (const s of this.traffic.ac.values()) {
        if (!s.near || !s.entity) continue;
        const w = where(s);
        if (!w) continue;
        const c = CLASS[soundClass(s.pilot.flight_plan)];
        if (w.dist > c.range) continue;
        const ph = this.phase(s, c);
        if (!ph.on) continue;
        cand.push({ s, score: w.dist / c.range });
      }
      cand.sort((a, b) => a.score - b.score);
      const keep = new Set(cand.slice(0, MAX_VOICES).map(x => x.s));
      for (const [s, v] of this.voices) if (!keep.has(s)) { this.dropVoice(v); this.voices.delete(s); }
      for (const s of keep) if (!this.voices.has(s)) {
        const v = this.makeVoice(s);
        v.power = this.phase(s, v.c).power;                        // start at the current power, no spool-up
        this.voices.set(s, v);
      }
    }
    for (const v of this.voices.values()) {
      const w = where(v.s);
      if (w) this.drive(v, dt, w, w.dist);
    }
  }
}
