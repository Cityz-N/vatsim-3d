// Pre-loading so long camera trips look good:
//  - warmWorld(): once per visit, the low-detail imagery of the whole Earth (zoom 0-4, ~340 tiles) goes
//    into the browser's HTTP cache, so the zoomed-out globe is always sharp;
//  - prefetchArea(lon, lat): when a flight starts, the destination's imagery + terrain at every detail level
//    (and its building / light tiles) download during the trip, so the descent lands on a ready scene.
// Requests are low priority and limited in number, so they never slow down what is on screen.
import { loadTile as loadTerrainTile } from './terrain.js?v=a8ca33e91e';

const ESRI = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
let tilesUrl = null;                         // OpenFreeMap tile template (set from buildings)
export function setVectorTilesUrl(u) { tilesUrl = u; }

const seen = new Set();
const queue = [];
let active = 0;
const MAX_ACTIVE = 4;

function pump() {
  while (active < MAX_ACTIVE && queue.length) {
    const job = queue.shift();
    active++;
    job().catch(() => {}).finally(() => { active--; pump(); });
  }
}
function get(url, list = queue) {
  if (seen.has(url)) return;
  seen.add(url);
  list.push(() => fetch(url, { priority: 'low', mode: 'cors', credentials: 'omit' }).then(r => r.blob()));
  if (list === queue) pump();
}
function terrain(z, x, y, list = queue) {
  const k = `t${z}/${x}/${y}`;
  if (seen.has(k)) return;
  seen.add(k);
  list.push(() => loadTerrainTile(z, x, y));       // fills the decoded terrain cache directly
  if (list === queue) pump();
}

const tileXY = (lon, lat, z) => {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)];
};

/** Whole-Earth imagery at zoom 0-4, once (skipped on the Low performance mode by the caller). */
export function warmWorld() {
  for (let z = 0; z <= 4; z++) {
    const n = 2 ** z;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) get(ESRI(z, x, y));
  }
}

/** Destination area: imagery z5-16 and terrain z5-14 around the point, plus vector tiles z12-14. */
export function prefetchArea(lon, lat) {
  // destination jobs go to the FRONT of the queue (ahead of any world warm-up), in descent order:
  // coarse levels first, since the camera passes through them first
  const list = [];
  for (let z = 5; z <= 16; z++) {
    const [cx, cy] = tileXY(lon, lat, z);
    const r = z >= 13 ? 2 : 1;                 // a wider patch where the final view needs detail
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      get(ESRI(z, cx + dx, cy + dy), list);
      if (z <= 14) terrain(z, cx + dx, cy + dy, list);
    }
  }
  if (tilesUrl) {
    for (const z of [12, 13, 14]) {
      const [cx, cy] = tileXY(lon, lat, z);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        get(tilesUrl.replace('{z}', z).replace('{x}', cx + dx).replace('{y}', cy + dy), list);
      }
    }
  }
  queue.unshift(...list);
  pump();
}
