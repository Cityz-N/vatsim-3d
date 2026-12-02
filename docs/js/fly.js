// Cinematic camera flights between places: zoom out to a top-down view, travel along the great circle
// (accelerating, then slowing down), zoom back in to the final view. Replaces Cesium's flyTo, whose path
// swings the camera around on long trips.

import { prefetchArea } from './prefetch.js?v=ed4890ec12';

const { Cartesian3, Cartographic, Math: CMath } = Cesium;
const R = 6371008.8;

const clamp01 = v => Math.max(0, Math.min(1, v));
const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;           // in-out cubic
const smooth = (a, b, t) => ease(clamp01((t - a) / (b - a)));
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => a + CMath.negativePiToPi(b - a) * t;

/** Great-circle interpolation between two cartographics (radians), f in 0..1. */
function slerp(a, b, f) {
  const toV = c => [Math.cos(c.latitude) * Math.cos(c.longitude), Math.cos(c.latitude) * Math.sin(c.longitude), Math.sin(c.latitude)];
  const p = toV(a), q = toV(b);
  const dot = Math.max(-1, Math.min(1, p[0] * q[0] + p[1] * q[1] + p[2] * q[2]));
  const w = Math.acos(dot);
  if (w < 1e-9) return { lat: a.latitude, lon: a.longitude, ang: 0 };
  const s = Math.sin(w), k1 = Math.sin((1 - f) * w) / s, k2 = Math.sin(f * w) / s;
  const v = [k1 * p[0] + k2 * q[0], k1 * p[1] + k2 * q[1], k1 * p[2] + k2 * q[2]];
  return { lat: Math.atan2(v[2], Math.hypot(v[0], v[1])), lon: Math.atan2(v[1], v[0]), ang: w };
}

function bearing(a, b) {
  const dLon = b.longitude - a.longitude;
  const y = Math.sin(dLon) * Math.cos(b.latitude);
  const x = Math.cos(a.latitude) * Math.sin(b.latitude) - Math.sin(a.latitude) * Math.cos(b.latitude) * Math.cos(dLon);
  return Math.atan2(y, x);
}

/** Camera position (cartographic) that looks at `center` from heading/pitch (radians) at `range` metres. */
function viewpoint(center, heading, pitch, range) {
  const enu = Cesium.Transforms.eastNorthUpToFixedFrame(center);
  // direction the camera looks along, in east-north-up
  const d = new Cartesian3(Math.sin(heading) * Math.cos(pitch), Math.cos(heading) * Math.cos(pitch), Math.sin(pitch));
  const local = Cartesian3.multiplyByScalar(d, -range, new Cartesian3());
  const world = Cesium.Matrix4.multiplyByPoint(enu, local, new Cartesian3());
  return Cartographic.fromCartesian(world);
}

let active = null;

/**
 * Fly to look at a (possibly moving) target.
 * @param target   () => Cartesian3 of the point to look at (called every frame)
 * @param heading  final heading (radians), pitch (radians, negative = looking down), range (metres)
 * @returns Promise<boolean> true when it arrived, false if cancelled
 */
export function flyCinematic(viewer, { target, heading, pitch, range }) {
  cancelFlight(viewer);
  const cam = viewer.camera;
  const start = Cartographic.clone(cam.positionCartographic);
  const h0 = Math.max(50, start.height), hd0 = cam.heading, p0 = cam.pitch;
  const end0 = viewpoint(target(), heading, pitch, range);
  const dist = slerp(start, end0, 1).ang * R;                          // metres along the ground
  // long trips: start downloading the destination now, so the descent lands on a ready scene
  if (dist > 20000) {
    const tc = Cartographic.fromCartesian(target());
    prefetchArea(CMath.toDegrees(tc.longitude), CMath.toDegrees(tc.latitude));
  }
  const h1 = Math.max(50, end0.height);
  // how high to go: enough to see both ends; capped so the other side of the world is ~9,000 km up
  const peak = Math.max(h0, h1, Math.min(9e6, dist * 0.55));
  const duration = Math.min(8, Math.max(1.6, 1.6 + 1.25 * Math.log2(1 + dist / 40000))) * 1000;
  const big = dist > 15000;                                            // short hops skip the top-down phase

  return new Promise(resolve => {
    const t0 = performance.now();
    const stop = done => {
      viewer.scene.preRender.removeEventListener(step);
      viewer.canvas.removeEventListener('pointerdown', userCancel);
      viewer.canvas.removeEventListener('wheel', userCancel);
      if (active?.stop === stop) active = null;
      resolve(done);
    };
    const userCancel = () => stop(false);
    const step = () => {
      const u = clamp01((performance.now() - t0) / duration);
      const end = viewpoint(target(), heading, pitch, range);          // follows a moving aircraft
      // horizontal progress: mostly while high up, accelerating then slowing down
      const f = big ? smooth(0.18, 0.85, u) : ease(u);
      const pos = slerp(start, end, f);
      // height: climb (log scale, feels like a zoom), cruise, descend
      let h;
      if (big) {
        const up = Math.exp(lerp(Math.log(h0), Math.log(peak), smooth(0, 0.4, u)));
        const down = Math.exp(lerp(Math.log(peak), Math.log(Math.max(50, end.height)), smooth(0.6, 1, u)));
        h = u < 0.5 ? up : down;
      } else {
        h = Math.exp(lerp(Math.log(h0), Math.log(Math.max(50, end.height)), ease(u)));
      }
      // orientation: tilt to top-down with north up (a map-like view while travelling), then into the final view
      let hd, p;
      if (big) {
        const toTop = smooth(0, 0.3, u), fromTop = smooth(0.68, 1, u);
        p = u < 0.5 ? lerp(p0, -CMath.PI_OVER_TWO + 0.001, toTop) : lerp(-CMath.PI_OVER_TWO + 0.001, pitch, fromTop);
        hd = u < 0.5 ? lerpAngle(hd0, 0, toTop) : lerpAngle(0, heading, fromTop);
      } else {
        p = lerp(p0, pitch, ease(u));
        hd = lerpAngle(hd0, heading, ease(u));
      }
      // never through the ground (hills / mountains): at least 30 m above the terrain
      const g = viewer.scene.globe.show ? viewer.scene.globe.getHeight(Cartographic.fromRadians(pos.lon, pos.lat)) : undefined;
      let lifted = false;
      if (g !== undefined && h < g + 30) { h = g + 30; lifted = true; }
      const dest = Cartesian3.fromRadians(pos.lon, pos.lat, h);
      // lifted over a hill near the end: re-aim at the target so it still ends up in the middle of the screen
      if (lifted && u > 0.6) {
        const w = big ? smooth(0.68, 1, u) : ease(u);
        const enu = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(dest), new Cesium.Matrix4());
        const d = Cartesian3.normalize(Cesium.Matrix4.multiplyByPointAsVector(enu, Cartesian3.subtract(target(), dest, new Cartesian3()), new Cartesian3()), new Cartesian3());
        hd = lerpAngle(hd, Math.atan2(d.x, d.y), w);
        p = lerp(p, Math.asin(Math.max(-1, Math.min(1, d.z))), w);
      }
      cam.setView({ destination: dest, orientation: { heading: hd, pitch: p, roll: 0 } });
      if (u >= 1) stop(true);
    };
    active = { stop };
    viewer.scene.preRender.addEventListener(step);
    viewer.canvas.addEventListener('pointerdown', userCancel);
    viewer.canvas.addEventListener('wheel', userCancel, { passive: true });
  });
}

export function cancelFlight() {
  if (active) active.stop(false);
}
