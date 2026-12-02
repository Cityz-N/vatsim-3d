import { CONFIG } from './config.js?v=2f7cd9790e';
import { createTerrain, setTerrainMaxZ, groundHeight } from './terrain.js?v=2f7cd9790e';
import { enableGeoid } from './geoid.js?v=2f7cd9790e';
import { loadManifest } from './models.js?v=2f7cd9790e';
import { Traffic } from './traffic.js?v=2f7cd9790e';
import { Buildings, setPerf } from './buildings.js?v=2f7cd9790e';
import { Effects } from './effects.js?v=2f7cd9790e';
import { flyCinematic, cancelFlight } from './fly.js?v=2f7cd9790e';
import { Cars } from './cars.js?v=2f7cd9790e';
import { warmWorld } from './prefetch.js?v=2f7cd9790e';
import { RunwayLights } from './runwaylights.js?v=2f7cd9790e';
import { Cinematic } from './cinematic.js?v=2f7cd9790e';
import { Sounds } from './sounds.js?v=2f7cd9790e';
import { Haze, Clouds } from './atmosphere.js?v=2f7cd9790e';

// small persisted preferences (localStorage can be unavailable in private modes)
function load(k, d) { try { return localStorage.getItem('vatsim3d.' + k) ?? d; } catch { return d; } }
function store(k, v) { try { localStorage.setItem('vatsim3d.' + k, v); } catch { /* ignore */ } }

const $ = id => document.getElementById(id);
const { Cartesian3, Math: CMath, HeadingPitchRange, BoundingSphere, Matrix4 } = Cesium;

// ---------------------------------------------------------------- viewer
const viewer = new Cesium.Viewer('globe', {
  baseLayer: false,
  baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false,
  navigationHelpButton: false, animation: false, timeline: false, infoBox: false,
  fullscreenButton: false, selectionIndicator: false, scene3DOnly: true,   // no cyan target brackets
  requestRenderMode: false,
});
const scene = viewer.scene;
// Lighting: daylight everywhere by default (a VATSIM evening in Europe would otherwise be a black
// globe); models lit from the camera. The sun button switches to real day/night.
scene.globe.enableLighting = false;
const ATM = Cesium.DynamicAtmosphereLightingType;
if (scene.atmosphere) scene.atmosphere.dynamicLighting = ATM.NONE;   // daylight sky/haze everywhere
const camLight = new Cesium.DirectionalLight({ direction: new Cartesian3(0, 0, -1), intensity: 2.2 });
const moonLight = new Cesium.DirectionalLight({ direction: new Cartesian3(0, 0, -1), intensity: 0.55,
                                                color: Cesium.Color.fromCssColorString('#b9cdf5') });
const sunLight = new Cesium.SunLight();
scene.light = camLight;
scene.preRender.addEventListener(() => {
  if (scene.light === camLight || scene.light === moonLight) {
    // from above-behind the camera, so models get some shading instead of flat front light
    const l = scene.light;
    Cartesian3.add(viewer.camera.directionWC, Cartesian3.multiplyByScalar(viewer.camera.upWC, -0.45, new Cartesian3()), l.direction);
    Cartesian3.normalize(l.direction, l.direction);
  }
});

// Solid ground for the camera: never below the terrain (Cesium's own collision check is not reliable with
// a custom terrain provider, and tilting near hills could take the camera through the map).
const CAM_FLOOR = 15;                         // metres above the terrain
scene.preRender.addEventListener(() => {
  const cam = viewer.camera;
  const c = cam.positionCartographic;
  const g = scene.globe.show ? scene.globe.getHeight(c) : undefined;
  if (g === undefined || c.height >= g + CAM_FLOOR) return;
  if (!Matrix4.equals(cam.transform, Matrix4.IDENTITY)) {
    // following / chase (camera works relative to the aircraft): lift along the local up axis
    const lift = Cartesian3.multiplyByScalar(Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC), g + CAM_FLOOR - c.height, new Cartesian3());
    const target = Cartesian3.add(cam.positionWC, lift, new Cartesian3());
    const dir = cam.directionWC.clone(), up = cam.upWC.clone();
    cam.lookAtTransform(Matrix4.IDENTITY);
    cam.setView({ destination: target, orientation: { direction: dir, up } });
    return;
  }
  cam.setView({
    destination: Cartesian3.fromRadians(c.longitude, c.latitude, g + CAM_FLOOR),
    orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll },
  });
});

// Imagery / terrain detail: sharper in the distance, and keep tiles when panning back and forth.
scene.globe.maximumScreenSpaceError = 1.33;
// default 100: tiles were thrown away while panning. Scaled to device memory (GB, Chromium only).
scene.globe.tileCacheSize = (navigator.deviceMemory || 4) >= 8 ? 3000 : (navigator.deviceMemory || 4) >= 4 ? 1500 : 500;
scene.globe.preloadSiblings = true;          // neighbours load before they scroll into view
scene.globe.loadingDescendantLimit = 40;
scene.fog.density = 1.0e-4;
scene.fog.screenSpaceErrorFactor = 1.2;      // default 2: fog was lowering far-distance detail a lot
// haze that blends the distant ground into the sky, and cumulus clouds around the camera
const haze = new Haze(viewer);
const clouds = new Clouds(viewer);
viewer.useBrowserRecommendedResolution = false;               // render at the screen's real pixels
viewer.resolutionScale = Math.min(1, 1.5 / (window.devicePixelRatio || 1));   // but cap at 1.5x

/** Sun elevation (degrees) at a place and time — compact solar position formula (±0.5°). */
function sunElevation(lat, lon, ms) {
  const r = Math.PI / 180, d = ms / 86400000 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * r, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * r, e = (23.439 - 3.6e-7 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const ha = (gmst * 15 + lon) * r - ra;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(ha)) / r;
}

let runwayLights = null;
let lightMode = 'auto', nightLayer = null, effects = null, dayLayer = null, warmLayer = null, pinkLayer = null, blueLayer = null;
// Lighting modes: auto (real sun at the selected aircraft, else at the view), or a forced phase.
// Everything is driven by one number, the sun elevation:
//   day > 8°  ·  golden hour 8°…0°  ·  dusk / dawn (civil twilight) 0°…-6°  ·  night < -9°
// Two looks:
//  - from space (camera above SPACE_M, auto mode): Cesium's sun-lit globe with the terminator and city lights;
//  - closer in: the view is graded to the phase: light colour + strength, ground brightness, a warm or
//    night-blue tint over the imagery, sky and haze. (Cesium's own globe lighting is all-or-nothing up close.)
const SPACE_M = 1.5e6;
const FORCED = { day: { el: 40 }, dawn: { el: -1.2, dawn: true }, dusk: { el: -1.2, dawn: false }, night: { el: -20 } };
const C_NIGHT = Cesium.Color.fromCssColorString('#9fb8ff');
const C_DUSK = Cesium.Color.fromCssColorString('#ff9b5e');      // evening: orange
const C_DAWN = Cesium.Color.fromCssColorString('#ffb3c4');      // morning: pink
const clamp01 = v => Math.max(0, Math.min(1, v));

