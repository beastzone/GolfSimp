# GolfSimp

A static web app that turns golf course data into illustrated maps:

- **Course view**: the whole property in a flat, illustrated style. Woods, rough corridors, fairways, greens, tees, bunkers, fescue, water, cart paths, buildings, numbered hole badges and labels such as Clubhouse or Driving Range. Pan and zoom, with an optional Esri satellite underlay.
- **Hole view**: each hole rotated to play from bottom to top inside a tapered hole perimeter. It adds striped fairways and greens, sand textures, edge trees, the flag and tee marker, an aim line, 100/150/200/250-yard markers, and callouts (Green, Bunker, Fairway, Tee Box, Creek, Cart Path, Tree…). A summary panel lists the hole's polygons, lines and points.
- **Find & trace**: search courses, list the courses in the current map view, or trace a course yourself over Esri World Imagery. Tracing works for filling gaps in OpenStreetMap or for courses that are not mapped at all.

## Run it

It is plain HTML/JS with no build step. Serve the folder and open `index.html`:

```sh
python3 -m http.server 8000   # then http://localhost:8000
```

Opening `index.html` straight from disk also works. Leaflet loads from unpkg, so the map needs internet access. **Load demo course** fetches a real, fully mapped course from OpenStreetMap (TPC Sawgrass, Pebble Beach, Torrey Pines, Bethpage Black or the Old Course, whichever is mapped hole by hole first), so it lines up with the satellite image. Offline it shows a made-up sample layout instead, with the satellite overlay disabled; `?demo=sample` opens that sample directly.

Useful URL parameters: `?osm=way/123456` loads an OSM golf course directly; `?view=course` or `?view=hole` opens a tab.

## Data sources

| Source | Used for |
| --- | --- |
| OpenStreetMap via **Overpass API** | Course geometry: `leisure=golf_course`, `golf=hole/tee/fairway/green/bunker/rough/water_hazard/cartpath/pin/driving_range`, `natural=wood/water/scrub/tree`, waterways, buildings… |
| **Nominatim** | Name search |
| **OpenGolfAPI** | Course search and scorecards (par and handicap per hole). Records carry `osm_id` and latitude/longitude, which are used to find the OSM geometry. Hole data from `/v1/courses/:id/holes` is read leniently. If it carries tee/green coordinates, those become hole lines. |
| **Esri World Imagery** | Satellite basemap for tracing, and an optional underlay in both views |

The OpenGolfAPI search route is not in its published schema, so the app tries several common shapes. Set the base URL (and an API key, if needed) under **Data sources**.

Hole views need hole lines (`golf=hole`: a line from tee to green, with `ref`/`par`/`handicap` tags). Where OSM lacks them, draw them with the **Hole line** tool: tap the tee, any dogleg points, then the green.

## Checking accuracy against satellite imagery

Tick **Satellite** in the Course or Holes view, then pick a mode:

- **Blend**: fades the illustration over Esri World Imagery, using the slider.
- **Outlines**: shows the mapped data exactly as stored, unsmoothed, as thin colour-coded edges on full-strength imagery. This makes it easy to spot a bunker or green that is off.
- **Swipe**: drag the ⇆ divider to compare the illustration (left) with the satellite image (right).

On the **Find & trace** map, **Outlines only** does the same while you edit, so you can drag a shape onto the imagery.

## Auto-detect from imagery

In **Find & trace**, choose **✨ Auto-detect**, pick what to detect (bunker, green, tee, water, fairway, fescue or woods), then tap inside it on the satellite image. The app reads the surrounding Esri pixels, grows a region of similar colour from your tap, and traces its edge into a dashed outline. Adjust **Sensitivity** to grow or shrink it, then press **Add**. Fine-tune the result with **Select**.

It is colour-based, so it works best on sand and water. Greens and tees are usually good. Fairways, fescue and woods are a starting point that often needs tidying, because rough and fairway can look alike from above. In tests on synthetic imagery, detected shapes overlapped the true ones by 75–90% (IoU). Detection needs internet access to the Esri tile server.

## Moving things around

Every change can be undone with **Undo** or Ctrl/Cmd+Z.

- **Find & trace map**: choose **Select**, then tap any feature, hole line, label or the boundary. Drag ✥ to move the whole thing and drag the white points to reshape it. Drag or tap a small blue dot to add a point. To remove a point, tap it and press **Delete point**. Changes update both illustrated views.
- **Course view**: tick **Move items**, then drag fairways, greens, tees, bunkers, water, fescue, buildings, hole-number badges or labels. Dragging empty space still pans.
- **Hole view**: tick **Move items**, then drag the callout labels, the flag (this moves the pin) or any green, bunker, fairway, tee or hazard. Label positions are saved per hole; **Reset labels** puts them back.

## Import / export

- Import a GolfSimp JSON, Overpass JSON, GeoJSON (with a `kind` property or OSM `golf=*` tags), or an OpenGolfAPI course record.
- Export the course as GolfSimp JSON or GeoJSON, and either view as SVG or PNG. PNG leaves out the satellite tiles.
- The last course is kept in `localStorage`.

## Files

- `js/geo.js` – projection and geometry (buffers, smoothing, ring assembly)
- `js/sources.js` – Overpass, Nominatim and OpenGolfAPI clients, OSM tag classification, import/export
- `js/render.js` – SVG renderers for the course and hole views
- `js/detect.js` – tap-to-detect: region growing on Esri imagery, contour tracing
- `js/demo.js` – made-up 9-hole sample course (offline fallback and tests), in Overpass format
- `js/app.js` – UI, Leaflet map, tracing tools

Data © OpenStreetMap contributors (ODbL). OpenGolfAPI data is ODbL (source=OpenGolf). Imagery © Esri, Maxar, Earthstar Geographics.

## Hole drawings

Each fairway, green, tee and bunker is matched to the hole it belongs to (greens by the end of the hole line, tees by its start, fairways by how much of the hole line runs through them, bunkers by distance). A hole drawing shows only its own playing areas, inside an outline fitted to them, so neighbouring holes on a tight course don't show up in it. Water, creeks, woods, paths and trees are shared and drawn wherever they fall. When the mapped hole line is a straight tee-to-green line that misses a bending fairway, the aim line and yardage markers go through the middle of that fairway at drive distance instead.

## Speed

Almost all waiting is on the free OpenStreetMap Overpass servers; drawing a course takes well under a second even on a phone. To keep that wait short:

- Servers are asked in parallel: if the first hasn't answered within 5 s, the next is asked too, and the first good answer wins. Servers that hung or failed go to the back of the queue for 10 minutes.
- When the course's area is already known (from a search result or the course lookup), the course and everything on it come back in one request instead of two.
- Intermittent server errors are retried for up to about 45 seconds before giving up.
- Downloads are saved in the browser for 14 days, so reopening a course is instant. **Data sources → Clear saved downloads** empties that.
- **Data sources → Test servers** shows which servers answer from your device, and how fast.

### Optional Cloudflare Worker (`worker/`)

`worker/overpass-proxy.js` is a small Cloudflare Worker that sits in front of the Overpass servers. It races them from Cloudflare's network, so browser cross-site (CORS) limits don't apply, and caches answers at the edge for 7 days. Then a course anyone has opened once loads almost instantly for everyone. It forwards only Overpass queries to a fixed list of servers, and only for the origins in `ALLOWED_ORIGINS`.

```
cd worker
npx wrangler deploy
```

Paste the `https://golfsimp-proxy.<you>.workers.dev` URL into **Data sources → Speed-up proxy URL** and press **Save settings**. The free Workers plan is plenty.
