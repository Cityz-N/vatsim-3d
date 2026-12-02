// Atmosphere near the ground: a haze layer and a field of cumulus clouds.
//
// Haze: a full-screen post-process. For every pixel it integrates an exponential "height fog" along the
// view ray (dense near the ground, thinning with altitude), using the depth buffer for the distance.
// Sky pixels get the same treatment with a long ray, so just above the horizon the sky turns hazy in
// exactly the colour the distant ground fades to: no hard line between the earth and the sky.
// The colour follows the time of day (pale blue-grey by day, gold / pink at sunset and sunrise, dark
// blue at night) and glows warmer towards the sun.
//
// Clouds: Cesium's CumulusCloud billboards on a grid of cells around the camera, placed by a fixed
// pseudo-random number per cell (so they stay put while you move), brightness by time of day.

const { Cartesian3, Cartographic, Matrix4, Math: CMath } = Cesium;

const HAZE_FS = `
  uniform sampler2D colorTexture;
  uniform sampler2D depthTexture;
  uniform vec3 u_upEC;        // local "up" in eye coordinates
  uniform float u_camH;       // camera height above the ground (m)
  uniform float u_dens;       // haze density at ground level (1/m)
  uniform float u_falloff;    // 1 / scale height (1/m)
  uniform vec3 u_hazeCol;
  uniform vec3 u_sunCol;      // glow towards the sun
  in vec2 v_textureCoordinates;
  void main() {
    vec4 col = texture(colorTexture, v_textureCoordinates);
    // The scene uses a logarithmic depth buffer: decode it straight to eye depth (czm_readDepth turns it
    // back into perspective depth, which has no precision left at these distances).
    float raw = texture(depthTexture, v_textureCoordinates).r;
    bool sky = raw >= 1.0;
    float zEye = pow(2.0, raw * czm_log2FarDepthFromNearPlusOne) - 1.0 + czm_currentFrustum.x;
    // view ray through this pixel (from the near plane: the far plane is too far for float precision)
    vec4 r = czm_inverseProjection * vec4(v_textureCoordinates * 2.0 - 1.0, -1.0, 1.0);
    vec3 dir = normalize(r.xyz / r.w);
    float dist = sky ? 400000.0 : zEye / max(1e-4, -dir.z);
    float k = dot(dir, u_upEC);                         // sine of the ray's elevation
    // optical depth of an exponential layer along the ray
    float base = u_dens * exp(-u_falloff * u_camH);
    float od = abs(k) < 1e-4 ? base * dist
             : base * (1.0 - exp(-u_falloff * k * dist)) / (u_falloff * k);
    float f = 1.0 - exp(-max(od, 0.0));
    if (!sky) f = min(f, 0.96);
    float sunGlow = pow(max(dot(dir, czm_sunDirectionEC), 0.0), 6.0);
    vec3 haze = u_hazeCol + u_sunCol * sunGlow;
    out_FragColor = vec4(mix(col.rgb, haze, f), col.a);
  }`;

export class Haze {
  constructor(viewer) {
    this.viewer = viewer;
    this.u = {
      u_upEC: new Cartesian3(0, 0, 1), u_camH: 0, u_dens: 9e-5, u_falloff: 1 / 1100,
      u_hazeCol: new Cartesian3(0.8, 0.84, 0.9), u_sunCol: new Cartesian3(0.3, 0.25, 0.15),
    };
    const u = this.u;
    this.stage = viewer.scene.postProcessStages.add(new Cesium.PostProcessStage({
      fragmentShader: HAZE_FS,
      uniforms: {
        u_upEC: () => u.u_upEC, u_camH: () => u.u_camH, u_dens: () => u.u_dens, u_falloff: () => u.u_falloff,
        u_hazeCol: () => u.u_hazeCol, u_sunCol: () => u.u_sunCol,
      },
    }));
    viewer.scene.preRender.addEventListener(() => this.frame());
  }

  frame() {
    const sc = this.viewer.scene, cam = this.viewer.camera;
    const c = cam.positionCartographic;
    const g = sc.globe.show ? sc.globe.getHeight(c) : undefined;
    this.u.u_camH = Math.max(0, c.height - (g ?? this._g ?? 0));
    if (g !== undefined) this._g = g;
    this.stage.enabled = c.height < 80000;              // nothing to see from space
    const n = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, new Cartesian3());
    Matrix4.multiplyByPointAsVector(cam.viewMatrix, n, this.u.u_upEC);
    Cartesian3.normalize(this.u.u_upEC, this.u.u_upEC);
  }

  /** Time of day: night 0..1, warm 0..1 (sunset / sunrise glow), dawn true in the morning. */
  setLight(night, warm, dawn) {
    const day = [0.78, 0.83, 0.9];
    const gold = dawn ? [1.0, 0.74, 0.66] : [1.0, 0.68, 0.46];
    const dark = [0.06, 0.055, 0.065];                 // faint sky glow of city lights in the haze
    const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
    const c = mix(mix(day, gold, warm * 0.85), dark, night);
    Cartesian3.fromArray(c, 0, this.u.u_hazeCol);
    const glow = (1 - night) * (0.18 + 0.5 * warm);
    Cartesian3.fromArray(dawn ? [glow, glow * 0.7, glow * 0.55] : [glow, glow * 0.75, glow * 0.4], 0, this.u.u_sunCol);
    this.u.u_dens = 7e-5 * (1 + 0.4 * warm);           // a bit thicker-looking at golden hour
  }
}