// Google's photorealistic tiles are unlit and replace the globe, so neither the light nor the imagery
// tints reach them. This shader applies the same grading to them; from space (Auto) it shades by the
// real sun instead, giving a day/night terminator.
let googleTiles = null;
const U = Cesium.UniformType;
const GOOGLE_GRADE = new Cesium.CustomShader({
  lightingModel: Cesium.LightingModel.UNLIT,
  uniforms: {
    u_night: { type: U.FLOAT, value: 0 },
    u_warm: { type: U.FLOAT, value: 0 },
    u_tint: { type: U.VEC3, value: new Cesium.Cartesian3(1, 0.61, 0.37) },
    u_space: { type: U.FLOAT, value: 0 },
  },
  fragmentShaderText: `
    void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
      vec3 c = material.diffuse;
      float n = u_night;
      float w = u_warm;
      if (u_space > 0.5) {
        float d = dot(normalize(fsInput.attributes.positionWC), normalize(czm_sunPositionWC));
        n = smoothstep(0.05, -0.12, d);
        w = 0.0;
      }
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, 1.0 - 0.45 * n + 0.1 * w);                 // saturation
      c *= 1.0 - 0.88 * n - 0.08 * w;                                 // brightness
      c = mix(c, c * u_tint * 1.25, 0.35 * w);                        // golden hour / dawn tint
      c = mix(c, c * vec3(0.62, 0.74, 1.0) + vec3(0.0, 0.004, 0.018), 0.6 * n);   // night blue
      material.diffuse = c;
    }`,
});

/** Where Auto measures the sun: the selected aircraft, or the camera. */
function lightPlace() {
  try {
    if (selected?.vatsim) { const st = traffic.snapshot(selected.vatsim); return { lat: st.lat, lon: st.lon }; }
  } catch { /* not ready yet */ }
  const c = viewer.camera.positionCartographic;
  return { lat: CMath.toDegrees(c.latitude), lon: CMath.toDegrees(c.longitude) };
}

function applyLight() {
  document.querySelectorAll('#light-menu [data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === lightMode));
  $('t-sun').classList.toggle('on', lightMode !== 'day');
  $('t-sun').title = `Lighting: ${lightMode}`;
  updateLight();
}

function updateLight() {
  const g = scene.globe;
  const c = viewer.camera.positionCartographic;
  let el, dawn;
  if (lightMode === 'auto') {
    const p = lightPlace(), now = Date.now();
    el = sunElevation(p.lat, p.lon, now);
    dawn = sunElevation(p.lat, p.lon, now + 600000) > el;         // sun rising = morning
  } else ({ el, dawn } = FORCED[lightMode]);

  const night = clamp01((3 - el) / 12);                            // 0 at 3°, 1 at -9°
  const warm = clamp01(1 - Math.abs(el - 0.5) / 8) * (1 - night * 0.45);   // peaks around sunset/sunrise
  if (effects) effects.night = Math.max(night, lightMode === 'day' ? 0.15 : 0);
  if (buildings) buildings.setNight(night);
  if (cars) cars.setNight(night);
  if (runwayLights) runwayLights.setNight(night);
  haze.setLight(night, warm, dawn);
  clouds.setLight(night, warm);
  if (scene.atmosphere) scene.atmosphere.dynamicLighting = ATM.NONE;
  if (googleTiles) {
    const u = (k, v) => GOOGLE_GRADE.setUniform(k, v);
    const space = lightMode === 'auto' && c.height > SPACE_M;
    u('u_space', space ? 1 : 0);
    u('u_night', night);
    u('u_warm', warm);
    const t = dawn ? C_DAWN : C_DUSK;
    u('u_tint', new Cesium.Cartesian3(t.red, t.green, t.blue));
  }

  if (lightMode === 'auto' && c.height > SPACE_M) {                 // whole-globe view: real terminator
    g.enableLighting = true;
    if (scene.atmosphere) scene.atmosphere.dynamicLighting = ATM.SUNLIGHT;
    scene.light = sunLight;
    gradeSky(0, 0, false);
    if (dayLayer) { dayLayer.brightness = 1; dayLayer.saturation = 1; }
    if (warmLayer) warmLayer.show = false;
    if (pinkLayer) pinkLayer.show = false;
    if (blueLayer) blueLayer.show = false;
    if (nightLayer) { nightLayer.show = true; nightLayer.alpha = 1; nightLayer.dayAlpha = 0; nightLayer.nightAlpha = 0.75; }
    return;
  }
  g.enableLighting = false;
  scene.light = camLight;
  const tint = dawn ? C_DAWN : C_DUSK;
  const col = Cesium.Color.lerp(Cesium.Color.WHITE, tint, warm * 0.9, new Cesium.Color());
  Cesium.Color.lerp(col, C_NIGHT, night, col);
  camLight.color = col;
  camLight.intensity = 2.2 * (1 - 0.88 * night) * (1 - 0.12 * warm);
  gradeSky(night, warm, dawn);
  if (dayLayer) {
    dayLayer.brightness = 1 - 0.9 * night - 0.08 * warm;
    dayLayer.saturation = 1 - 0.45 * night + 0.1 * warm;
  }
  if (warmLayer) { warmLayer.show = !dawn && warm > 0.02; warmLayer.alpha = 0.3 * warm; }
  if (pinkLayer) { pinkLayer.show = dawn && warm > 0.02; pinkLayer.alpha = 0.28 * warm; }
  if (blueLayer) { blueLayer.show = night > 0.02; blueLayer.alpha = 0.35 * night; }
  if (nightLayer) {
    // city lights source is ~600 m/pixel: strong from altitude, only a hint near the ground
    nightLayer.show = night > 0.05;
    // stronger near the ground than before, so towns beyond the street-light rings still glow
    // (kept fairly strong low down: it is the soft glow that carries on where the street lights fade)
    nightLayer.alpha = night * 0.6 * Math.max(0.6, Math.min(1, (c.height - 2000) / 80000));
    nightLayer.dayAlpha = 1;
    nightLayer.nightAlpha = 1;
  }
}

/** Sky + horizon haze per phase (they don't change by themselves without globe lighting). */
function gradeSky(night, warm, dawn) {
  const sky = scene.skyAtmosphere;
  if (sky) {
    sky.brightnessShift = -0.92 * night - 0.12 * warm;
    sky.saturationShift = -0.35 * night + 0.25 * warm;
    sky.hueShift = warm * (dawn ? -0.06 : -0.1);                     // blue towards violet / orange-pink
  }
  if (scene.atmosphere) {
    scene.atmosphere.brightnessShift = -0.85 * night - 0.1 * warm;
    scene.atmosphere.saturationShift = -0.3 * night + 0.2 * warm;
    scene.atmosphere.hueShift = warm * (dawn ? -0.05 : -0.09);
  }
}
setInterval(updateLight, 1000);
scene.camera.changed.addEventListener(() => { if (lightMode !== 'day') updateLight(); });
scene.camera.percentageChanged = 0.1;
scene.globe.depthTestAgainstTerrain = true;
scene.fog.density = 1.5e-4;
scene.globe.maximumScreenSpaceError = 1.6;   // a bit sharper terrain/imagery than default
viewer.clock.shouldAnimate = true;

// Mouse: left-drag moves the map (X/Y), right-drag rotates/tilts, wheel zooms.
// Touch keeps Cesium's defaults (one finger move, pinch zoom, two-finger rotate/tilt).
let skyPress = false;                          // the current left press started on the sky
{
  const ctl = scene.screenSpaceCameraController;
  const E = Cesium.CameraEventType, K = Cesium.KeyboardEventModifier;
  ctl.rotateEventTypes = E.LEFT_DRAG;                         // on the globe this is "move the map"
  ctl.translateEventTypes = E.LEFT_DRAG;
  ctl.tiltEventTypes = [E.RIGHT_DRAG, E.MIDDLE_DRAG, E.PINCH,
                        { eventType: E.LEFT_DRAG, modifier: K.CTRL }];
  ctl.zoomEventTypes = [E.WHEEL, E.PINCH];
  ctl.lookEventTypes = { eventType: E.LEFT_DRAG, modifier: K.SHIFT };
  ctl.inertiaSpin = 0.85;
  ctl.inertiaZoom = 0.75;
  ctl.enableCollisionDetection = true;
  ctl.minimumZoomDistance = 20;
  viewer.canvas.addEventListener('contextmenu', e => e.preventDefault());

  // The sky is not clickable: a left press that lands on the sky (above the horizon) neither drags the
  // map (Cesium spins the whole globe around when you grab empty space) nor deselects the aircraft.
  // Right-drag tilt and Ctrl/Shift-drag still work there.
  const onSky = (x, y) => {
    if (viewer.trackedEntity) return false;               // following an aircraft: drag/zoom orbit around it
    const p = new Cesium.Cartesian2(x, y);
    if (viewer.camera.pickEllipsoid(p)) return false;
    const ray = viewer.camera.getPickRay(p);
    if (ray && scene.globe.show && scene.globe.pick(ray, scene)) return false;   // mountain against the sky
    if (!scene.globe.show && scene.pickPositionSupported && scene.pickPosition(p)) return false;
    return true;
  };
  viewer.canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const r = viewer.canvas.getBoundingClientRect();
    skyPress = onSky(e.clientX - r.left, e.clientY - r.top);
    ctl.enableRotate = ctl.enableTranslate = !skyPress;
  }, true);
  // the wheel over the sky does nothing either (zooming "into" empty space shoots the camera off)
  viewer.canvas.addEventListener('wheel', e => {
    const r = viewer.canvas.getBoundingClientRect();
    ctl.enableZoom = !onSky(e.clientX - r.left, e.clientY - r.top);
  }, { capture: true, passive: true });
  window.addEventListener('pointerup', () => {
    ctl.enableRotate = ctl.enableTranslate = true;
    setTimeout(() => { skyPress = false; }, 0);              // after Cesium's click has been handled
  });
}

