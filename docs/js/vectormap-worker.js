// Draws map tiles from OpenFreeMap vector tiles (OpenMapTiles schema) off the main thread.
// Message in: { id, z, x, y, size, theme, url }  ->  out: { id, bitmap } (ImageBitmap, transferred).
// Zooms above 14 (the deepest vector level) draw a zoomed-in part of the z14 tile, so lines stay sharp.

const td = new TextDecoder();
const zz = n => (n % 2 ? -(n + 1) / 2 : n / 2);

function varint(s) {
  let r = 0, m = 1, b;
  do { b = s.b[s.p++]; r += (b & 0x7f) * m; m *= 128; } while (b & 0x80);
  return r;
}
function bytes(s) { const n = varint(s); const v = s.b.subarray(s.p, s.p + n); s.p += n; return v; }
function skip(s, wt) {
  if (wt === 0) varint(s); else if (wt === 1) s.p += 8; else if (wt === 2) s.p += varint(s); else if (wt === 5) s.p += 4;
  else throw new Error('wire type ' + wt);
}
function packed(b) { const s = { b, p: 0 }, o = []; while (s.p < b.length) o.push(varint(s)); return o; }
function value(b) {
  const s = { b, p: 0 };
  let v = null;
  while (s.p < b.length) {
    const t = varint(s), f = t >> 3;
    if (f === 1) v = td.decode(bytes(s));
    else if (f === 2) { v = new DataView(b.buffer, b.byteOffset + s.p, 4).getFloat32(0, true); s.p += 4; }
    else if (f === 3) { v = new DataView(b.buffer, b.byteOffset + s.p, 8).getFloat64(0, true); s.p += 8; }
    else if (f === 4 || f === 5) v = varint(s);
    else if (f === 6) v = zz(varint(s));
    else if (f === 7) v = !!varint(s);
    else skip(s, t & 7);
  }
  return v;
}

const LAYERS = new Set(['water', 'waterway', 'landcover', 'landuse', 'boundary', 'transportation', 'aeroway', 'aerodrome_label', 'building']);

/** -> { layerName: { extent, feats: [{ type, props, geom }] } } (geometry kept as raw commands) */
function decode(buf) {
  const s = { b: buf, p: 0 }, out = {};
  while (s.p < buf.length) {
    const t = varint(s);
    if (t >> 3 !== 3 || (t & 7) !== 2) { skip(s, t & 7); continue; }
    const lb = bytes(s), L = { b: lb, p: 0 };
    let name = '', extent = 4096;
    const keys = [], vals = [], raw = [];
    while (L.p < lb.length) {
      const lt = varint(L), f = lt >> 3;
      if (f === 1) name = td.decode(bytes(L));
      else if (f === 2) raw.push(bytes(L));
      else if (f === 3) keys.push(td.decode(bytes(L)));
      else if (f === 4) vals.push(value(bytes(L)));
      else if (f === 5) extent = varint(L);
      else skip(L, lt & 7);
    }
    if (!LAYERS.has(name)) continue;
    const feats = [];
    for (const fb of raw) {
      const F = { b: fb, p: 0 };
      let tags = [], type = 0, geom = null;
      while (F.p < fb.length) {
        const ft = varint(F), f = ft >> 3;
        if (f === 2) tags = packed(bytes(F));
        else if (f === 3) type = varint(F);
        else if (f === 4) geom = packed(bytes(F));
        else skip(F, ft & 7);
      }
      if (!geom) continue;
      const props = {};
      for (let i = 0; i < tags.length; i += 2) props[keys[tags[i]]] = vals[tags[i + 1]];
      feats.push({ type, props, geom });
    }
    out[name] = { extent, feats };
  }
  return out;
}