// ---------------------------------------------------------------- clouds
const CELL = 6000;                 // m
const RADIUS = 6;                  // cells around the camera (~36 km)
const COVER = 0.32;                // share of cells with a cloud

function rand(i, j, k) {             // stable 0..1 per cell
  const s = Math.sin(i * 127.1 + j * 311.7 + k * 74.7) * 43758.5453;
  return s - Math.floor(s);
}

export class Clouds {
  constructor(viewer) {
    this.viewer = viewer;
    this.col = viewer.scene.primitives.add(new Cesium.CloudCollection({ noiseDetail: 16, noiseOffset: Cartesian3.ZERO }));
    this.cells = new Map();           // "i/j" -> [clouds]
    this.pool = [];                   // hidden clouds, ready for reuse
    this.brightness = 1;
    this._next = 0;
    viewer.scene.preUpdate.addEventListener(() => this.update());
  }

  setLight(night, warm) {
    const b = Math.round(Math.max(0.06, 1 - 0.93 * night - 0.15 * warm) * 50) / 50;
    const w = Math.round(warm * 50) / 50;
    if (b === this.brightness && w === this.warm) return;  // only touch the clouds when it changes
    this.brightness = b;
    this.warm = w;
    for (const list of this.cells.values()) for (const c of list) this.shade(c);
  }

  tint() {
    const w = (this.warm || 0) * 0.6;
    return new Cesium.Color(1, 1 - 0.25 * w, 1 - 0.45 * w, 1);
  }

  shade(c) {
    if (c.brightness !== this.brightness) c.brightness = this.brightness;
    if ('color' in c) c.color = this.tint();
  }

  update() {
    const now = performance.now();
    if (now < this._next) return;
    this._next = now + 700;
    const cam = this.viewer.camera.positionCartographic;
    const show = cam.height < 40000;
    this.col.show = show;
    if (!show) return;
    // cells on a local metric grid (lat/lon scaled to metres)
    const lat = cam.latitude, lon = cam.longitude;
    const mLat = 6371000, mLon = 6371000 * Math.cos(lat);
    const ci = Math.floor(lon * mLon / CELL), cj = Math.floor(lat * mLat / CELL);
    const live = new Set();
    let added = 0;
    for (let dj = -RADIUS; dj <= RADIUS; dj++) for (let di = -RADIUS; di <= RADIUS; di++) {
      if (di * di + dj * dj > RADIUS * RADIUS) continue;
      const i = ci + di, j = cj + dj, key = i + '/' + j;
      live.add(key);
      if (this.cells.has(key)) continue;
      if (added++ > 25) continue;                         // spread the work over a few updates
      const list = [];
      if (rand(i, j, 1) < COVER) {
        const puffs = 1 + Math.floor(rand(i, j, 2) * 3);
        const base = 1400 + rand(i, j, 3) * 1400;          // cloud base, m above sea level
        for (let p = 0; p < puffs; p++) {
          const x = (i + 0.2 + 0.6 * rand(i, j, 10 + p)) * CELL, y = (j + 0.2 + 0.6 * rand(i, j, 20 + p)) * CELL;
          const w = 1200 + rand(i, j, 30 + p) * 2200, h = w * (0.38 + rand(i, j, 40 + p) * 0.2);
          list.push(this.place({
            position: Cartesian3.fromRadians(x / mLon, y / mLat, base + h * 0.5),
            scale: new Cesium.Cartesian2(w, h),
            // the cloud's own size (m), close to the billboard's so it fills it
            maximumSize: new Cartesian3(w * (0.85 + 0.15 * rand(i, j, 50 + p)), h * (0.85 + 0.15 * rand(i, j, 60 + p)), w * 0.6),
            slice: 0.36 + rand(i, j, 80 + p) * 0.2,
          }));
        }
      }
      this.cells.set(key, list);
    }
    for (const [key, list] of this.cells) {
      if (live.has(key)) continue;
      for (const c of list) { c.show = false; this.pool.push(c); }
      this.cells.delete(key);
    }
  }

  /** A cloud with these settings: a hidden one reused if possible. Clouds are never removed from the
   *  collection: Cesium's CloudCollection crashes ("setting '_dirty'") when removed clouds were changed. */
  place(o) {
    const c = this.pool.pop();
    if (!c) return this.col.add({ ...o, brightness: this.brightness, color: this.tint() });
    c.position = o.position; c.scale = o.scale; c.maximumSize = o.maximumSize; c.slice = o.slice;
    c.show = true;
    this.shade(c);
    return c;
  }
}
