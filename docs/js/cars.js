// Night traffic: not car models, just their lights moving along the roads (headlights white when coming
// towards the camera, taillights red when going away). Roads come from the building tiles (OSM via
// OpenFreeMap). Busy roads get many more cars per km than small streets.
import { PERF } from './buildings.js?v=14c09d5229';

const { Cartesian3, Color, NearFarScalar } = Cesium;

// per road class: speed (m/s), cars per km relative weight, lateral offset of the driving lane (m)
const ROAD = {
  motorway:  { v: 31, w: 10,   off: 5.5 },
  trunk:     { v: 25, w: 7,    off: 4.5 },
  primary:   { v: 15, w: 4,    off: 3.2 },
  secondary: { v: 13, w: 2.2,  off: 2.8 },
  tertiary:  { v: 11, w: 1.2,  off: 2.5 },
  minor:     { v: 8,  w: 0.25, off: 2.2 },
};
const HEAD = Color.fromCssColorString('#fff4dc');
const TAIL = Color.fromCssColorString('#ff2a1a');
const HEAD_GLOW = Color.fromCssColorString('#fff4dc').withAlpha(0.3);
const TAIL_GLOW = Color.fromCssColorString('#ff2a1a').withAlpha(0.4);
const RANGE_M = 4500;                       // only roads in tiles this close to the camera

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

export class Cars {
  constructor(viewer, buildings) {
    this.viewer = viewer;
    this.buildings = buildings;
    this.pc = viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection());
    this.cars = [];
    this.lanes = [];             // [{ lane, w }] weighted list near the camera
    this.wTotal = 0;
    this.night = 0;
    this.left = false;
    this._t = performance.now();
    this._refresh = 0;
    viewer.scene.preUpdate.addEventListener(() => this.update());
  }

  setNight(n) { this.night = n; }

  /** Weighted list of lanes in tiles near the camera (refreshed about once a second). */
  refreshLanes() {
    const cam = this.viewer.camera;
    const camWC = cam.positionWC;
    const N = 2 ** 14;
    const list = [];
    let total = 0;
    for (const t of this.buildings.tiles.values()) {
      if (!t.lanes || !t.lanes.length) continue;
      if (!t.laneCentre) {
        const lon = t.cx / N * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * t.cy / N))) * 180 / Math.PI;
        t.laneCentre = Cartesian3.fromDegrees(lon, lat, 0);
      }
      if (Cartesian3.distance(camWC, t.laneCentre) > RANGE_M + 1200) continue;
      for (const lane of t.lanes) {
        const w = (ROAD[lane.cls]?.w || 0) * lane.total;
        if (w > 0) { list.push({ lane, w }); total += w; }
      }
    }
    this.lanes = list;
    this.wTotal = total;
    this.liveLanes = new Set(list.map(l => l.lane));
    const c = cam.positionCartographic;
    this.left = leftHand(Cesium.Math.toDegrees(c.latitude), Cesium.Math.toDegrees(c.longitude));
  }

  pickLane() {
    let r = Math.random() * this.wTotal;
    for (const l of this.lanes) { r -= l.w; if (r <= 0) return l.lane; }
    return this.lanes.length ? this.lanes[this.lanes.length - 1].lane : null;
  }

  spawn(car) {
    const lane = this.pickLane();
    car.lane = lane;
    if (!lane) { car.p.show = false; return; }
    const r = ROAD[lane.cls];
    car.dir = Math.random() < 0.5 ? 1 : -1;
    car.v = r.v * (0.8 + Math.random() * 0.4);
    car.off = r.off * (0.8 + Math.random() * 0.5);
    car.s = Math.random() * lane.total;
    car.si = 0; car.sAt = 0;                                 // segment index + distance at its start
    car.p.show = true;
  }

  update() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._t) / 1000);
    this._t = now;
    const want = this.night > 0.15 ? (PERF.cars || 0) : 0;
    this.pc.show = want > 0;
    if (!want) return;
    if (now > this._refresh) { this.refreshLanes(); this._refresh = now + 1000; }
    if (!this.wTotal) { for (const c of this.cars) c.p.show = false; return; }

    // pool size follows the performance mode
    while (this.cars.length < want) {
      const p = this.pc.add({ pixelSize: 2.2, color: TAIL, scaleByDistance: new NearFarScalar(250, 1.5, 7000, 0.5),
                              translucencyByDistance: new NearFarScalar(3500, 1, RANGE_M + 1500, 0) });
      const car = { p };
      this.spawn(car);
      this.cars.push(car);
    }
    while (this.cars.length > want) this.pc.remove(this.cars.pop().p);

    const camWC = this.viewer.camera.positionWC;
    const side = this.left ? -1 : 1;
    const tmp = new Cartesian3(), dirV = new Cartesian3();
    for (const car of this.cars) {
      const lane = car.lane;
      if (!lane || !this.liveLanes.has(lane)) { this.spawn(car); continue; }
      car.s += car.v * dt * car.dir;
      if (car.s < 0 || car.s > lane.total) { this.spawn(car); continue; }
      // find the segment containing s (cars move a little per frame: walk from the last one)
      while (car.si < lane.seg.length - 1 && car.s > car.sAt + lane.seg[car.si]) { car.sAt += lane.seg[car.si]; car.si++; }
      while (car.si > 0 && car.s < car.sAt) { car.si--; car.sAt -= lane.seg[car.si]; }
      const len = lane.seg[car.si];
      if (!len) continue;
      const k = (car.s - car.sAt) / len;
      const a = lane.P[car.si], b = lane.P[car.si + 1];
      Cartesian3.lerp(a, b, k, tmp);
      // keep to the driving side of the road for this direction
      Cartesian3.multiplyByScalar(lane.right[car.si], car.off * side * car.dir, dirV);
      const pos = Cartesian3.add(tmp, dirV, new Cartesian3());
      car.p.position = pos;
      // white when coming towards the camera, red when going away
      Cartesian3.subtract(b, a, dirV);
      const away = Cartesian3.dot(dirV, Cartesian3.subtract(pos, camWC, tmp)) * car.dir > 0;
      if (away !== car.away) {
        car.away = away;
        car.p.color = away ? TAIL : HEAD;
        car.p.outlineColor = away ? TAIL_GLOW : HEAD_GLOW;   // soft halo so they read among street lights
        car.p.outlineWidth = 1.4;
        car.p.pixelSize = away ? 2.6 : 2.6;
      }
    }
  }
}