function ionStatus(kind, text) {
  const el = $('ion-status');
  if (!el) return;
  el.className = 'ion-status ' + kind;
  el.textContent = text;
}
$('ion-token').value = load('ionToken', '') ? '••••••••••••' : '';
$('ion-save').onclick = e => {
  e.stopPropagation();
  const v = $('ion-token').value.trim();
  if (!v || v.startsWith('•')) return;
  store('ionToken', v);
  location.reload();                               // the ground source is chosen at startup
};
$('ion-clear').onclick = e => {
  e.stopPropagation();
  try { localStorage.removeItem('vatsim3d.ionToken'); } catch { /* ignore */ }
  location.reload();
};
$('ion-token').addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') $('ion-save').click(); });
document.querySelectorAll('input[name="ion-mode"]').forEach(r => {
  r.checked = r.value === load('ionMode', 'google');
  r.addEventListener('click', e => e.stopPropagation());
  r.addEventListener('change', () => {
    store('ionMode', r.value);
    if (load('ionToken', '')) location.reload();             // switch now if a token is saved
  });
});

let usingWorldTerrain = false;
async function setupGround() {
  const params = new URLSearchParams(location.search);
  // a visitor's own token (gear menu, stored in this browser only), a ?ion= link, or the site config
  const token = params.get('ion') || load('ionToken', '') || CONFIG.cesiumIonToken;
  const ionMode = load('ionMode', 'google');                 // 'google' or 'terrain'
  let worldTerrain = null;
  if (token && ionMode === 'off') {
    ionStatus('', load('ionToken', '') ? 'Paused: your token is saved but not used. Pick a mode above to switch back.' : '');
  } else if (token && ionMode === 'google') {
    try {
      Cesium.Ion.defaultAccessToken = token;
      const tiles = await Cesium.createGooglePhotorealistic3DTileset();
      await enableGeoid();                                   // Google tiles are ellipsoid-based
      tiles.customShader = GOOGLE_GRADE;                     // they are unlit: grade them for dusk/night
      googleTiles = tiles;
      scene.primitives.add(tiles);
      updateLight();
      scene.globe.show = false;
      ionStatus('ok', 'Active: Google photorealistic 3D, using your token.');
      return 'google';
    } catch (e) {
      console.warn('Google 3D tiles unavailable, falling back', e);
      scene.globe.show = true;
      ionStatus('bad', 'That token did not work (wrong, expired or quota used up). Showing the free view.');
    }
  } else if (token && ionMode === 'terrain') {
    try {
      Cesium.Ion.defaultAccessToken = token;
      worldTerrain = await Cesium.CesiumTerrainProvider.fromIonAssetId(1);   // Cesium World Terrain
      await enableGeoid();                                   // our scenery heights must match it
      ionStatus('ok', 'Active: Cesium World Terrain with our scenery, using your token.');
    } catch (e) {
      console.warn('Cesium World Terrain unavailable, falling back', e);
      worldTerrain = null;
      ionStatus('bad', 'That token did not work (wrong, expired or quota used up). Showing the free view.');
    }
  }
  dayLayer = viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maximumLevel: 19,
    credit: 'Imagery: Esri, Maxar, Earthstar Geographics, GIS User Community',
  }));
  // city lights on the night side (real day/night mode only): NASA GIBS VIIRS, no key
  nightLayer = viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
    url: 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png',
    maximumLevel: 8,
    credit: 'Night lights: NASA Black Marble 2016 / GIBS',
  }));
  nightLayer.dayAlpha = 0.0;
  nightLayer.nightAlpha = 0.7;            // the source is low-res; full strength looks blown out up close
  nightLayer.brightness = 0.85;
  nightLayer.show = false;
  // colour grading overlays (solid colour, alpha driven by the lighting phase): warm for golden hour /
  // dusk / dawn, deep blue for night. SVG data URIs, no canvas.
  const solid = hex => `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="${hex}"/></svg>`)}`;
  try {
    warmLayer = viewer.imageryLayers.addImageryProvider(await Cesium.SingleTileImageryProvider.fromUrl(solid('#ff8a3d')));
    pinkLayer = viewer.imageryLayers.addImageryProvider(await Cesium.SingleTileImageryProvider.fromUrl(solid('#ff7fa8')));
    blueLayer = viewer.imageryLayers.addImageryProvider(await Cesium.SingleTileImageryProvider.fromUrl(solid('#061733')));
    warmLayer.show = pinkLayer.show = blueLayer.show = false;
  } catch (e) { console.warn('grading layers', e); }
  scene.terrainProvider = worldTerrain || createTerrain();
  usingWorldTerrain = !!worldTerrain;
  return 'open';
}

// ---------------------------------------------------------------- airports (VATSpy data)
let airports = [];
const aptByIcao = new Map();
async function loadAirports() {
  try {
    const txt = await (await fetch(CONFIG.airportsUrl)).text();
    let on = false;
    for (const line of txt.split(/\r?\n/)) {
      if (line.startsWith('[')) { on = line.startsWith('[Airports]'); continue; }
      if (!on || !line || line.startsWith(';')) continue;
      const [icao, name, lat, lon, iata, , pseudo] = line.split('|');
      if (pseudo === '1') continue;
      const a = { icao, name, iata, lat: +lat, lon: +lon };
      airports.push(a);
      if (!aptByIcao.has(icao)) aptByIcao.set(icao, a);
    }
  } catch (e) { console.warn('airports', e); }
}

const NM = 1852;
function distNm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(a)) / NM;
}

// ---------------------------------------------------------------- traffic
const traffic = new Traffic(viewer, { onUpdate: () => { renderStatus(); renderInfo(); renderNet(); } });
effects = new Effects(viewer, traffic);
traffic.effects = effects;

// theme + panel visibility (remembered)
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  $('t-theme').classList.toggle('on', t === 'dark');
  store('theme', t);
}
function setPanels(show) {
  document.body.classList.toggle('ui-hidden', !show);
  $('t-panels').classList.toggle('on', !show);
  store('panels', show ? '1' : '0');
}
setTheme(load('theme', 'light'));
setPanels(load('panels', '1') === '1');
$('t-theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
$('t-panels').onclick = () => setPanels(document.body.classList.contains('ui-hidden'));
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'h' || e.key === 'H') setPanels(document.body.classList.contains('ui-hidden'));
});

// Arrow keys: ↑↓ move forward / back and ←→ sideways (level with the ground, faster the higher you are);
// with Shift, ←→ turn and ↑↓ tilt. Holding a key moves smoothly every frame. Stops following / flights.
{
  const held = new Set();
  const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
  let shift = false, last = 0;
  document.addEventListener('keydown', e => {
    if (!ARROWS.includes(e.key) || e.target.tagName === 'INPUT' || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (!held.size) {                                   // first key: take the camera back
      cancelFlight();
      if (chase) setChase(false);
      if (viewer.trackedEntity) { viewer.trackedEntity = undefined; $('b-follow').classList.remove('on'); }
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    }
    held.add(e.key);
    shift = e.shiftKey;
  });
  document.addEventListener('keyup', e => { held.delete(e.key); shift = e.shiftKey; });
  window.addEventListener('blur', () => held.clear());
  scene.preRender.addEventListener(() => {
    const t = performance.now();
    const dt = Math.min(0.25, (t - (last || t)) / 1000);  // keeps its speed on slow machines too
    last = t;
    if (!held.size) return;
    const cam = viewer.camera;
    const fwd = (held.has('ArrowUp') ? 1 : 0) - (held.has('ArrowDown') ? 1 : 0);
    const side = (held.has('ArrowRight') ? 1 : 0) - (held.has('ArrowLeft') ? 1 : 0);
    if (shift) {                                        // turn / tilt in place
      cam.setView({ orientation: {
        heading: cam.heading + side * 0.9 * dt,
        pitch: CMath.clamp(cam.pitch + fwd * 0.8 * dt, -CMath.PI_OVER_TWO, 0.3),
        roll: 0,
      } });
      return;
    }
    const c = cam.positionCartographic;
    const g = scene.globe.getHeight(c) ?? 0;
    const speed = Math.max(40, (c.height - g) * 0.9);   // m/s: about one camera height per second
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(cam.positionWC);
    const east = Cesium.Matrix4.getColumn(enu, 0, new Cesium.Cartesian4());
    const north = Cesium.Matrix4.getColumn(enu, 1, new Cesium.Cartesian4());
    const h = cam.heading;
    const f = new Cartesian3(Math.sin(h) * east.x + Math.cos(h) * north.x, Math.sin(h) * east.y + Math.cos(h) * north.y, Math.sin(h) * east.z + Math.cos(h) * north.z);
    const r = new Cartesian3(Math.cos(h) * east.x - Math.sin(h) * north.x, Math.cos(h) * east.y - Math.sin(h) * north.y, Math.cos(h) * east.z - Math.sin(h) * north.z);
    const move = Cartesian3.add(Cartesian3.multiplyByScalar(f, fwd * speed * dt, f), Cartesian3.multiplyByScalar(r, side * speed * dt, r), new Cartesian3());
    const pos = Cartesian3.add(cam.positionWC, move, new Cartesian3());
    // keep the height above the ellipsoid (moving "level" on a curved earth)
    const pc = Cesium.Cartographic.fromCartesian(pos);
    pc.height = c.height;
    cam.setView({ destination: Cesium.Cartographic.toCartesian(pc), orientation: { heading: cam.heading, pitch: cam.pitch, roll: 0 } });
  });
}
lightMode = load('lightMode', 'auto');
if (!['auto', 'day', 'dawn', 'dusk', 'night'].includes(lightMode)) lightMode = 'auto';

function renderStatus() {
  const d = traffic.positionDelay();
  if (d == null) return;
  const s = Math.max(0, Math.round(d / 1000));
  $('status').textContent = `Live · ${s} s delay`;
  $('live').classList.toggle('slow', s > 45);          // feed stalled or tab was asleep
  $('pop-delay').textContent = `${s} seconds`;
}
setInterval(renderStatus, 1000);

// delay explanation (click the Live pill) + one-time notice for people listening to ATC audio
$('live').onclick = e => {
  e.stopPropagation();
  const pop = $('delay-pop');
  pop.hidden = !pop.hidden;
  $('live').classList.toggle('on', !pop.hidden);
  if (!pop.hidden && !$('audio-notice').hidden) dismissNotice();   // same message, read here
};
document.addEventListener('click', e => {
  if (!$('delay-pop').hidden && !$('delay-pop').contains(e.target)) {
    $('delay-pop').hidden = true;
    $('live').classList.remove('on');
  }
});
const NOTICE_KEY = 'vatsim3d.audioNoticeSeen';
function dismissNotice() {
  $('audio-notice').hidden = true;
  try { localStorage.setItem(NOTICE_KEY, '1'); } catch { /* private mode */ }
}
{
  let seen = false;
  try { seen = localStorage.getItem(NOTICE_KEY) === '1'; } catch { /* private mode */ }
  if (!seen) setTimeout(() => { if ($('delay-pop').hidden) $('audio-notice').hidden = false; }, 2500);
  $('notice-ok').onclick = dismissNotice;
}

// ---------------------------------------------------------------- network card
function renderNet() {
  let air = 0, gnd = 0;
  const moves = new Map();
  for (const s of traffic.ac.values()) {
    s.onGround ? gnd++ : air++;
    const fp = s.pilot.flight_plan;
    if (!fp) continue;
    for (const k of [fp.departure, fp.arrival]) if (k) moves.set(k, (moves.get(k) || 0) + 1);
  }
  $('n-pilots').textContent = traffic.count.toLocaleString();
  $('n-air').textContent = air.toLocaleString();
  $('n-gnd').textContent = gnd.toLocaleString();
  $('n-bar').style.width = `${(100 * air / Math.max(1, air + gnd)).toFixed(1)}%`;
  const top = [...moves].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const max = top[0]?.[1] || 1;
  const ol = $('n-busy');
  ol.innerHTML = '';
  for (const [icao, n] of top) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="k"></span><div class="meter"><div></div></div><span class="v"></span>';
    li.querySelector('.k').textContent = icao;
    li.querySelector('.meter div').style.width = `${(100 * n / max).toFixed(0)}%`;
    li.querySelector('.v').textContent = n;
    li.title = aptByIcao.get(icao)?.name || icao;
    li.onclick = () => { const a = aptByIcao.get(icao); if (a) flyToAirport(a); };
    ol.appendChild(li);
  }
}
$('net-toggle').onclick = () => $('net').classList.toggle('collapsed');

// ---------------------------------------------------------------- tools
// Reset view: stop following/chase, then stay where you are, ~3,000 ft above the ground, facing north
// and looking straight ahead at the horizon
$('t-reset').onclick = () => {
  cancelFlight();
  setChase(false);
  viewer.trackedEntity = undefined;
  $('b-follow').classList.remove('on');
  viewer.camera.lookAtTransform(Matrix4.IDENTITY);
  const c = Cesium.Cartographic.clone(viewer.camera.positionCartographic);
  let g = scene.globe.show ? scene.globe.getHeight(c) : scene.getHeight(c, Cesium.HeightReference.CLAMP_TO_GROUND);
  if (g === undefined || !Number.isFinite(g)) g = 0;
  viewer.camera.flyTo({
    destination: Cartesian3.fromRadians(c.longitude, c.latitude, g + 914),     // 3,000 ft
    orientation: { heading: 0, pitch: 0, roll: 0 },
    duration: c.height > 200000 ? 3 : 1.2,
    // sharper terrain loads on the way: settle at 3,000 ft above the real ground
    complete: () => {
      let n = 0;
      const fix = setInterval(() => {
        const cam = viewer.camera, p = Cesium.Cartographic.clone(cam.positionCartographic);
        const h = scene.globe.show ? scene.globe.getHeight(p) : scene.getHeight(p, Cesium.HeightReference.CLAMP_TO_GROUND);
        if (++n > 8 || viewer.trackedEntity || Math.abs(cam.pitch) > 0.01 || Math.abs(CMath.negativePiToPi(cam.heading)) > 0.01) { clearInterval(fix); return; }
        if (h !== undefined && Number.isFinite(h) && Math.abs(p.height - (h + 914)) > 20)
          cam.setView({ destination: Cartesian3.fromRadians(p.longitude, p.latitude, h + 914), orientation: { heading: 0, pitch: 0, roll: 0 } });
      }, 300);
    },
  });
};
$('t-north').onclick = () => {
  const c = viewer.camera;
  c.flyTo({ destination: c.positionWC.clone(), orientation: { heading: 0, pitch: c.pitch, roll: 0 }, duration: 0.8 });
};
$('t-top').onclick = () => {
  const c = viewer.camera;
  const ray = c.getPickRay(new Cesium.Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
  const target = scene.globe.pick(ray, scene);
  if (!target) return;
  const range = Cartesian3.distance(c.positionWC, target);
  c.flyToBoundingSphere(new BoundingSphere(target, 1), {
    offset: new HeadingPitchRange(c.heading, -CMath.PI_OVER_TWO + 0.0001, range), duration: 0.9 });
};
$('t-labels').onclick = () => {
  const on = !traffic.labelsOn;
  traffic.setLabels(on);
  $('t-labels').classList.toggle('on', on);
};
// aircraft sounds: off by default; remembered, but browsers only allow audio after a click on the page
const sounds = new Sounds(viewer, traffic);
function setSound(on) {
  sounds.setOn(on);
  $('t-sound').classList.toggle('on', on);
  $('snd-toggle').classList.toggle('on', on);
  $('snd-toggle').querySelector('b').textContent = on ? 'On' : 'Off';
  try { localStorage.setItem('vatsim3d.sound', on ? '1' : '0'); } catch { }
}
// the speaker button opens a small menu: on/off + volume
$('t-sound').onclick = e => {
  e.stopPropagation();
  $('sound-menu').hidden = !$('sound-menu').hidden;
  $('light-menu').hidden = $('perf-menu').hidden = true;
};
$('snd-toggle').onclick = e => { e.stopPropagation(); setSound(!sounds.on); };
{
  const saved = parseFloat(localStorage.getItem('vatsim3d.soundVol'));
  if (Number.isFinite(saved)) { sounds.setVolume(saved); $('snd-vol').value = Math.round(saved * 100); }
  $('snd-vol').oninput = () => {
    const v = $('snd-vol').value / 100;
    sounds.setVolume(v);
    try { localStorage.setItem('vatsim3d.soundVol', String(v)); } catch { }
  };
}
document.addEventListener('click', e => {
  if (!$('sound-menu').hidden && !$('sound-menu').contains(e.target)) $('sound-menu').hidden = true;
});
if (localStorage.getItem('vatsim3d.sound') === '1') {
  $('t-sound').classList.add('on');
  $('snd-toggle').classList.add('on');
  $('snd-toggle').querySelector('b').textContent = 'On';
  // first click anywhere starts it (except the menu's own on/off button, which does its own toggle)
  document.addEventListener('pointerdown', e => {
    if (!sounds.on && !$('snd-toggle').contains(e.target) && $('t-sound').classList.contains('on')) setSound(true);
  }, { once: true, capture: true });
}
// ---------------------------------------------------------------- performance modes
const PERF_VIEW = {
  // res: rendered pixels per CSS pixel (capped at the screen's real pixels). Low draws 0.75x, i.e. ~44 %
  // fewer pixels than Medium: on a 100 %-scaled monitor Low used to render exactly like High.
  low:    { res: 0.75, sse: 2.2,  cache: 400,  models: 80,  fogSse: 2.0, gsse: 24 },
  medium: { res: 1.0,  sse: 1.7,  cache: 1000, models: 150, fogSse: 1.6, gsse: 20 },
  high:   { res: 1.5,  sse: 1.33, cache: (navigator.deviceMemory || 4) >= 8 ? 3000 : 1500, models: 250, fogSse: 1.2, gsse: 16 },
};
function autoPerf() {
  const mobile = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 900;
  if (mobile || (navigator.deviceMemory || 4) <= 2) return 'low';
  if ((navigator.deviceMemory || 4) >= 8 && (navigator.hardwareConcurrency || 4) >= 8) return 'high';
  return 'medium';
}
let perfMode = null;
// the window moved to a screen with other scaling (or the zoom changed): re-apply the pixel ratio
let lastDpr = window.devicePixelRatio || 1;
window.addEventListener('resize', () => {
  const dpr = window.devicePixelRatio || 1;
  if (dpr === lastDpr || !perfMode) return;
  lastDpr = dpr;
  viewer.resolutionScale = Math.min(1, (PERF_VIEW[perfMode] || PERF_VIEW.medium).res / dpr);
});
// ?fps shows Cesium's frame-rate counter (to compare modes on your own machine)
if (new URLSearchParams(location.search).has('fps')) scene.debugShowFramesPerSecond = true;
function applyPerf(mode, rebuild = true) {
  const p = PERF_VIEW[mode] || PERF_VIEW.medium;
  perfMode = mode;
  viewer.resolutionScale = Math.min(1, p.res / (window.devicePixelRatio || 1));
  scene.globe.maximumScreenSpaceError = p.sse;
  scene.globe.tileCacheSize = p.cache;
  scene.fog.screenSpaceErrorFactor = p.fogSse;
  if (googleTiles) googleTiles.maximumScreenSpaceError = p.gsse;   // Google 3D detail (Cesium default 16)
  traffic.maxModels = p.models;
  traffic.updateNear();
  setPerf(mode);
  setTerrainMaxZ(mode === 'high' ? 15 : 14);     // finest Terrarium detail on High only (4x the tiles)
  if (rebuild && buildings) buildings.reset();
  document.querySelectorAll('#perf-menu [data-perf]').forEach(b => b.classList.toggle('on', b.dataset.perf === mode));
  $('t-perf').title = `Performance: ${mode}`;
}
$('t-perf').onclick = e => { e.stopPropagation(); $('perf-menu').hidden = !$('perf-menu').hidden; $('light-menu').hidden = true; };
document.querySelectorAll('#perf-menu [data-perf]').forEach(b => {
  b.onclick = e => { e.stopPropagation(); store('perf', b.dataset.perf); applyPerf(b.dataset.perf); $('perf-menu').hidden = true; };
});
document.addEventListener('click', e => {
  if (!$('perf-menu').hidden && !$('perf-menu').contains(e.target)) $('perf-menu').hidden = true;
});

// lighting menu (sun button)
$('t-sun').onclick = e => {
  e.stopPropagation();
  $('light-menu').hidden = !$('light-menu').hidden;
};
document.querySelectorAll('#light-menu [data-mode]').forEach(b => {
  b.onclick = e => {
    e.stopPropagation();
    lightMode = b.dataset.mode;
    store('lightMode', lightMode);
    applyLight();
    $('light-menu').hidden = true;
  };
});
document.addEventListener('click', e => {
  if (!$('light-menu').hidden && !$('light-menu').contains(e.target)) $('light-menu').hidden = true;
});
$('t-world').onclick = () => {
  select(null);
  const c = viewer.camera.positionCartographic;
  const below = Cartesian3.fromRadians(c.longitude, Math.max(-0.6, Math.min(0.9, c.latitude)), 0);
  flyCinematic(viewer, { target: () => below, heading: 0, pitch: -CMath.PI_OVER_TWO + 0.001, range: 1.4e7 });
};
setTimeout(() => $('hint').classList.add('gone'), 7000);

// ---------------------------------------------------------------- selection + info panel
let selected = null;
let chase = false;                              // cinematic mode on
const cinematic = new Cinematic(viewer, traffic);

function renderInfo() {
  if (!selected) { $('info').hidden = true; placeTools(); updateDestPin(null); return; }
  updateDestPin(selected.vatsim);
  const s = selected.vatsim;
  if (!traffic.ac.has(s.cs)) { select(null); return; }
  const p = s.pilot, fp = p.flight_plan;
  const snap = traffic.snapshot(s);
  $('info').hidden = false;
  $('i-cs').textContent = s.cs;
  $('i-type').textContent = s.type || 'NO FPL';
  $('i-model').textContent = s.model?.label || '';
  $('i-alt').textContent = s.onGround ? 'GND' : Math.round(snap.alt / 0.3048).toLocaleString();
  $('i-gs').textContent = p.groundspeed;
  $('i-hdg').textContent = String(Math.round(snap.hdg)).padStart(3, '0');
  const vs = Math.round(snap.vsFpm / 50) * 50;
  $('i-vs').textContent = Math.abs(vs) < 100 ? '0' : (vs > 0 ? '+' : '−') + Math.abs(vs).toLocaleString();
  $('i-sq').textContent = p.transponder || '—';
  $('i-cid').textContent = p.cid || '—';

  // route + progress
  const dep = fp && aptByIcao.get(fp.departure), arr = fp && aptByIcao.get(fp.arrival);
  $('i-dep').textContent = fp?.departure || '----';
  $('i-arr').textContent = fp?.arrival || '----';
  $('i-dep-n').textContent = dep?.name || '';
  $('i-arr-n').textContent = s.divertedFrom ? `Diverted · planned ${s.divertedFrom}` : (arr?.name || '');
  $('i-arr-n').classList.toggle('div', !!s.divertedFrom);
  let prog = 0, dtg = null;
  if (dep && arr) {
    const a = distNm(dep.lat, dep.lon, snap.lat, snap.lon), b = distNm(snap.lat, snap.lon, arr.lat, arr.lon);
    prog = a + b > 0 ? a / (a + b) : 0;
    dtg = b;
  }
  $('i-prog').style.width = `${(prog * 100).toFixed(1)}%`;
  $('i-plane').style.left = `${(prog * 100).toFixed(1)}%`;
  $('i-dtg').textContent = dtg == null ? '—' : `${Math.round(dtg).toLocaleString()} nm`;
  drawSpark(s.hist || []);
  placeTools();
}

// ---------------------------------------------------------------- destination pin
const pinSvg = color => 'data:image/svg+xml;base64,' + btoa(
  `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="58" viewBox="0 0 44 58"><defs>
   <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${color[0]}"/><stop offset="1" stop-color="${color[1]}"/></linearGradient>
   <filter id="s" x="-30%" y="-20%" width="160%" height="150%"><feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#0b2a55" flood-opacity=".35"/></filter></defs>
   <path filter="url(#s)" fill="url(#g)" stroke="#fff" stroke-width="2.5" d="M22 3C12 3 4.5 10.6 4.5 20.3 4.5 33 22 54 22 54s17.5-21 17.5-33.7C39.5 10.6 32 3 22 3z"/>
   <path fill="#fff" transform="translate(12.5 10.5) scale(.8)" d="M21 15.5v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V8.5l-8 5v2l8-2.5V18l-2 1.5V21l3.5-1 3.5 1v-1.5L13 18v-5z"/></svg>`);
const PIN_BLUE = pinSvg(['#7cc8ff', '#2563eb']);
const PIN_ORANGE = pinSvg(['#ffc46b', '#f07a1a']);
const destPin = viewer.entities.add({
  show: false,
  billboard: {
    image: PIN_BLUE, width: 34, height: 45,
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    disableDepthTestDistance: 3e5,
    scaleByDistance: new Cesium.NearFarScalar(2e3, 1.15, 2e6, 0.7),
  },
  label: {
    text: '', font: '600 13px "Segoe UI", sans-serif',
    fillColor: Cesium.Color.fromCssColorString('#0f2a4a'),
    showBackground: true, backgroundColor: Cesium.Color.WHITE.withAlpha(0.88),
    backgroundPadding: new Cesium.Cartesian2(9, 5),
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    pixelOffset: new Cesium.Cartesian2(0, -52),
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    disableDepthTestDistance: 3e5,
    scaleByDistance: new Cesium.NearFarScalar(2e3, 1, 2e6, 0.8),
  },
});
destPin.isDestPin = true;
let pinKey = '';

function updateDestPin(s) {
  const a = s && s.arr && aptByIcao.get(s.arr);
  if (!a) { destPin.show = false; pinKey = ''; return; }
  const key = `${s.cs}|${a.icao}|${s.divertedFrom || ''}`;
  if (key === pinKey) return;
  pinKey = key;
  destPin.position = Cartesian3.fromDegrees(a.lon, a.lat, 0);
  destPin.billboard.image = s.divertedFrom ? PIN_ORANGE : PIN_BLUE;
  destPin.label.text = s.divertedFrom
    ? `Diverted to ${a.icao} · ${a.name}  (planned ${s.divertedFrom})`
    : `${a.icao} · ${a.name}`;
  destPin.label.fillColor = Cesium.Color.fromCssColorString(s.divertedFrom ? '#9a4a06' : '#0f2a4a');
  destPin.show = true;
}

/** Move the tools column aside only if the aircraft card reaches down into it. */
function placeTools() {
  const info = $('info'), tools = document.querySelector('.tools');
  if (info.hidden) { document.body.classList.remove('tools-shift'); return; }
  const cardBottom = info.getBoundingClientRect().bottom;
  const toolsTop = innerHeight - 40 - tools.offsetHeight;          // its corner position
  document.body.classList.toggle('tools-shift', cardBottom + 12 > toolsTop);
}
addEventListener('resize', placeTools);

function drawSpark(hist) {
  const svg = $('i-spark');
  if (hist.length < 2) { svg.innerHTML = ''; return; }
  const W = 280, H = 54, t0 = hist[0][0], t1 = hist[hist.length - 1][0];
  let lo = Infinity, hi = -Infinity;
  for (const [, a] of hist) { lo = Math.min(lo, a); hi = Math.max(hi, a); }
  if (hi - lo < 500) { const m = (hi + lo) / 2; lo = m - 250; hi = m + 250; }
  const x = t => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = a => H - 4 - ((a - lo) / (hi - lo)) * (H - 10);
  const pts = hist.map(([t, a]) => `${x(t).toFixed(1)},${y(a).toFixed(1)}`);
  const last = hist[hist.length - 1];
  svg.innerHTML = `
    <defs>
      <linearGradient id="sg" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stop-color="#3d86ff" stop-opacity=".32"/><stop offset="1" stop-color="#7cc8ff" stop-opacity="0"/></linearGradient>
      <linearGradient id="sl" x1="0" x2="1"><stop offset="0" stop-color="#7cc8ff"/><stop offset="1" stop-color="#2563eb"/></linearGradient>
    </defs>
    <polygon points="0,${H} ${pts.join(' ')} ${W},${H}" fill="url(#sg)" stroke="none"/>
    <polyline points="${pts.join(' ')}" stroke="url(#sl)" stroke-width="2.2" fill="none" vector-effect="non-scaling-stroke"/>
    <circle cx="${x(last[0])}" cy="${y(last[1])}" r="3.5" fill="#fff" stroke="#2563eb" stroke-width="2"/>`;
  const mins = Math.round((t1 - t0) / 60000);
  $('i-spark-r').textContent = mins >= 1 ? `last ${mins} min` : 'since page load';
}
setInterval(renderInfo, 1000);

function select(entity) {
  selected = entity;
  traffic.pin(entity?.vatsim);               // selected aircraft keeps its 3D model at any distance
  if (viewer.selectedEntity !== entity) viewer.selectedEntity = entity;
  if (!entity) { setChase(false); viewer.trackedEntity = undefined; $('b-follow').classList.remove('on'); }
  history.replaceState(null, '', entity ? '#' + entity.id : location.pathname + location.search);
  renderInfo();
}
viewer.selectedEntityChanged.addEventListener(e => {
  if (e?.isDestPin) { viewer.selectedEntity = selected; return; }    // clicking the pin keeps the aircraft
  if (!e && skyPress) { viewer.selectedEntity = selected; return; }  // a click on the sky does nothing
  if (e !== selected) select(e?.vatsim ? e : null);
});
$('info-close').onclick = () => select(null);

$('b-follow').onclick = () => {
  if (!selected) return;
  cancelFlight();
  setChase(false);
  const on = viewer.trackedEntity !== selected;
  if (on) { flyToAircraft(selected); return; }    // glide into the default follow view, then track
  viewer.trackedEntity = undefined;
  $('b-follow').classList.remove('on');
};
$('b-cockpit').onclick = () => {
  if (!selected) return;
  viewer.trackedEntity = undefined;
  $('b-follow').classList.remove('on');
  setChase(!chase);
};
// Cinematic mode (the "chase" state): an automatic camera cutting between shots of the selected aircraft
function setChase(on) {
  if (on && !selected) on = false;
  if (on) cancelFlight();
  chase = on;
  $('b-cockpit').classList.toggle('on', on);
  if (on) cinematic.start(selected); else { cinematic.stop(); viewer.camera.lookAtTransform(Matrix4.IDENTITY); }
}
// grabbing the map or zooming hands the camera back to you
viewer.canvas.addEventListener('pointerdown', () => { if (chase) setChase(false); });
viewer.canvas.addEventListener('wheel', () => { if (chase) setChase(false); }, { passive: true });

// ---------------------------------------------------------------- search
const q = $('q'), sug = $('suggest');
let hits = [], cur = 0;

function search(text) {
  const t = text.trim().toUpperCase();
  if (!t) return [];
  const exact = [], out = [];
  const route = s => { const fp = s.pilot.flight_plan; return fp ? `${s.type || ''} ${fp.departure || '?'}→${fp.arrival || '?'}` : s.type || ''; };

  // CID: digits only (VATSIM CIDs are 6-7 digits; match from 3 digits up)
  if (/^\d{3,}$/.test(t)) {
    for (const s of traffic.ac.values()) {
      const cid = String(s.pilot.cid || '');
      if (cid === t) exact.push({ kind: 'cid', key: s.cs, sub: `CID ${cid}`, s });
      else if (cid.startsWith(t) && out.length < 6) out.push({ kind: 'cid', key: s.cs, sub: `CID ${cid}`, s });
    }
    return [...exact, ...out].slice(0, 8);
  }
  if (t.length < 2) return [];
  for (const s of traffic.ac.values()) {
    if (s.cs === t) exact.push({ kind: 'flight', key: s.cs, sub: route(s), s });
    else if (s.cs.startsWith(t) && out.length < 5) out.push({ kind: 'flight', key: s.cs, sub: route(s), s });
  }
  const apts = [];
  for (const a of airports) {
    if (a.icao === t || a.iata === t) exact.push({ kind: 'airport', key: a.icao, sub: a.name, a });
    else if (apts.length < 4 && (a.icao.startsWith(t) || (t.length > 3 && a.name.toUpperCase().includes(t))))
      apts.push({ kind: 'airport', key: a.icao, sub: a.name, a });
  }
  return [...exact, ...out, ...apts].slice(0, 8);
}

function showSuggest() {
  hits = search(q.value);
  cur = 0;
  sug.hidden = !hits.length;
  sug.innerHTML = '';
  hits.forEach((h, i) => {
    const d = document.createElement('div');
    d.className = 'row' + (i === cur ? ' on' : '');
    d.innerHTML = '<span class="kind"></span><span class="key"></span><span class="sub"></span>';
    d.children[0].textContent = h.kind;
    d.children[1].textContent = h.key;
    d.children[2].textContent = h.sub;
    d.onmousedown = ev => { ev.preventDefault(); go(h); };
    sug.appendChild(d);
  });
}
document.addEventListener('keydown', e => {
  if (e.key === '/' && document.activeElement !== q) { e.preventDefault(); q.focus(); }
});
q.addEventListener('input', showSuggest);
q.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    cur = (cur + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % Math.max(1, hits.length);
    [...sug.children].forEach((c, i) => c.classList.toggle('on', i === cur));
    return;
  } else if (e.key === 'Escape') { sug.hidden = true; q.blur(); }
});
q.addEventListener('blur', () => setTimeout(() => (sug.hidden = true), 100));
$('search').addEventListener('submit', e => { e.preventDefault(); if (hits[cur]) go(hits[cur]); });

function go(h) {
  sug.hidden = true;
  q.value = '';
  q.blur();
  if (h.s) flyToAircraft(h.s.entity);
  else flyToAirport(h.a);
}

function flyToAircraft(entity) {
  select(entity);
  viewer.trackedEntity = undefined;
  setChase(false);
  const s = entity.vatsim;
  const range = Math.max(120, 5 * (s.model?.scale || 1) * (s.model?.length || 38));   // ~5 aircraft lengths
  // the default follow view: behind the aircraft, three-quarters from the left (camera looking 45° right
  // of its track), slightly looking down
  const heading = CMath.toRadians(traffic.snapshot(s).hdg + 45);
  flyCinematic(viewer, {
    target: () => entity.position.getValue(viewer.clock.currentTime),
    heading, pitch: CMath.toRadians(s.onGround ? -15 : -10), range,
  }).then(ok => {
    if (!ok || selected !== entity || chase) return;
    // keep the view the flight ended on: Cesium's tracking otherwise jumps to its own default
    // (north, 45° down). viewFrom = camera offset from the aircraft in its east-north-up frame.
    const p = entity.position.getValue(viewer.clock.currentTime);
    if (p) {
      const toEnu = Cesium.Matrix4.inverseTransformation(Cesium.Transforms.eastNorthUpToFixedFrame(p), new Cesium.Matrix4());
      entity.viewFrom = Cesium.Matrix4.multiplyByPoint(toEnu, viewer.camera.positionWC, new Cartesian3());
    }
    viewer.trackedEntity = entity;
    $('b-follow').classList.add('on');
  });
}

function flyToAirport(a) {
  select(null);
  history.replaceState(null, '', '#' + a.icao);
  // the airport's ground height: far away nothing is loaded yet (and the globe is hidden under Google
  // tiles), so start from the Terrarium height and refine from the drawn surface as it loads; aiming
  // at a wrong height is what left the airport off-centre at the end of the flight
  const carto = Cesium.Cartographic.fromDegrees(a.lon, a.lat);
  let elev = scene.globe.show ? scene.globe.getHeight(carto) : undefined, frame = 0;
  groundHeight(a.lon, a.lat, 12).then(h => { if (elev === undefined && Number.isFinite(h)) elev = h; }).catch(() => {});
  const target = () => {
    if (frame++ % 10 === 0) {
      const h = scene.globe.show ? scene.globe.getHeight(carto) : scene.getHeight(carto, Cesium.HeightReference.CLAMP_TO_GROUND);
      if (h !== undefined && Number.isFinite(h)) elev = h;
    }
    return Cartesian3.fromDegrees(a.lon, a.lat, elev ?? 0);
  };
  flyCinematic(viewer, { target, heading: CMath.toRadians(20), pitch: CMath.toRadians(-32), range: 6500 }).then(ok => {
    if (!ok) return;
    // detailed tiles keep arriving for a moment: if the ground there turns out higher or lower than
    // what we aimed at, slide the camera by the difference so the airport stays in the middle
    let aimed = elev ?? 0, n = 0, moved = false;
    const cancel = () => { moved = true; };
    viewer.canvas.addEventListener('pointerdown', cancel, { once: true });
    viewer.canvas.addEventListener('wheel', cancel, { once: true, passive: true });
    const tick = setInterval(() => {
      if (moved || ++n > 12) { clearInterval(tick); return; }
      const h = scene.globe.show ? scene.globe.getHeight(carto) : scene.getHeight(carto, Cesium.HeightReference.CLAMP_TO_GROUND);
      if (h === undefined || !Number.isFinite(h) || Math.abs(h - aimed) < 5) return;
      const cam = viewer.camera, up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, new Cartesian3());
      cam.setView({ destination: Cartesian3.add(cam.positionWC, Cartesian3.multiplyByScalar(up, h - aimed, up), new Cartesian3()),
        orientation: { heading: cam.heading, pitch: cam.pitch, roll: 0 } });
      aimed = h;
    }, 250);
  });
}

let buildings = null, cars = null;

// ---------------------------------------------------------------- boot
// Remember where you were: camera view + selected aircraft, restored on reload.
const VIEW_KEY = 'view';
function saveView() {
  const c = viewer.camera, p = c.positionCartographic;
  if (!isFinite(p.height)) return;
  store(VIEW_KEY, JSON.stringify({
    lon: CMath.toDegrees(p.longitude), lat: CMath.toDegrees(p.latitude), h: p.height,
    heading: c.heading, pitch: c.pitch,
    sel: selected?.id || null, follow: viewer.trackedEntity === selected && !!selected, chase,
    hash: decodeURIComponent(location.hash.slice(1)).toUpperCase(),
  }));
}
viewer.camera.moveEnd.addEventListener(saveView);
viewer.camera.changed.addEventListener(saveView);       // fires after every 10 % of view change
setInterval(saveView, 3000);                 // also while following (the camera moves with the aircraft)
addEventListener('pagehide', saveView);
function savedView() {
  try { const v = JSON.parse(load(VIEW_KEY, 'null')); return v && isFinite(v.lon) && isFinite(v.h) ? v : null; }
  catch { return null; }
}

(async function boot() {
  const saved = savedView();
  viewer.camera.setView(saved ? {
    destination: Cartesian3.fromDegrees(saved.lon, saved.lat, Math.max(30, saved.h)),
    orientation: { heading: saved.heading || 0, pitch: saved.pitch ?? CMath.toRadians(-35), roll: 0 },
  } : {
    destination: Cartesian3.fromDegrees(CONFIG.start.lon, CONFIG.start.lat - 0.09, CONFIG.start.height),
    orientation: { heading: 0, pitch: CMath.toRadians(-35), roll: 0 },
  });
  const mode = await setupGround();
  document.body.dataset.ground = mode;
  {
    const stored = load('perf', null);
    applyPerf(['low', 'medium', 'high'].includes(stored) ? stored : autoPerf(), false);
  }
  applyLight();
  if (mode === 'open') {                     // Google photoreal tiles already contain buildings
    buildings = new Buildings(viewer);
    cars = new Cars(viewer, buildings);
    $('t-bldg').onclick = () => {
      buildings.setEnabled(!buildings.enabled);
      $('t-bldg').classList.toggle('on', buildings.enabled);
    };
  } else {
    // Google tiles have their own buildings: only street lights and car lights are added on top
    buildings = new Buildings(viewer, { lightsOnly: true });
    cars = new Cars(viewer, buildings);
    $('t-bldg').hidden = true;
  }
  // runway lighting from real runway ends (OurAirports), both ground modes
  runwayLights = new RunwayLights(viewer, {
    lift: mode === 'open' ? 0 : 3,
    focus: () => buildings.focus(),
    onReady: () => buildings.useExternalRunways(),
  });
  applyLight();                              // hand the current night level to the new layers
  await loadManifest();
  traffic.start();
  // a few seconds in (after the first view has loaded): whole-Earth low-detail imagery into the cache
  setTimeout(() => { if (perfMode !== 'low') warmWorld(); }, 8000);
  await loadAirports();

  renderNet();
  // deep link: #EGLL, #BAW123 or #1234567 (CID). Without one, re-select the aircraft you had selected
  // (if it is still online) and pick up following / chase again.
  let tag = decodeURIComponent(location.hash.slice(1)).toUpperCase();
  // the address bar keeps #EGLL / #CALLSIGN after you move away; the same link as last time is a leftover,
  // not a new request — the saved view wins. A different link (e.g. one someone sent) is followed.
  if (tag && saved && saved.hash === tag) tag = '';
  if (!tag && saved?.sel) {
    const tryRestore = (n = 0) => {
      const s = traffic.ac.get(saved.sel);
      if (s) {
        if (saved.follow || saved.chase) {
          flyToAircraft(s.entity);                       // short hop: the camera is already close by
          if (saved.chase) setTimeout(() => { if (selected === s.entity) $('b-cockpit').click(); }, 2500);
        } else select(s.entity);
      } else if (!traffic.count && n < 20) setTimeout(() => tryRestore(n + 1), 1000);
    };
    tryRestore();
  }
  if (tag) {
    const tryLink = () => {
      const s = traffic.ac.get(tag) ||
        (/^\d+$/.test(tag) ? [...traffic.ac.values()].find(x => String(x.pilot.cid) === tag) : null);
      if (s) return flyToAircraft(s.entity);
      const a = airports.find(x => x.icao === tag);
      if (a) return flyToAirport(a);
      if (!traffic.count) setTimeout(tryLink, 1000);
    };
    tryLink();
  }
})();

window.vatsim3d = { viewer, traffic, get buildings() { return buildings; }, get cars() { return cars; }, get runwayLights() { return runwayLights; }, googleGrade: GOOGLE_GRADE, cinematic, sounds, haze, clouds };   // handy in the console
