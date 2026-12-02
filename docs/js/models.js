// Aircraft type -> 3D model resolution.
// 1) FlightGear AI model for the type, with the airline's livery when one exists (models/manifest.json)
// 2) otherwise a low-poly family stand-in, scaled to the type's real length.

// family, length (m). Family stand-ins are built at: narrow 38, wide 66, quad 70, regional 32,
// bizjet 21, turboprop 27, ga 8.3
const FAMILY_LEN = { narrow: 38, wide: 66, quad: 70, regional: 32, bizjet: 21, turboprop: 27, ga: 8.3 };
const FAMILY_SPAN = { narrow: 35, wide: 62, quad: 65, regional: 24, bizjet: 19, turboprop: 27, ga: 11 };

const TYPES = {
  // Airbus
  A318: ['narrow', 31.4], A319: ['narrow', 33.8], A320: ['narrow', 37.6], A321: ['narrow', 44.5],
  A19N: ['narrow', 33.8], A20N: ['narrow', 37.6], A21N: ['narrow', 44.5],
  A306: ['wide', 54.1], A30B: ['wide', 53.6], A310: ['wide', 46.7],
  A332: ['wide', 58.8], A333: ['wide', 63.7], A338: ['wide', 58.8], A339: ['wide', 63.7],
  A342: ['quad', 59.4], A343: ['quad', 63.7], A345: ['quad', 67.9], A346: ['quad', 75.4],
  A359: ['wide', 66.8], A35K: ['wide', 73.8], A388: ['quad', 72.7], A400: ['quad', 45.1],
  BCS1: ['narrow', 35.0], BCS3: ['narrow', 38.7],
  // Boeing
  B712: ['regional', 37.8], B721: ['regional', 40.6], B722: ['regional', 46.7],
  B731: ['narrow', 28.6], B732: ['narrow', 30.5], B733: ['narrow', 33.4], B734: ['narrow', 36.4],
  B735: ['narrow', 31.0], B736: ['narrow', 31.2], B737: ['narrow', 33.6], B738: ['narrow', 39.5],
  B739: ['narrow', 42.1], B37M: ['narrow', 35.6], B38M: ['narrow', 39.5], B39M: ['narrow', 42.2],
  B3XM: ['narrow', 43.8], B752: ['narrow', 47.3], B753: ['narrow', 54.4],
  B762: ['wide', 48.5], B763: ['wide', 54.9], B764: ['wide', 61.4],
  B772: ['wide', 63.7], B77L: ['wide', 63.7], B773: ['wide', 73.9], B77W: ['wide', 73.9],
  B778: ['wide', 70.9], B779: ['wide', 76.7],
  B788: ['wide', 56.7], B789: ['wide', 62.8], B78X: ['wide', 68.3],
  B741: ['quad', 70.6], B742: ['quad', 70.6], B743: ['quad', 70.6], B744: ['quad', 70.6],
  B748: ['quad', 76.3], B74S: ['quad', 56.3], B703: ['quad', 46.6], B720: ['quad', 41.5],
  // McDonnell Douglas / Lockheed / others
  MD11: ['wide', 61.6], DC10: ['wide', 55.5], MD81: ['regional', 45.1], MD82: ['regional', 45.1],
  MD83: ['regional', 45.1], MD87: ['regional', 39.8], MD88: ['regional', 45.1], MD90: ['regional', 46.5],
  DC93: ['regional', 36.4], DC95: ['regional', 40.7], DC86: ['quad', 57.1], DC87: ['quad', 57.1],
  L101: ['wide', 54.2], C17: ['quad', 53.0], C5M: ['quad', 75.3], K35R: ['quad', 41.5],
  C130: ['turboprop', 29.8], C30J: ['turboprop', 34.4], IL76: ['quad', 46.6], AN12: ['turboprop', 33.1],
  AN24: ['turboprop', 23.5], AN26: ['turboprop', 23.8], AN124: ['quad', 69.1], AN22: ['turboprop', 57.9],
  T154: ['regional', 47.9], T134: ['regional', 37.1], T204: ['narrow', 46.1], IL62: ['quad', 53.1],
  IL96: ['quad', 55.3], SU95: ['narrow', 29.9], C919: ['narrow', 38.9], ARJ21: ['regional', 33.5],
  // Regional jets
  CRJ1: ['regional', 26.8], CRJ2: ['regional', 26.8], CRJ7: ['regional', 32.5], CRJ9: ['regional', 36.2],
  CRJX: ['regional', 39.1], E135: ['regional', 26.3], E145: ['regional', 29.9], E170: ['narrow', 29.9],
  E75S: ['narrow', 31.7], E75L: ['narrow', 31.7], E175: ['narrow', 31.7], E190: ['narrow', 36.2],
  E195: ['narrow', 38.7], E290: ['narrow', 36.2], E295: ['narrow', 41.5],
  F70: ['regional', 30.9], F100: ['regional', 35.5], B461: ['quad', 26.2], B462: ['quad', 28.6],
  B463: ['quad', 31.0], RJ70: ['quad', 26.2], RJ85: ['quad', 28.6], RJ1H: ['quad', 31.0],
  // Turboprops
  AT43: ['turboprop', 22.7], AT45: ['turboprop', 22.7], AT72: ['turboprop', 27.2], AT75: ['turboprop', 27.2],
  AT76: ['turboprop', 27.2], DH8A: ['turboprop', 22.3], DH8B: ['turboprop', 22.3], DH8C: ['turboprop', 25.7],
  DH8D: ['turboprop', 32.8], F50: ['turboprop', 25.2], SF34: ['turboprop', 19.7], SB20: ['turboprop', 27.3],
  JS41: ['turboprop', 19.3], JS32: ['turboprop', 14.4], B190: ['turboprop', 17.6], D328: ['turboprop', 21.3],
  DHC6: ['turboprop', 15.8], DHC7: ['turboprop', 24.6], C208: ['ga', 11.5], PC12: ['ga', 14.4],
  BE20: ['turboprop', 13.3], B350: ['turboprop', 14.2], BE9L: ['turboprop', 10.8], TBM9: ['ga', 10.7],
  TBM8: ['ga', 10.7], TBM7: ['ga', 10.6], KODI: ['ga', 10.4], C27J: ['turboprop', 22.7],
  // Business jets
  C25A: ['bizjet', 14.4], C25B: ['bizjet', 15.6], C25C: ['bizjet', 16.3], C525: ['bizjet', 12.9],
  C510: ['bizjet', 12.4], C550: ['bizjet', 14.4], C560: ['bizjet', 14.9], C56X: ['bizjet', 15.8],
  C680: ['bizjet', 19.4], C68A: ['bizjet', 19.4], C700: ['bizjet', 22.3], C750: ['bizjet', 22.0],
  CL30: ['bizjet', 20.9], CL35: ['bizjet', 20.9], CL60: ['bizjet', 20.9], GL5T: ['bizjet', 29.5],
  GLEX: ['bizjet', 30.3], GL7T: ['bizjet', 33.8], GLF4: ['bizjet', 26.9], GLF5: ['bizjet', 29.4],
  GLF6: ['bizjet', 30.4], G280: ['bizjet', 20.3], LJ35: ['bizjet', 14.8], LJ45: ['bizjet', 17.7],
  LJ75: ['bizjet', 17.7], E50P: ['bizjet', 12.8], E55P: ['bizjet', 15.6], E545: ['bizjet', 19.7],
  E550: ['bizjet', 20.7], F2TH: ['bizjet', 20.2], F900: ['bizjet', 20.2], FA7X: ['bizjet', 23.2],
  FA8X: ['bizjet', 24.5], H25B: ['bizjet', 15.6], PRM1: ['bizjet', 14.0], HDJT: ['bizjet', 13.0],
  SF50: ['bizjet', 9.4], PC24: ['bizjet', 16.9], BE40: ['bizjet', 14.8],
  // GA
  C152: ['ga', 7.3], C172: ['ga', 8.3], C182: ['ga', 8.8], C206: ['ga', 8.6], C210: ['ga', 8.6],
  C310: ['ga', 9.7], C340: ['ga', 10.5], C414: ['ga', 11.1], C421: ['ga', 11.1],
  P28A: ['ga', 7.3], P28B: ['ga', 7.3], P28R: ['ga', 7.4], PA32: ['ga', 8.4], PA34: ['ga', 8.7],
  PA44: ['ga', 8.4], PA46: ['ga', 8.8], PA18: ['ga', 6.9], J3: ['ga', 6.8],
  SR20: ['ga', 7.9], SR22: ['ga', 7.9], S22T: ['ga', 7.9], DA40: ['ga', 8.0], DA42: ['ga', 8.6],
  DA62: ['ga', 9.2], DV20: ['ga', 7.2], BE33: ['ga', 8.1], BE35: ['ga', 8.1], BE36: ['ga', 8.4],
  BE58: ['ga', 9.1], BE55: ['ga', 8.5], M20P: ['ga', 7.5], M20T: ['ga', 8.2], DR40: ['ga', 7.0],
  ULAC: ['ga', 6.0], GLID: ['ga', 7.0], A5: ['ga', 6.9], DHC2: ['ga', 9.2], EXPL: ['ga', 9.0],
  C82R: ['ga', 8.8], C82T: ['ga', 8.8], P210: ['ga', 8.6], SAVG: ['ga', 6.5], VL3: ['ga', 6.0],
};

