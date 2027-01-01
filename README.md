# travelanim

Turns a year of trips into an animated map video: satellite imagery, a route per trip in its own
colour, a running km counter, a flag for every country you stop in, and a flash of the country
each time the route crosses a border.

## Two ways to use it

- **In the browser:** <https://puckoland.github.io/travel-anim/> – choose your Timeline export, fix the detected
  trips in a map editor, preview, and download the MP4. Nothing to install, and the Timeline file never leaves
  your device. Needs a current Chrome, Edge or Safari to create the video file.
- **On the command line:** the Python tool described below. Better for large or repeated renders.

Both read and write the same trips file, so you can draft in one and render in the other.

## Requirements (command line)

- Python 3.9+ with `Pillow` and `pycairo` (`pip install -r requirements.txt`)
- `ffmpeg` on the PATH
- The Montserrat font (optional; set `"font"` in the trips file to use another family)
- Internet access on first use. Map tiles, borders, flags, city names and road routes are
  downloaded once and cached in `~/.cache/travelanim` (override with `TRAVELANIM_CACHE`).

## Quick start

```sh
pip install -r requirements.txt
./travelanim.py render example-trips.json          # landscape -> output/example-trips.mp4
./travelanim.py render example-trips.json --reel   # vertical  -> output/example-trips-reel.mp4
```

`example-trips.json` is a made-up year (four trips from Vienna) that shows every feature.

## Workflow

```sh
# 1. Put your Google Timeline export (Timeline.json from the phone) into data/, then draft a trips file
./travelanim.py draft --year 2027                       # -> data/trips-2027.json

# 2. Edit data/trips-2027.json by hand (see below), then check it
./travelanim.py info data/trips-2027.json               # distances, countries, seconds per trip
./travelanim.py preview data/trips-2027.json            # contact sheet -> output/travels-2027-preview.jpg
./travelanim.py preview data/trips-2027.json --frames 600   # a single full-size frame

# 3. Render
./travelanim.py render data/trips-2027.json             # -> output/travels-2027.mp4
./travelanim.py render data/trips-2027.json --reel      # -> output/travels-2027-reel.mp4
```

Your files stay out of the repository root: inputs go in `data/`, results in `output/`, and both
folders are git-ignored and created when needed. `draft` also accepts the export path as its first
argument, and every command takes `-o` to write somewhere else. `draft` refuses to overwrite an
existing trips file unless you add `--force`, so a re-run cannot wipe your edits.

