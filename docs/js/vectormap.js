// The free view's map: drawn from OpenFreeMap vector tiles (OpenStreetMap data, no key) instead of
// satellite photos. Coastlines, borders, roads and airports (aprons, taxiways, runways with real widths)
// are drawn as lines and flat fills in a background worker, so the main thread only uploads the result.
// Light and dark styles follow the page theme.
import { setVectorTilesUrl } from './prefetch.js?v=e4710fd469';

const TILEJSON = 'https://tiles.openfreemap.org/planet';
const SIZE = 512;                          // pixels per tile (one vector tile per map tile)
const MAX_PENDING = 8;                     // Cesium asks again next frame when we say "busy"

export const MAP_BG = { light: '#eef1f4', dark: '#19212c' };
export const MAP_WATER = { light: '#b9d2e4', dark: '#0d1520' };

let urlPromise = null;
function tileUrl() {
  urlPromise ??= fetch(TILEJSON).then(r => r.json()).then(j => { setVectorTilesUrl(j.tiles[0]); return j.tiles[0]; });
  return urlPromise;
}

// a small pool of workers shared by every provider (a theme change makes a new provider)
let workers = null, nextId = 1, rr = 0;
const waiting = new Map();
function pool() {
  if (workers) return workers;
  // keep the cache-busting ?v= of this module for the worker (GitHub Pages caches files for minutes)
  const src = new URL('./vectormap-worker.js' + new URL(import.meta.url).search, import.meta.url);
  const n = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 3)));
  workers = Array.from({ length: n }, () => {
    const w = new Worker(src);
    w.onmessage = e => {
      const job = waiting.get(e.data.id);
      if (!job) return;
      waiting.delete(e.data.id);
      if (e.data.bitmap) job.resolve(e.data.bitmap); else job.reject(new Error(e.data.error));
    };
    return w;
  });
  return workers;
}

/** One flat colour over the whole globe (lighting tints). Built from raw pixels: no canvas, no SVG
 *  (Cesium can't decode SVG data URIs into imagery). */
export class SolidColorProvider {
  constructor(hex) {
    const c = Cesium.Color.fromCssColorString(hex);
    const px = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < 16; i++) px.set([c.red * 255, c.green * 255, c.blue * 255, 255], i * 4);
    this.bitmap = createImageBitmap(new ImageData(px, 4, 4));
    this.tilingScheme = new Cesium.WebMercatorTilingScheme();
    this.rectangle = this.tilingScheme.rectangle;
    this.tileWidth = this.tileHeight = 4;
    this.minimumLevel = this.maximumLevel = 0;
    this.tileDiscardPolicy = undefined;
    this.errorEvent = new Cesium.Event();
    this.credit = undefined;
    this.hasAlphaChannel = false;
    this.proxy = undefined;
    this.ready = true;
    this.readyPromise = Promise.resolve(true);
  }
  getTileCredits() { return undefined; }
  pickFeatures() { return undefined; }
  requestImage() { return this.bitmap; }
}

export class VectorMapProvider {
  constructor(theme = 'light') {
    this.theme = theme;
    this.tilingScheme = new Cesium.WebMercatorTilingScheme();
    this.rectangle = this.tilingScheme.rectangle;
    this.tileWidth = this.tileHeight = SIZE;
    this.minimumLevel = 0;
    this.maximumLevel = 18;
    this.tileDiscardPolicy = undefined;
    this.errorEvent = new Cesium.Event();
    this.credit = new Cesium.Credit('Map: OpenFreeMap © OpenMapTiles © OpenStreetMap contributors');
    this.hasAlphaChannel = false;
    this.proxy = undefined;
    this.ready = true;
    this.readyPromise = Promise.resolve(true);
    this.pending = 0;
    tileUrl().catch(e => console.warn('vector map', e));
  }

  getTileCredits() { return undefined; }
  pickFeatures() { return undefined; }

  requestImage(x, y, level) {
    if (this.pending >= MAX_PENDING) return undefined;          // throttled: Cesium retries later
    this.pending++;
    const done = () => { this.pending--; };
    return tileUrl().then(url => new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      const ws = pool();
      ws[rr++ % ws.length].postMessage({ id, z: level, x, y, size: SIZE, theme: this.theme, url });
    })).finally(done);
  }
}
