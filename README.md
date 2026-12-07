# VATSIM 3D

Live VATSIM traffic on a 3D globe, in the browser. Real aircraft models with airline liveries,
3D airport buildings, satellite imagery on real terrain. No account, no install, no server.

**Open it:** [https://cityz-n.github.io/vatsim-3d/](https://cityz-n.github.io/vatsim-3d/)

- Left-drag moves the map, right-drag rotates, mouse wheel zooms
- Search callsigns, airports (ICAO, IATA or name) or a pilot's CID; press `/` to search
- Click an aircraft for its route, altitude, speed and an altitude graph; **Follow** or **Chase view**
- Links open straight to something: `…/#EGLL`, `…/#BAW123`, `…/#1234567` (CID)

Positions are projected to "now" between VATSIM's 15-second updates, so aircraft move smoothly.
Not for real-world navigation.

## How it works

Everything runs in the visitor's browser:

| Part | Source |
|---|---|
| Traffic | `data.vatsim.net/v3/vatsim-data.json`, fetched in step with its CDN cache (~3–8 s old on arrival) |
| Aircraft | FlightGear AI models converted to glTF (191 ICAO types, 2,250 airline liveries) + generic stand-ins |
| Ground | Map drawn from OpenStreetMap vector tiles (OpenFreeMap) on Terrarium terrain: coastlines, borders, roads, airport layouts |
| Lights | Street, car and runway lights (Google 3D view) from OpenStreetMap and OurAirports |
| Engine | CesiumJS |

Optional: Google Photorealistic 3D Tiles, with Low / Medium / High performance modes. Any visitor can paste their **own** free Cesium ion token in the
gear menu (stored only in their browser, uses their own quota). Nobody needs an account for the normal view.

## Repository layout

```
docs/          the website (GitHub Pages serves this folder)
  js/          app.js (UI), traffic.js (feed, motion), models.js, buildings.js, terrain.js, config.js
  models/      fallback/*.glb, fg/ (FlightGear conversions, GPL), manifest.json
tools/         Python scripts: model download/conversion, manifest, checks, stress-test feed
fg-source/     unmodified FlightGear originals (GPL corresponding source)
```

Run locally: `python -m http.server 8810 --directory docs` and open `http://localhost:8810`.
Before publishing changes: `python tools/check_site.py` (exact-case paths, file sizes).

## Licences

Code: MIT ([LICENSE](LICENSE)). Aircraft models: GNU GPL v2 or later. Data and imagery: see
[CREDITS.md](CREDITS.md).
