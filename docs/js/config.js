// Site configuration. Everything works with no accounts.
export const CONFIG = {
  // Optional: a free Cesium ion token switches the ground to Google Photorealistic 3D Tiles.
  // Leave empty for the account-free mode (satellite imagery on open terrain data).
  cesiumIonToken: '',

  feedUrl: 'https://data.vatsim.net/v3/vatsim-data.json',
  airportsUrl: 'https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/VATSpy.dat',
  pollMs: 15000,

  modelRangeKm: 150,   // 3D models closer than this, dots beyond
  labelRangeKm: 45,    // callsign labels closer than this
  groundSpeedKt: 45,   // below this the aircraft is treated as on the ground

  start: { lon: -0.4543, lat: 51.4700, height: 9000 },   // EGLL area
};
