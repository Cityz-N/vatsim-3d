// Per-aircraft effects for aircraft that currently have a 3D model:
//  - landing gear retract / extend (glTF node "gear_down", plus optional "gear_up" doors)
//  - nav lights, strobes, beacons, landing lights as glow billboards
// VATSIM sends no gear or light switches, so states are inferred from the flight phase.

const { Cartesian3, Cartographic, Color, Matrix3, Matrix4, TranslationRotationScale, CallbackProperty,
        NearFarScalar, Math: CMath } = Cesium;

const FT = 0.3048;
const GEAR_TIME = 7;               // seconds for a full retraction / extension

// soft round glow, as an SVG data URI (no canvas: privacy browsers alter canvas output)
const GLOW = 'data:image/svg+xml;base64,' + btoa(
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><defs><radialGradient id="g">
   <stop offset="0" stop-color="#fff" stop-opacity="1"/><stop offset=".18" stop-color="#fff" stop-opacity=".95"/>
   <stop offset=".45" stop-color="#fff" stop-opacity=".35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/>
   </radialGradient></defs><circle cx="32" cy="32" r="32" fill="url(#g)"/></svg>`);

const RED = Color.fromCssColorString('#ff3b30');
const GREEN = Color.fromCssColorString('#30ff6a');
const WHITE = Color.fromCssColorString('#ffffff');
const LANDING = Color.fromCssColorString('#fff6dc');

/** Light positions in model coordinates (glTF: +X left, +Y up, +Z nose), estimated if missing. */
function lightLayout(model, len, span, height) {
  const L = model.lights || {};
  const est = {
    'nav-left': [span / 2, height * 0.35, -len * 0.08], 'nav-right': [-span / 2, height * 0.35, -len * 0.08],
    'nav-tail': [0, height * 0.45, -len / 2], 'strobe-left': [span / 2, height * 0.35, -len * 0.1],
    'strobe-right': [-span / 2, height * 0.35, -len * 0.1], 'strobe-tail': [0, height * 0.47, -len / 2],
    'beacon-top': [0, height * 0.55, len * 0.05], 'beacon-bottom': [0, height * 0.12, -len * 0.05],
  };
  const out = {};
  for (const k of Object.keys(est)) out[k] = L[k] || est[k];
  out['landing-left'] = [span * 0.1, height * 0.2, len * 0.12];
  out['landing-right'] = [-span * 0.1, height * 0.2, len * 0.12];
  return out;
}

export class Effects {
  constructor(viewer, traffic) {
    this.viewer = viewer;
    this.traffic = traffic;
    this.bb = viewer.scene.primitives.add(new Cesium.BillboardCollection({ scene: viewer.scene }));
    this.night = 0;                 // 0 day .. 1 night (set by app.js in real day/night mode)
    this.on = new Set();
    this._m = new Matrix4();
    this._r = new Matrix3();
    this._p = new Cartesian3();
    this._c = new Cartographic();
    viewer.scene.preUpdate.addEventListener(() => this.update());
  }

  /** Aircraft got its 3D model. */
  attach(s) {
    const m = s.model || {};
    const sc = m.scale || 1;
    const len = (m.length || 38) , span = (m.span || len * 0.92), height = m.height || len * 0.3;
    s.fx = { lights: [], gearT: s.gearT ?? (this.gearWanted(s) ? 0 : 1) };
    const layout = lightLayout(m, len, span, height);
    for (const [name, p] of Object.entries(layout)) {
      const kind = name.split('-')[0];
      const color = kind === 'nav' ? (name.endsWith('left') ? RED : name.endsWith('right') ? GREEN : WHITE)
        : kind === 'beacon' ? RED : kind === 'landing' ? LANDING : WHITE;
      const size = kind === 'strobe' ? 46 : kind === 'landing' ? 40 : kind === 'beacon' ? 30 : 20;
      const b = this.bb.add({
        image: GLOW, color, width: size, height: size, show: false,
        eyeOffset: new Cartesian3(0, 0, -1.5),          // keep the glow in front of the wing surface
        scaleByDistance: new NearFarScalar(150, 1, 25000, 0.25),
        translucencyByDistance: new NearFarScalar(20000, 1, 60000, 0),
      });
      s.fx.lights.push({ b, kind, name, local: [p[0] * sc, p[1] * sc, p[2] * sc], color, size,
                         phase: (s.cs.charCodeAt(0) % 7) * 0.13 });
    }
    // gear node transform (only for models that have a separated gear part)
    if (m.gear && s.entity.model) {
      const top = m.gear.top;
      const trsDown = new TranslationRotationScale();
      const trsUp = new TranslationRotationScale();
      const nodes = {
        gear_down: new CallbackProperty(() => {
          const t = s.fx?.gearT ?? 0;
          trsDown.translation = new Cartesian3(0, t * top, 0);
          const k = t >= 0.98 ? 0.001 : 1;
          trsDown.scale = new Cartesian3(k, Math.max(0.001, 1 - t), k);
          return trsDown;
        }, false),
      };
      if (m.gear.up) nodes.gear_up = new CallbackProperty(() => {
        const k = (s.fx?.gearT ?? 0) >= 0.98 ? 1 : 0.001;
        trsUp.scale = new Cartesian3(k, k, k);
        return trsUp;
      }, false);
      s.entity.model.nodeTransformations = nodes;
    }
    this.on.add(s);
  }

  detach(s) {
    if (!s.fx) return;
    s.gearT = s.fx.gearT;
    for (const l of s.fx.lights) this.bb.remove(l.b);
    s.fx = null;
    this.on.delete(s);
  }

  /** Height above ground (m), from the loaded terrain; null if unknown. */
  agl(s, lat, lon, alt) {
    let h = this.viewer.scene.globe.show
      ? this.viewer.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat, 0, this._c)) : undefined;
    if (h === undefined) h = this.traffic.floorAt(s, lat, lon) ?? undefined;   // path samples (Google 3D too)
    return h === undefined ? null : alt + (s.geoid || 0) - h;
  }

  gearWanted(s) {
    if (s.onGround) return true;
    const [lat, lon, alt] = this.traffic.state(s, this.traffic.now());
    const agl = this.agl(s, lat, lon, alt);
    const a = agl ?? alt;                                   // no terrain loaded: assume sea level
    const vsFpm = s.vs * 196.85;
    if (a < 500 * FT) return true;                          // just airborne / short final
    if (a < 1800 * FT && vsFpm < 300) return true;          // approach (descending or level)
    return false;
  }

  update() {
    if (!this.on.size) return;
    const now = performance.now() / 1000;
    const dt = Math.min(0.2, now - (this._last || now));
    this._last = now;
    const time = this.viewer.clock.currentTime;
    const glow = 0.55 + 0.45 * this.night;                  // lights read stronger at night
    for (const s of this.on) {
      const fx = s.fx;
      if (!fx) continue;
      // gear: re-evaluate twice a second, animate continuously
      if (!fx.next || now > fx.next) { fx.want = this.gearWanted(s); fx.next = now + 0.5; }
      const target = fx.want ? 0 : 1;
      if (fx.gearT !== target) {
        const step = dt / GEAR_TIME;
        fx.gearT = target > fx.gearT ? Math.min(target, fx.gearT + step) : Math.max(target, fx.gearT - step);
      }

      // light states
      const airborne = !s.onGround;
      const altFt = s.alt / FT;
      const moving = airborne || s.gs > 1;
      const rolling = s.onGround && s.gs > 40;
      const strobeOn = airborne || rolling;
      const landOn = (airborne && altFt < 10000) || rolling;
      const strobeFlash = ((now + fx.lights[0].phase) % 1.2) < 0.05 || (((now + fx.lights[0].phase) % 1.2) > 0.14 && ((now + fx.lights[0].phase) % 1.2) < 0.19);
      const beaconCycle = (now + fx.lights[0].phase * 2) % 1.0;

      // model matrix (ground aircraft are drawn clamped to terrain: use the terrain height)
      const pos = s.entity.position.getValue(time, this._p);
      const q = s.entity.orientation.getValue(time);
      if (!pos || !q) continue;
      if (s.onGround) {
        // the same surface height Cesium clamps the model to (terrain, or Google's 3D tiles when the globe
        // is hidden), refreshed 4x a second; the reported altitude can be metres off on the ground
        const c = Cartographic.fromCartesian(pos, undefined, this._c);
        if (!fx.hNext || now > fx.hNext) {
          fx.hNext = now + 0.25;
          const sc = this.viewer.scene;
          const h = sc.globe.show ? sc.globe.getHeight(c) : sc.getHeight(c, Cesium.HeightReference.CLAMP_TO_GROUND);
          if (h !== undefined && Number.isFinite(h)) fx.hGround = h;
        }
        if (fx.hGround !== undefined) { c.height = fx.hGround; Cartographic.toCartesian(c, undefined, pos); }
      } else fx.hGround = undefined;
      Matrix4.fromRotationTranslation(Matrix3.fromQuaternion(q, this._r), pos, this._m);

      for (const l of fx.lights) {
        let show = false, alpha = 1;
        if (l.kind === 'nav') show = true;
        else if (l.kind === 'strobe') show = strobeOn && strobeFlash;
        else if (l.kind === 'beacon') {
          const ph = l.name.endsWith('top') ? beaconCycle : (beaconCycle + 0.5) % 1;
          show = moving && ph < 0.14;
        } else if (l.kind === 'landing') show = landOn;
        l.b.show = show;
        if (!show) continue;
        // glTF (x left, y up, z nose) -> Cesium model frame (x nose, y left, z up)
        // (new objects each frame: Billboard setters ignore a mutated copy of their own value)
        const p = l.local;
        l.b.position = Matrix4.multiplyByPoint(this._m, new Cartesian3(p[2], p[0], p[1]), new Cartesian3());
        const a = alpha * glow;
        if (l.a !== a) { l.b.color = Color.fromAlpha(l.color, a); l.a = a; }
      }
    }
  }
}