// ------------------------------------------------------------ styles
const STYLE = {
  light: {
    land: '#eef1f4', water: '#b9d2e4', coast: '#86a9c6', river: '#9fc1da',
    wood: '#dde8da', grass: '#e5ecdf', ice: '#f8fbfd', sand: '#efe9da', urban: '#e5e7eb',
    border: '#7d889b', state: '#b2bac6',
    motorway: '#d9a35f', trunk: '#dcb57c', major: '#c3c9d2', minor: '#d4d8de', rail: '#a8afba',
    aerodrome: '#e2e6ec', apron: '#cdd3db', taxiway: '#a9b2bf', runway: '#566070',
    mark: '#ffffff', taxiline: '#d6a526', bldg: '#d9dde3', bldgLine: '#b4bcc7', label: '#3b4556', halo: 'rgba(255,255,255,0.85)',
  },
  dark: {
    land: '#19212c', water: '#0d1520', coast: '#304b68', river: '#1b2d42',
    wood: '#1b2925', grass: '#1d2827', ice: '#26303d', sand: '#252722', urban: '#1f2631',
    border: '#5d6c85', state: '#36424f',
    motorway: '#8b6b3e', trunk: '#6d5a3c', major: '#384354', minor: '#2b3441', rail: '#3d4757',
    aerodrome: '#202934', apron: '#2b3543', taxiway: '#3e4a5b', runway: '#5a6576',
    mark: '#dfe4ec', taxiline: '#ae8a2c', bldg: '#252e3a', bldgLine: '#3a4657', label: '#c8d1de', halo: 'rgba(10,15,22,0.85)',
  },
};

