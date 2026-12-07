// Live VATSIM pilots, with dead reckoning between the 15 s feed updates.
//
// Rendering is split for busy events:
//  - every aircraft is a bare Entity (position + orientation callbacks, no graphics) so picking,
//    selection and camera tracking keep working, plus one point in a shared PointPrimitiveCollection;
//  - only the nearest aircraft (within modelRangeKm, at most MAX_MODELS, plus the selected one) get
//    model + label graphics attached. The near set is re-evaluated every NEAR_MS.
import { CONFIG } from './config.js?v=38940d8bc5';
import { resolveModel, typeCode } from './models.js?v=38940d8bc5';
import { geoidHeight } from './geoid.js?v=38940d8bc5';
import { groundHeight } from './terrain.js?v=38940d8bc5';

const R = 6371008.8;
const KT = 0.514444;
const FT = 0.3048;
const BLEND_MS = 2500;          // how long a position correction is smeared out
const MAX_EXTRAP_S = 90;        // stop extrapolating stale fixes after this (feed data is 15-55 s old)
const CDN_TTL_MS = 15000;       // data.vatsim.net: Cache-Control max-age=15
const POLL_MARGIN_MS = 300;     // ask this long after the CDN copy expires
const FEED_PERIOD_MS = 15000;   // VATSIM regenerates the feed about every 15 s
const FEED_PUBLISH_MS = 1200;   // allowance between update_timestamp and the file being served
const MAX_MODELS = 250;         // 3D models drawn at once (nearest first)
const NEAR_MS = 700;            // how often the near set is recomputed
const HYSTERESIS = 1.15;        // keep a model until it is 15 % beyond the range
const ATTACH_PER_FRAME = 6;     // new models created per frame (spreads the cost of a big swap)

const { Cartesian3, Color, DistanceDisplayCondition, HeightReference, HeadingPitchRoll, Transforms,
        CallbackProperty, Math: CMath, LabelStyle, VerticalOrigin, Cartesian2 } = Cesium;

const AIR = Color.fromCssColorString('#2f6fd6');
// a JulianDate and the matching Date.now() (a recent anchor, so leap seconds since 1970 don't count)
const EPOCH_MS = Date.now(), EPOCH = Cesium.JulianDate.fromDate(new Date(EPOCH_MS));
const GND = Color.fromCssColorString('#7d8796');
const wrap180 = a => ((a + 540) % 360) - 180;

/** Destination after moving d metres on bearing b (deg). Flat-earth step, fine for < 50 km. */
function move(lat, lon, b, d) {
  const br = b * Math.PI / 180;
  const dLat = (d * Math.cos(br)) / R * 180 / Math.PI;
  const dLon = (d * Math.sin(br)) / (R * Math.cos(lat * Math.PI / 180)) * 180 / Math.PI;
  return [lat + dLat, lon + dLon];
}

/** Dev only: ?feed=dev/xxx.json replays a local file instead of the live feed. */
function feedUrl() {
  const f = new URLSearchParams(location.search).get('feed');
  return f && /^dev\/[\w.-]+\.json$/.test(f) ? f : CONFIG.feedUrl;
}

