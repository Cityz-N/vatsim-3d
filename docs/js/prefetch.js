// Pre-loading so long camera trips land on a ready scene: prefetchArea(lon, lat) is called when a camera
// flight starts, and the destination's terrain and vector map tiles download during the trip (coarse
// levels first, since the camera passes through them first). Requests are low priority and limited in
// number, so they never slow down what is on screen.
import { loadTile as loadTerrainTile } from './terrain.js?v=e4710fd469';

let tilesUrl = null;                         // OpenFreeMap tile template (set by the map / lights)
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
function get(url, list) {
  if (seen.has(url)) return;
  seen.add(url);
  list.push(() => fetch(url, { priority: 'low', mode: 'cors', credentials: 'omit' }).then(r => r.blob()));
}
function terrain(z, x, y, list) {
  const k = `t${z}/${x}/${y}`;
  if (seen.has(k)) return;
  seen.add(k);
  list.push(() => loadTerrainTile(z, x, y));       // fills the decoded terrain cache directly
}

const tileXY = (lon, lat, z) => {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)];
};

/** Destination area: terrain z6-13 and vector map tiles z6-14 around the point. */
export function prefetchArea(lon, lat) {
  const list = [];
  for (let z = 6; z <= 14; z++) {
    const [cx, cy] = tileXY(lon, lat, z);
    const r = z >= 12 ? 1 : 0;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (z <= 13) terrain(z, cx + dx, cy + dy, list);
      if (tilesUrl) get(tilesUrl.replace('{z}', z).replace('{x}', cx + dx).replace('{y}', cy + dy), list);
    }
  }
  queue.unshift(...list);
  pump();
}