// Unknown codes: guess from wake category letter in the flight-plan equipment ("H/B77W/L" style) if any
const WAKE_FAMILY = { J: 'quad', H: 'wide', M: 'narrow', L: 'ga' };

let manifest = null;   // FlightGear models, filled by tools/fg_import.py
export async function loadManifest() {
  try {
    const r = await fetch('models/manifest.json', { cache: 'no-cache' });
    if (r.ok) manifest = await r.json();
  } catch { /* stand-ins only */ }
  return manifest;
}

/** Clean an ICAO type out of VATSIM flight-plan fields. */
export function typeCode(fp) {
  if (!fp) return '';
  let t = (fp.aircraft_short || fp.aircraft_faa || fp.aircraft || '').toUpperCase();
  t = t.split('/').find(p => p.length >= 2 && p.length <= 4 && /[A-Z]/.test(p)) || t;
  return t.slice(0, 4);
}

function wakeLetter(fp) {
  const m = (fp?.aircraft || '').toUpperCase().match(/^([JHML])\//) ||
            (fp?.aircraft_faa || '').toUpperCase().match(/^([JHML])\//);
  return m ? m[1] : null;
}

// GA types that are turbine-powered (sound like a turboprop, not a piston single)
const GA_TURBINE = new Set(['C208', 'PC12', 'TBM7', 'TBM8', 'TBM9', 'KODI', 'PC6T', 'M600', 'P46T', 'EPIC']);

/** Engine sound group for a flight plan: 'prop-s', 'prop-m', 'jet-s', 'jet-m' or 'heavy'. */
export function soundClass(fp) {
  const type = typeCode(fp);
  const fam = TYPES[type]?.[0] || WAKE_FAMILY[wakeLetter(fp)] || (type ? null : 'ga');
  if (fam === 'ga') return GA_TURBINE.has(type) ? 'prop-m' : 'prop-s';
  if (fam === 'turboprop') return 'prop-m';
  if (fam === 'bizjet') return 'jet-s';
  if (fam === 'wide' || fam === 'quad') return 'heavy';
  if (fam === 'narrow' || fam === 'regional') return 'jet-m';
  // unknown code: guess from its shape (C1xx/PA/SR/DA… are light singles)
  if (/^(C1\d\d|C2[01]\d|PA\d|SR2|DA[24]|BE3|BE[56]|M20|P28|AA5|RV|G1|AT[0-9]|C42)/.test(type)) return 'prop-s';
  return 'jet-m';
}

/**
 * Returns { uri, scale, label } for a pilot.
 * airline = first three letters of the callsign when they look like an ICAO airline code.
 */
export function resolveModel(fp, callsign) {
  const type = typeCode(fp);
  const airline = /^[A-Z]{3}\d/.test(callsign) ? callsign.slice(0, 3) : null;

  const fg = manifest?.types?.[type] || (manifest?.alias?.[type] && manifest.types[manifest.alias[type]]);
  if (fg) {
    let liv = airline && fg.liveries[airline];
    if (!liv && !airline && fg.extra?.length) {
      // private/GA callsign: a stable pick among the registration paints
      let h = 0;
      for (const ch of callsign) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      liv = h % 3 ? fg.extra[h % fg.extra.length] : null;     // 1 in 3 keeps the default paint
    }
    liv = liv || fg.liveries.default || Object.values(fg.liveries)[0];
    const len = TYPES[type]?.[1];
    return {
      uri: 'models/' + liv.uri,
      scale: len && fg.length ? len / fg.length : 1,
      label: `FlightGear ${fg.name.split('/')[1]}${fg.approx ? ' (closest shape)' : ''}${liv.name ? ' · ' + liv.name : ''}`,
      length: fg.length, span: fg.span, lights: fg.lights, gear: fg.gear,
    };
  }

  let fam, len;
  if (TYPES[type]) [fam, len] = TYPES[type];
  else {
    fam = WAKE_FAMILY[wakeLetter(fp)] || (type ? 'narrow' : 'ga');
    len = FAMILY_LEN[fam];
  }
  return {
    uri: `models/fallback/${fam}.glb`,
    scale: len / FAMILY_LEN[fam],
    label: `Generic ${fam}${type ? '' : ' (no flight plan)'}`,
    length: FAMILY_LEN[fam], span: FAMILY_SPAN[fam], height: FAMILY_LEN[fam] * 0.3,
  };
}