Useful options for `info`, `preview` and `render`: `--reel` (vertical 1080x1920 for Instagram
Reels, TikTok or Shorts, with the text kept clear of the app's own buttons), `--duration 45`
(total seconds), `--size 1280x720`, `--fps 30`, `--no-routing`. Any size taller than wide uses
the vertical layout. `render` also takes `--crf` (quality, default 23;
higher = smaller file) and `--jobs`.

## The draft is only a starting point

`draft` finds every stretch spent more than 30 km from home that reaches at least `--min-km`
(default 100) and guesses stops, city names and whether each leg was a flight, ferry or road.
Timeline data is patchy, so expect to fix things: wrong or odd place names (it picks the nearest
city of 15 000+ people), airports missing or shown as suburbs, flights it could not see, stops
visited in the wrong order, and trips you would rather merge, split or delete. Home is the most
visited place of the year unless you pass `--home "lat,lon"`.

To leave out routine trips, use `--skip-country sk` (comma-separated two-letter ISO codes): any
trip whose stops are all in those countries is dropped. Trips that merely pass through, such as
a flight from Bratislava, are kept. `--min-km 300` drops everything closer than that instead.

`example-trips.json` shows what a finished, hand-corrected file looks like.

## Trips file

```json
{
 "title": "MY 2027 TRAVELS", "year": 2027, "duration": 30,
 "home": {"name": "Vienna", "label": "Vienna, Austria", "lat": 48.2082, "lon": 16.3738},
 "trips": [
  {"name": "Stockholm & Helsinki", "dates": "20 – 26 Aug", "color": "#69F0AE",
   "stops": [
    {"name": "Vienna Airport", "lat": 48.118, "lon": 16.566, "by": "road", "label": false},
    {"name": "Stockholm", "lat": 59.3293, "lon": 18.0686, "by": "flight"},
    {"name": "Helsinki", "lat": 60.1699, "lon": 24.9384, "by": "ferry"},
    {"name": "Vienna Airport", "lat": 48.118, "lon": 16.566, "by": "flight", "label": false},
    {"name": "Vienna", "lat": 48.2082, "lon": 16.3738, "by": "road", "label": false}
   ]}
 ]
}
```

- Trips play in file order. Each starts where the previous one ended (home for the first), so
  include the return home as the last stop. Use `"from": {"name", "lat", "lon"}` on a trip to
  start it somewhere else, for example when the year begins away from home.
- `by` says how a stop is reached: `road` (routed along roads; also fine for trains and buses),
  `flight` (dashed great-circle arc) or `ferry` (dashed straight line).
- `"label": false` hides the name and dot; use it for airports, via points and repeat visits.
- `color` is optional. `"seconds": 6` pins a trip's length; other trips share the remaining time
  in proportion to distance and number of labelled stops.
- A country gets a flag and a flash only if a stop lies in it; countries merely driven through
  are ignored. Add `"country": "xx"` (ISO code) to a stop if detection gets a border case wrong.
- Other top-level keys: `intro_title`, `intro_subtitle`, `outro_title`, `flags_title`, `font`,
  `max_zoom` (default 8.4), `width`, `height`, `fps`, `intro_seconds`, `gap_seconds`.

## Privacy and data sources

Road legs are routed by the public OSRM demo server, which receives the coordinates of
consecutive stops. Use city-centre coordinates rather than home addresses, or pass `--no-routing`
to draw straight lines instead. Map tiles are fetched for the areas shown. `draft` itself sends
nothing from the timeline anywhere.

Imagery: Sentinel-2 cloudless 2016 by EOX IT Services GmbH (CC BY 4.0, contains modified
Copernicus Sentinel data 2016). Borders: Natural Earth. Routing: OSRM, © OpenStreetMap
contributors. Flags: flagcdn.com. City names: GeoNames (CC BY 4.0). The attribution line is drawn
into the video.

## The web page

The page lives in `docs/` and is plain static files: no build step and no server code. To publish it, open the
repository's **Settings → Pages**, choose **Deploy from a branch**, and select branch `main` with folder `/docs`.
To try it locally:

```sh
python3 -m http.server --directory docs 8000    # then open http://localhost:8000
```

- `docs/js/` is a JavaScript port of the Python tool: `draft.js` (trip detection), `scene.js` (routes, timing,
  camera), `render.js` (drawing) and `encode.js` (MP4 via the browser's WebCodecs). A change to the look or the
  timing has to be made in both `travelanim.py` and these files to keep the two outputs the same.
- `docs/data/` holds country outlines and city names. Rebuild them, and refresh the page's copy of
  `example-trips.json`, with `tools/build_web_data.py`.
- `docs/vendor/` and `docs/fonts/` contain third-party files under their own licences, included alongside:
  Leaflet (BSD-2-Clause), mp4-muxer (MIT) and the Montserrat font (SIL OFL 1.1).
- Videos are encoded as H.264 where the browser offers it. Browsers without an H.264 encoder fall back to VP9,
  which some phones and Instagram may not accept; the page says so when that happens.

## Fair use of the online services

Map imagery, road routes and flags are not bundled; the tool and the web page fetch them from free
public services and cache what they can. A public web page sends every visitor's requests to
those same services, so please keep the use light:

- **OSRM demo server** (road routing) is a shared, best-effort service for light use. The tool
  sends at most one request per second, once per leg. For heavy or commercial use, run your own
  OSRM instance and change `OSRM_URL` in `travelanim.py` and `docs/js/scene.js`.
- **EOX tile server** (satellite imagery): check EOX's current terms of use before using the
  tool commercially or at scale, or before promoting the web page widely. `TILE_URL` can be pointed
  at any other XYZ tile source; update `ATTRIBUTION` to match (in `travelanim.py` and
  `docs/js/render.js`).
- The attribution line must stay visible in published videos (the imagery licence requires it).

## Your data

A Timeline export is your complete location history, and a trips file says where you were and
when. The `.gitignore` here excludes `data/` and `output/`, and as a safety net every `*.json`
except `example-trips.json` plus videos and images anywhere else, so they are not committed by
accident.

## License

MIT, see [LICENSE](LICENSE). This covers the project's own code only; the bundled libraries, font
and data files in `docs/` keep their own licences, and map imagery, borders, routes, flags and
city names remain under their own terms listed above.