function path(ctx, g, closed, T) {
  const { s, ox, oy } = T;
  let x = 0, y = 0;
  ctx.beginPath();
  for (let i = 0; i < g.length;) {
    const c = g[i++], cmd = c & 7, n = c >> 3;
    if (cmd === 1 || cmd === 2) {
      for (let k = 0; k < n; k++) {
        x += zz(g[i++]); y += zz(g[i++]);
        const px = x * s + ox, py = y * s + oy;
        if (cmd === 1) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
    } else if (cmd === 7 && closed) ctx.closePath();
  }
}
function fill(ctx, layer, T, pick) {
  if (!layer) return;
  for (const f of layer.feats) {
    if (f.type !== 3) continue;
    const col = pick(f.props);
    if (!col) continue;
    ctx.fillStyle = col;
    path(ctx, f.geom, true, T);
    ctx.fill();
  }
}
function stroke(ctx, layer, T, pick, types = [2]) {
  if (!layer) return;
  for (const f of layer.feats) {
    if (!types.includes(f.type)) continue;
    const st = pick(f.props);
    if (!st) continue;
    ctx.strokeStyle = st[0];
    ctx.lineWidth = st[1];
    ctx.setLineDash(st[2] || []);
    path(ctx, f.geom, f.type === 3, T);
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

const cache = new Map();             // "z/x/y" -> Promise<decoded tile | null>
function source(url, z, x, y) {
  const k = z + '/' + x + '/' + y;
  let p = cache.get(k);
  if (p) { cache.delete(k); cache.set(k, p); return p; }
  p = fetch(url.replace('{z}', z).replace('{x}', x).replace('{y}', y), { mode: 'cors', credentials: 'omit' })
    .then(r => (r.ok ? r.arrayBuffer() : null))
    .then(b => (b && b.byteLength ? decode(new Uint8Array(b)) : {}))
    .catch(() => { cache.delete(k); return null; });
  cache.set(k, p);
  if (cache.size > 96) cache.delete(cache.keys().next().value);
  return p;
}

async function draw({ z, x, y, size, theme, url }) {
  const S = STYLE[theme] || STYLE.light;
  const sz = Math.min(z, 14), d = 2 ** (z - sz);
  const px = Math.floor(x / d), py = Math.floor(y / d);
  const tile = await source(url, sz, px, py);
  const cv = new OffscreenCanvas(size, size), ctx = cv.getContext('2d');
  // Cesium uploads ImageBitmaps without flipping them (unlike images), so draw the tile upside down
  ctx.translate(0, size);
  ctx.scale(1, -1);
  ctx.fillStyle = S.land;
  ctx.fillRect(0, 0, size, size);
  if (!tile) return cv.transferToImageBitmap();
  const ext = (tile.water || tile.landcover || tile.transportation || { extent: 4096 }).extent;
  const T = { s: size * d / ext, ox: -(x - px * d) * size, oy: -(y - py * d) * size };
  // metres per pixel at this tile's latitude (for runway / road widths in metres)
  const n = 2 ** z, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / n)));
  const mpp = 40075016.7 * Math.cos(lat) / n / size;
  const m = (metres, min) => Math.max(min, metres / mpp);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  fill(ctx, tile.landcover, T, p => (
    p.class === 'wood' || p.class === 'forest' ? S.wood
    : p.class === 'grass' || p.class === 'farmland' ? (z >= 9 ? S.grass : null)
    : p.class === 'ice' || p.class === 'glacier' ? S.ice
    : p.class === 'sand' ? S.sand : null));
  if (z >= 8) fill(ctx, tile.landuse, T, p => (['residential', 'commercial', 'industrial', 'retail'].includes(p.class) ? S.urban : null));
  if (z >= 9) fill(ctx, tile.aeroway, T, p => (p.class === 'aerodrome' ? S.aerodrome : null));
  // water, with a darker coastline / shore line
  fill(ctx, tile.water, T, () => S.water);
  if (z >= 2) stroke(ctx, tile.water, T, () => [S.coast, z >= 10 ? 1.2 : 0.8], [3]);
  if (z >= 8) stroke(ctx, tile.waterway, T, p => (p.class === 'river' ? [S.river, z >= 12 ? 2 : 1]
                                               : z >= 12 ? [S.river, 1] : null));
  // airport surfaces
  if (z >= 11) {
    fill(ctx, tile.aeroway, T, p => (p.class === 'apron' ? S.apron : p.class === 'taxiway' ? S.taxiway
                                    : p.class === 'runway' ? S.runway : p.class === 'helipad' ? S.taxiway : null));
  }
  // building footprints (terminals, hangars, towns) when close
  if (z >= 14) {
    fill(ctx, tile.building, T, () => S.bldg);
    stroke(ctx, tile.building, T, () => [S.bldgLine, 0.8], [3]);
  }
  // borders
  stroke(ctx, tile.boundary, T, p => {
    if (p.maritime) return null;
    if (p.admin_level === 2) return [S.border, z >= 6 ? 1.4 : 1, p.disputed ? [4, 4] : null];
    if (p.admin_level === 4 && z >= 5) return [S.state, 0.8, [5, 4]];
    return null;
  });
  // roads, thin to thick
  const ROADS = [['minor', 13], ['service', 15], ['tertiary', 11], ['secondary', 10], ['primary', 8], ['trunk', 6], ['motorway', 5]];
  for (const [cls, minZ] of ROADS) {
    if (z < minZ) continue;
    const col = cls === 'motorway' ? S.motorway : cls === 'trunk' ? S.trunk : ['primary', 'secondary'].includes(cls) ? S.major : S.minor;
    const w = { motorway: 2, trunk: 1.7, primary: 1.5, secondary: 1.2, tertiary: 1, minor: 0.8, service: 0.6 }[cls];
    const widen = z >= 13 ? 1 + (z - 13) * 0.6 : 1;
    stroke(ctx, tile.transportation, T, p => (p.class === cls && !p.brunnel_tunnel && p.brunnel !== 'tunnel' ? [col, w * widen] : null));
  }
  if (z >= 10) stroke(ctx, tile.transportation, T, p => (p.class === 'rail' && p.brunnel !== 'tunnel' ? [S.rail, 0.8, z >= 13 ? [6, 4] : null] : null));
  // runways and taxiways as lines (real widths in metres), with markings when close
  if (z >= 9) {
    stroke(ctx, tile.aeroway, T, p => (p.class === 'taxiway' && z >= 12 ? [S.taxiway, m(20, 1)] : null));
    stroke(ctx, tile.aeroway, T, p => (p.class === 'runway' ? [S.runway, m(45, z >= 12 ? 2 : 1.5)] : null));
    if (z >= 15) stroke(ctx, tile.aeroway, T, p => (p.class === 'taxiway' ? [S.taxiline, 1] : null));
    if (z >= 14) stroke(ctx, tile.aeroway, T, p => (p.class === 'runway' ? [S.mark, Math.max(1, m(0.9, 1)), [m(36, 4), m(24, 3)]] : null));
  }
  // airport names (IATA / ICAO) from z10
  if (z >= 10 && tile.aerodrome_label) {
    ctx.font = `600 ${z >= 13 ? 15 : 13}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    for (const f of tile.aerodrome_label.feats) {
      if (f.type !== 1 || f.geom.length < 3) continue;
      const txt = f.props.icao || f.props.iata;
      if (!txt) continue;
      const lx = zz(f.geom[1]) * T.s + T.ox, ly = zz(f.geom[2]) * T.s + T.oy;
      if (lx < -40 || ly < -20 || lx > size + 40 || ly > size + 20) continue;
      ctx.strokeStyle = S.halo; ctx.strokeText(txt, lx, ly);
      ctx.fillStyle = S.label; ctx.fillText(txt, lx, ly);
    }
  }
  return cv.transferToImageBitmap();
}

self.onmessage = async e => {
  const { id } = e.data;
  try {
    const bitmap = await draw(e.data);
    self.postMessage({ id, bitmap }, [bitmap]);
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