export class Traffic {
  constructor(viewer, { onUpdate } = {}) {
    this.viewer = viewer;
    this.ac = new Map();        // callsign -> state
    this.onUpdate = onUpdate;
    this.lastFeed = 0;
    this.count = 0;
    this.altOffset = 0;         // metres added to MSL altitudes (geoid, Google-tiles mode)
    this.ground = CONFIG.groundSpeedKt;
    this.pinned = null;         // state that must keep its model (selected / followed)
    this.labelsOn = true;
    this.skew = 0;              // visitor clock minus server clock (ms)
    this.skewSamples = [];
    this.nearCount = 0;

    this.points = viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection());
    this._p = new Cartesian3();
    this.queue = [];
    viewer.scene.preUpdate.addEventListener(() => { this.drainQueue(); this.updatePoints(); });
    setInterval(() => this.updateNear(), NEAR_MS);
  }

  /** How far behind real time (ms) a typical aircraft's last reported position is, right now. */
  positionDelay() {
    return this.recvAt ? this.posAgeAtRecv + (this.now() - this.recvAt) : null;
  }

  /** Server-time "now" (ms): the visitor's clock corrected by the measured skew. */
  now() { return Date.now() - this.skew; }

  /** Server-time ms for a scene time (the viewer clock runs in real time). Everything drawn in one
   *  frame (model, lights, camera) asks with the same time, so they all agree on where the aircraft is;
   *  reading Date.now() in each callback made the aircraft jitter against a camera that moves with it. */
  timeAt(time) {
    if (!time) return this.now();
    return EPOCH_MS + Cesium.JulianDate.secondsDifference(time, EPOCH) * 1000 - this.skew;
  }

  start() {
    const tick = async () => {
      let delay = CONFIG.pollMs;
      try { delay = await this.poll(); } catch (e) { console.warn('feed', e); }
      setTimeout(tick, delay);
    };
    tick();
  }

  /** Fetch the feed. Returns how long to wait before the next poll (ms). */
  async poll() {
    const r = await fetch(feedUrl(), { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const recv = Date.now();
    const data = await r.json();

    // Last-Modified = when the CDN pulled this copy from VATSIM (1 s resolution). The copy expires
    // CDN_TTL_MS later, so the next poll is timed for just after that instead of a free-running
    // timer (saves 0-15 s). recv - lastMod >= clock skew, with equality when the copy is brand new;
    // the minimum over recent polls is the skew estimate.
    const lm = Date.parse(r.headers.get('Last-Modified') || '');
    let delay = CONFIG.pollMs;
    if (lm) {
      this.skewSamples.push(recv - lm - 500);          // -500: mid-point of the 1 s truncation
      if (this.skewSamples.length > 12) this.skewSamples.shift();
      const est = Math.min(...this.skewSamples);
      this.skew = Math.abs(est) < 2000 ? 0 : est;       // ignore sub-2 s noise; fix real offsets
      // Two clocks: the CDN copy can't be refreshed before it expires, and VATSIM regenerates the
      // feed every ~15 s. Aim for the later of the two so each poll lands just after a new feed
      // (otherwise our ~16.9 s cycle drifts against VATSIM's 15 s one and data ages up to 15 s).
      const feedTs = Date.parse(data.general?.update_timestamp) || 0;
      const nextCdn = lm + 1000 + CDN_TTL_MS + POLL_MARGIN_MS;   // +1 s: Last-Modified is truncated
      const nextFeed = feedTs + FEED_PERIOD_MS + FEED_PUBLISH_MS;
      const target = nextFeed > this.now() ? Math.max(nextCdn, nextFeed) : nextCdn;
      delay = target - this.now();
      if (delay < 1000) delay = 1000;                   // copy already stale: retry shortly
      if (delay > CDN_TTL_MS + 3000) delay = CDN_TTL_MS;
    }
    this.lastCopyAge = this.now() - (lm || this.now());

    const now = this.now();
    const seen = new Set();
    for (const p of data.pilots) {
      seen.add(p.callsign);
      this.fix(p, now);
    }
    for (const [cs, s] of this.ac) {
      if (!seen.has(cs)) this.remove(s);
    }
    this.count = data.pilots.length;
    this.lastFeed = Date.parse(data.general.update_timestamp) || now;
    // typical age of pilot positions on arrival (median); the delay vs live audio grows from this
    // value until the next update arrives
    const ages = data.pilots.map(p => now - (Date.parse(p.last_updated) || now)).filter(a => a >= 0).sort((a, b) => a - b);
    if (ages.length) { this.posAgeAtRecv = ages[ages.length >> 1]; this.recvAt = now; }
    this.updateNear();
    this.onUpdate?.(this);
    return delay;
  }

  remove(s) {
    this.effects?.detach(s);
    this.viewer.entities.remove(s.entity);
    this.points.remove(s.point);
    this.ac.delete(s.cs);
    if (this.pinned === s) this.pinned = null;
  }

  /** Predicted [lat, lon, altMetres, heading] at time t (ms), before blending. */
  predict(s, t) {
    const dt = Math.max(0, Math.min(MAX_EXTRAP_S, (t - s.t0) / 1000));
    if (s.onGround && s.gs < 1) return [s.lat, s.lon, s.alt, s.hdg];
    const turn = Math.max(-3, Math.min(3, s.turn));                 // deg/s
    const hdg = s.hdg + turn * dt;
    const [lat, lon] = move(s.lat, s.lon, s.hdg + turn * dt / 2, s.gs * KT * dt);
    const alt = s.alt + Math.max(-40, Math.min(40, s.vs)) * dt;     // m/s
    return [lat, lon, alt, hdg];
  }

  /** Blended display state at time t. */
  state(s, t) {
    const [lat, lon, alt, hdg] = this.predict(s, t);
    const k = Math.max(0, 1 - (t - s.tc) / BLEND_MS);
    return [lat + s.cLat * k, lon + s.cLon * k, alt + s.cAlt * k, hdg + s.cHdg * k];
  }

  fix(p, now) {
    const t0 = Math.min(now, Date.parse(p.last_updated) || now);
    const alt = p.altitude * FT;
    let s = this.ac.get(p.callsign);
    if (!s) {
      s = { cs: p.callsign, cLat: 0, cLon: 0, cAlt: 0, cHdg: 0, tc: 0, turn: 0, vs: 0, near: false };
      Object.assign(s, { lat: p.latitude, lon: p.longitude, alt, hdg: p.heading, gs: p.groundspeed, t0 });
      this.ac.set(p.callsign, s);
      s.onGround = p.groundspeed < this.ground;
      this.create(s);
    } else if (t0 !== s.t0) {
      const [oLat, oLon, oAlt, oHdg] = this.state(s, now);
      const dtFix = (t0 - s.t0) / 1000;
      if (dtFix > 1 && dtFix < 120) {
        s.turn = s.turn * 0.4 + 0.6 * (wrap180(p.heading - s.hdg) / dtFix);
        s.vs = s.vs * 0.4 + 0.6 * ((alt - s.alt) / dtFix);
      }
      Object.assign(s, { lat: p.latitude, lon: p.longitude, alt, hdg: p.heading, gs: p.groundspeed, t0 });
      const [nLat, nLon, nAlt, nHdg] = this.predict(s, now);
      const jump = Math.abs(oLat - nLat) + Math.abs(oLon - nLon) > 0.05;   // > ~5 km: just snap
      s.cLat = jump ? 0 : oLat - nLat;
      s.cLon = jump ? 0 : oLon - nLon;
      s.cAlt = jump ? 0 : oAlt - nAlt;
      s.cHdg = jump ? 0 : wrap180(oHdg - nHdg);
      s.tc = now;
      const ground = p.groundspeed < this.ground;
      if (ground !== s.onGround) { s.onGround = ground; this.setGround(s); }
    }
    // low and descending: sample the ground along the next ~40 s of the path so the dead-reckoned
    // descent can never take the aircraft under the runway, even before the terrain tiles there load
    if (!s.onGround && s.alt < 3500 && s.vs < -0.5 && s.floorT0 !== s.t0) { s.floorT0 = s.t0; this.sampleFloor(s); }
    else if (s.onGround || s.alt >= 3500) s.floor = null;
    s.pilot = p;
    s.geoid = geoidHeight(p.latitude, p.longitude);         // 0 unless the ground is ellipsoid-based
    // destination tracking: remember the first arrival seen; a later amendment to another
    // airport while airborne is treated as a diversion
    const arr = p.flight_plan?.arrival || null;
    if (arr) {
      // changes made on the ground (before departure) are just a new plan, not a diversion
      if (!s.plannedArr || (s.onGround && !s.divertedFrom)) s.plannedArr = arr;
      s.divertedFrom = arr !== s.plannedArr ? s.plannedArr : null;
      s.arr = arr;
    }
    // altitude history for the info-panel sparkline (one point per feed update, ~30 min)
    s.hist = s.hist || [];
    if (!s.hist.length || s.hist[s.hist.length - 1][0] !== t0) {
      s.hist.push([t0, p.altitude]);
      if (s.hist.length > 120) s.hist.shift();
    }
    const type = typeCode(p.flight_plan);
    if (type !== s.type || !s.model) {      // first fix, or flight plan filed/changed
      s.type = type;
      s.model = resolveModel(p.flight_plan, p.callsign);
      if (s.entity.model) {
        this.effects?.detach(s);
        s.entity.model.uri = s.model.uri;
        s.entity.model.scale = s.model.scale;
        this.effects?.attach(s);
      }
    }
  }

  /** Ground heights (same frame as drawn heights) at points along the predicted path: s.floor = [[lat, lon, h]]. */
  async sampleFloor(s) {
    // Always from the free Terrarium tiles at z13 (~19 m, one or two small cached tiles per aircraft):
    // never from Google's tileset (forcing its finest tiles to load worldwide is very slow and costs
    // the visitor's quota) nor from Cesium World Terrain (quota too).
    const pts = [];
    for (let sec = 0; sec <= 60; sec += 5) pts.push(move(s.lat, s.lon, s.hdg, s.gs * KT * sec));
    try {
      const hs = await Promise.all(pts.map(([lat, lon]) => groundHeight(lon, lat, 13)));
      s.floor = pts.map(([lat, lon], i) => [lat, lon, hs[i]]).filter(p => Number.isFinite(p[2]));
    } catch { /* keep the previous samples */ }
  }

  /** Ground height from the nearest path sample to (lat, lon), or null. */
  floorAt(s, lat, lon) {
    const f = s.floor;
    if (!f || !f.length) return null;
    let best = null, bd = Infinity;
    const k = Math.cos(lat * Math.PI / 180);
    for (const [a, b, h] of f) {
      const d = (a - lat) ** 2 + ((b - lon) * k) ** 2;
      if (d < bd) { bd = d; best = h; }
    }
    return bd < 1e-4 ? best : null;                               // within ~1 km
  }

  setGround(s) {
    s.point.color = s.onGround ? GND : AIR;
    if (s.entity.model) {
      const hr = s.onGround ? HeightReference.CLAMP_TO_GROUND : HeightReference.NONE;
      s.entity.model.heightReference = hr;
      s.entity.label.heightReference = hr;
    }
  }

  create(s) {
    const self = this;
    const scratch = new Cartesian3();
    const hpr = new HeadingPitchRoll();
    // terrain height under the aircraft from the loaded tiles, refreshed 4x a second (only aircraft
    // with a model ask), combined with the path samples (which work before/without loaded tiles)
    let gh = null, ghAt = 0;
    const ground = (lat, lon) => {
      const t = performance.now();
      if (t - ghAt > 250) {
        ghAt = t;
        const h = self.viewer.scene.globe.show
          ? self.viewer.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lon, lat)) : undefined;
        gh = h === undefined ? null : h;
      }
      const f = self.floorAt(s, lat, lon);
      return gh === null ? f : f === null ? gh : Math.max(gh, f);
    };
    s.groundAt = ground;
    const position = new CallbackProperty((time, result) => {
      const [lat, lon, alt] = self.state(s, self.timeAt(time));
      let a = alt + self.altOffset + (s.geoid || 0);         // + geoid height on Cesium/Google ground
      // Between updates the descent rate keeps being applied; at touchdown that would push the aircraft
      // tens of metres into the runway until the next update says "on ground". Never below the terrain.
      s.clamped = false;
      if (!s.onGround) {
        const g = s.near ? ground(lat, lon) : self.floorAt(s, lat, lon);
        if (g !== null && a < g + 0.5) { a = g + 0.5; s.clamped = true; }
      }
      // on the ground the model is clamped to terrain; the reported altitude (field elevation) keeps
      // camera targets (follow/chase) at the right height
      return Cartesian3.fromDegrees(lon, lat, a, undefined, result);
    }, false);
    const orientation = new CallbackProperty((time, result) => {
      const [lat, lon, alt, hdg] = self.state(s, self.timeAt(time));
      Cartesian3.fromDegrees(lon, lat, alt, undefined, scratch);
      hpr.heading = CMath.toRadians(hdg - 90);       // model nose is +X; Cesium heading 0 = east
      if (s.onGround || s.clamped) { hpr.pitch = 0; hpr.roll = 0; }      // rolling out / touched down
      else {
        const v = Math.max(30, s.gs * KT);
        hpr.pitch = Math.atan2(Math.max(-25, Math.min(25, s.vs)), v) + CMath.toRadians(2.5);
        const omega = CMath.toRadians(Math.max(-3, Math.min(3, s.turn)));
        hpr.roll = Math.max(-0.5, Math.min(0.5, Math.atan((v * omega) / 9.81)));
      }
      return Transforms.headingPitchRollQuaternion(scratch, hpr, undefined, undefined, result);
    }, false);

    // bare entity: no graphics until it is near the camera
    s.entity = this.viewer.entities.add({ id: s.cs, name: s.cs, position, orientation });
    s.entity.vatsim = s;
    s.point = this.points.add({
      id: s.entity,                        // picking a point returns the entity -> normal selection
      pixelSize: 5,
      color: s.onGround ? GND : AIR,
      outlineColor: Color.WHITE.withAlpha(0.8),
      outlineWidth: 1,
      scaleByDistance: new Cesium.NearFarScalar(2e5, 1.2, 8e6, 0.7),
    });
  }

  /** Attach / detach model + label graphics. */
  setNear(s, on) {
    if (s.near === on) return;
    s.near = on;
    s.point.show = !on;
    if (!on) {
      this.effects?.detach(s);
      s.entity.model = undefined;
      s.entity.label = undefined;
      return;
    }
    const hr = s.onGround ? HeightReference.CLAMP_TO_GROUND : HeightReference.NONE;
    s.entity.model = new Cesium.ModelGraphics({
      uri: s.model?.uri || 'models/fallback/narrow.glb',
      scale: s.model?.scale || 1,
      minimumPixelSize: 28,
      maximumScale: 400,
      heightReference: hr,
    });
    s.entity.label = new Cesium.LabelGraphics({
      show: this.labelsOn,
      text: s.cs,
      font: '600 12px "Segoe UI", sans-serif',
      fillColor: Color.fromCssColorString('#1d2533'),
      showBackground: true,
      backgroundColor: Color.WHITE.withAlpha(0.75),
      backgroundPadding: new Cartesian2(5, 3),
      style: LabelStyle.FILL,
      verticalOrigin: VerticalOrigin.BOTTOM,
      pixelOffset: new Cartesian2(0, -22),
      distanceDisplayCondition: new DistanceDisplayCondition(0, CONFIG.labelRangeKm * 1000),
      disableDepthTestDistance: 2000,
      heightReference: hr,
    });
    this.effects?.attach(s);
  }

  /** Per frame: move the points of aircraft that have no model. Cheap: no Entity machinery. */
  updatePoints() {
    const t = this.now();
    const p = this._p;
    for (const s of this.ac.values()) {
      if (s.near) continue;
      const [lat, lon, alt] = this.state(s, t);
      // ground points get a small lift so terrain doesn't swallow them
      s.point.position = Cartesian3.fromDegrees(lon, lat, alt + this.altOffset + (s.onGround ? 30 : 0), undefined, p);
      s.px = p.x; s.py = p.y; s.pz = p.z;
    }
  }

  /** Pick the aircraft that get 3D models: within range, nearest first, capped. */
  updateNear() {
    const cam = this.viewer.camera.positionWC;
    const range = CONFIG.modelRangeKm * 1000;
    const keep2 = (range * HYSTERESIS) ** 2, add2 = range ** 2;
    const cand = [];
    const t = this.now();
    for (const s of this.ac.values()) {
      if (s.near || s.px === undefined) {            // near ones don't update px; compute now
        const [lat, lon, alt] = this.state(s, t);
        const c = Cartesian3.fromDegrees(lon, lat, alt, undefined, this._p);
        s.px = c.x; s.py = c.y; s.pz = c.z;
      }
      const dx = s.px - cam.x, dy = s.py - cam.y, dz = s.pz - cam.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < (s.near ? keep2 : add2)) cand.push([d2, s]);
    }
    cand.sort((a, b) => a[0] - b[0]);
    const max = this.maxModels || MAX_MODELS;
    const want = new Set(cand.slice(0, max).map(c => c[1]));
    if (this.pinned && this.ac.has(this.pinned.cs)) {
      want.add(this.pinned);
      this.setNear(this.pinned, true);                // never wait for the selected one
    }
    // drop models right away (cheap); add new ones a few per frame, nearest first (no hitches)
    for (const s of this.ac.values()) if (s.near && !want.has(s)) this.setNear(s, false);
    this.queue = cand.slice(0, max).map(c => c[1]).filter(s => !s.near);
    this.nearCount = want.size;
  }

  /** Called every frame: attach a few queued models. */
  drainQueue() {
    if (!this.queue?.length) return;
    let n = ATTACH_PER_FRAME;
    while (n-- > 0 && this.queue.length) {
      const s = this.queue.shift();
      if (this.ac.has(s.cs)) this.setNear(s, true);
    }
  }

  setLabels(on) {
    this.labelsOn = on;
    for (const s of this.ac.values()) if (s.entity.label) s.entity.label.show = on;
  }

  /** Keep this aircraft's model whatever its distance (selected / followed). */
  pin(s) {
    this.pinned = s || null;
    this.updateNear();
  }

  /** Current display values for the info panel. */
  snapshot(s) {
    const [lat, lon, alt, hdg] = this.state(s, this.now());
    return { lat, lon, alt, hdg: (hdg % 360 + 360) % 360, vsFpm: s.onGround ? 0 : s.vs * 196.85 };
  }
}
