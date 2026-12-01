// Sea level vs ellipsoid. VATSIM altitudes and our Terrarium terrain are relative to mean sea level; Cesium
// World Terrain and Google's 3D tiles are relative to the WGS84 ellipsoid. The difference (the geoid height,
// -100…+85 m around the world) is added only when the ground comes from Cesium/Google, using the EGM96
// model from the egm96-universal package (MIT), loaded from jsDelivr on demand (~2.7 MB, cached).
// "+esm" = jsDelivr bundles the package's own dependency (rfc4648) so the browser can import it directly
const URL = 'https://cdn.jsdelivr.net/npm/egm96-universal@1.1.1/+esm';
let msl = null;

export async function enableGeoid() {
  if (msl) return true;
  try {
    const m = await import(URL);
    msl = m.meanSeaLevel;
    return true;
  } catch (e) {
    console.warn('geoid model unavailable', e);
    return false;
  }
}

/** Geoid height (m) at a point: add to a sea-level height to get an ellipsoid height. 0 when not enabled. */
export function geoidHeight(lat, lon) {
  return msl ? msl(lat, lon) : 0;
}

export function geoidEnabled() { return !!msl; }
