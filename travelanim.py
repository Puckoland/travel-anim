#!/usr/bin/env python3
"""travelanim - turn a year of trips into an animated map video.

  travelanim.py draft --year 2026               # data/Timeline.json -> data/trips-2026.json (heuristic, edit it!)
  travelanim.py info data/trips-2026.json       # show routes, km, countries, timing
  travelanim.py preview data/trips-2026.json    # contact sheet -> output/travels-2026-preview.jpg
  travelanim.py render data/trips-2026.json     # full video    -> output/travels-2026.mp4

Personal files live in data/ (inputs) and output/ (results); both are git-ignored. Use -o to write elsewhere.

Needs: Python 3.9+, Pillow, pycairo, ffmpeg. Everything else is downloaded and cached on first use.
"""
import argparse, bisect, hashlib, io, json, math, os, subprocess, sys, time, urllib.request, zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from functools import lru_cache

CACHE = os.environ.get('TRAVELANIM_CACHE', os.path.expanduser('~/.cache/travelanim'))
UA = {'User-Agent': 'travelanim/1.0 (personal travel animation)'}
TILE_URL = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg'
NE_URL = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_%s_admin_0_countries.geojson'
OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/%.4f,%.4f;%.4f,%.4f?overview=full&geometries=geojson'
FLAG_URL = 'https://flagcdn.com/h80/%s.png'
GEONAMES_URL = 'https://download.geonames.org/export/dump/cities15000.zip'
ATTRIBUTION = ('Imagery: Sentinel-2 cloudless 2016 by EOX IT Services GmbH (CC BY 4.0, contains modified Copernicus Sentinel data 2016)'
               '  ·  Borders: Natural Earth  ·  Routing: OSRM, © OpenStreetMap contributors  ·  Flags: flagcdn.com')
PALETTE = ['#FFC107', '#FF5252', '#00E5FF', '#B388FF', '#69F0AE', '#FF4FD8', '#C6FF00', '#4D9BFF', '#FF8A65', '#80DEEA',
           '#F48FB1', '#AED581', '#FFE082', '#CE93D8', '#90CAF9', '#FFAB40', '#A7FFEB', '#EA80FC', '#B0BEC5', '#FFFFFF']
NAME_FIX = {'mo': 'Macau', 'gb': 'United Kingdom', 'us': 'United States', 'ba': 'Bosnia & Herzegovina'}
MODES = {'road': 'd', 'flight': 'f', 'ferry': 's', 'line': 's'}


# ============================================================ helpers
def hav(a, b):
    R = 6371.0088; p1, p2 = math.radians(a[0]), math.radians(b[0]); dl = math.radians(b[1] - a[1])
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(min(1, math.sqrt(h)))


def merc(lat, lon):
    lat = max(-85, min(85, lat))
    return (lon + 180) / 360, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2


def rgb(h):
    return tuple(int(h[i:i + 2], 16) / 255 for i in (1, 3, 5))


def download(url, fn, tries=4, timeout=60):
    if os.path.exists(fn) and os.path.getsize(fn) > 0: return fn
    os.makedirs(os.path.dirname(fn), exist_ok=True)
    err = None
    for k in range(tries):
        try:
            d = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout).read()
            with open(fn + '.tmp', 'wb') as f: f.write(d)
            os.replace(fn + '.tmp', fn); return fn
        except Exception as e:
            err = e; time.sleep(1 + 2 * k)
    raise RuntimeError('download failed: %s (%s)' % (url, err))


def gc_arc(a, b, n):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    d = 2 * math.asin(math.sqrt(math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2))
    if d < 1e-9: return [a, b]
    out = []
    for i in range(n + 1):
        f = i / n; A = math.sin((1 - f) * d) / math.sin(d); B = math.sin(f * d) / math.sin(d)
        x = A * math.cos(la1) * math.cos(lo1) + B * math.cos(la2) * math.cos(lo2)
        y = A * math.cos(la1) * math.sin(lo1) + B * math.cos(la2) * math.sin(lo2); z = A * math.sin(la1) + B * math.sin(la2)
        out.append((math.degrees(math.atan2(z, math.hypot(x, y))), math.degrees(math.atan2(y, x))))
    return out


# ============================================================ countries
class Countries:
    def __init__(self):
        self.feats = []
        seen = set()
        # small territories (Hong Kong, Macau, Singapore, ...) need the detailed 10m shapes; the rest uses the faster 50m ones
        for res, small in (('10m', True), ('50m', False)):
            for ft in json.load(open(download(NE_URL % res, os.path.join(CACHE, 'ne%s.geojson' % res[:2]))))['features']:
                p = ft['properties']; g = ft['geometry']
                iso = (p.get('ISO_A2_EH') or '-99').lower()
                if iso == '-99' or iso in seen: continue
                polys = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
                xs = [c[0] for po in polys for c in po[0]]; ys = [c[1] for po in polys for c in po[0]]
                bb = (min(xs), min(ys), max(xs), max(ys)); area = (bb[2] - bb[0]) * (bb[3] - bb[1])
                if small and area > 4: continue
                seen.add(iso)
                self.feats.append(dict(iso=iso, name=NAME_FIX.get(iso, p['NAME']), polys=polys, bb=bb, area=area))
        self.feats.sort(key=lambda f: f['area'])
        self.names = {f['iso']: f['name'] for f in self.feats}
        self.last = None

    @staticmethod
    def _inring(x, y, r):
        c = False; j = len(r) - 1
        for i in range(len(r)):
            xi, yi = r[i][0], r[i][1]; xj, yj = r[j][0], r[j][1]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi: c = not c
            j = i
        return c

    def _in(self, f, lat, lon):
        b = f['bb']
        if not (b[0] <= lon <= b[2] and b[1] <= lat <= b[3]): return False
        for po in f['polys']:
            if self._inring(lon, lat, po[0]) and not any(self._inring(lon, lat, h) for h in po[1:]): return True
        return False

    def at(self, lat, lon):
        if self.last and self.last['area'] < 400 and self._in(self.last, lat, lon): return self.last['iso']
        for f in self.feats:
            if self._in(f, lat, lon): self.last = f; return f['iso']
        return None

    def at_stop(self, lat, lon):
        """Like at(), but tolerant of coastal points that fall just outside a simplified outline."""
        c = self.at(lat, lon)
        for r in (0.015, 0.04, 0.08):
            if c: break
            for dy, dx in ((1, 0), (0, 1), (-1, 0), (0, -1), (1, 1), (-1, -1), (1, -1), (-1, 1)):
                c = self.at(lat + dy * r, lon + dx * r)
                if c: break
        return c


# ============================================================ route building
def osrm(a, b):
    key = hashlib.md5(('%.4f,%.4f;%.4f,%.4f' % (a[1], a[0], b[1], b[0])).encode()).hexdigest()
    fn = os.path.join(CACHE, 'osrm', key + '.json')
    try:
        if not os.path.exists(fn):
            download(OSRM_URL % (a[1], a[0], b[1], b[0]), fn); time.sleep(1.0)
        j = json.load(open(fn))
        if j.get('code') != 'Ok': return None
        r = j['routes'][0]
        if r['distance'] / 1000 > 3.0 * hav(a, b) + 30: return None
        return [(c[1], c[0]) for c in r['geometry']['coordinates']]
    except Exception as e:
        print('  routing failed (%s), using a straight line' % e); return None


def thin(pts, km):
    out = [pts[0]]
    for p in pts[1:-1]:
        if hav(out[-1], p) >= km: out.append(p)
    out.append(pts[-1]); return out


def build_routes(cfg, routing=True, verbose=False):
    C = Countries()
    home = cfg['home']
    cur = (home['lat'], home['lon'])
    trips = []
    for ti, t in enumerate(cfg['trips']):
        if t.get('from'): cur = (t['from']['lat'], t['from']['lon'])
        start_cc = C.at_stop(*cur)
        legs = []
        for s in t['stops']:
            A, B = cur, (s['lat'], s['lon'])
            mode = MODES.get(s.get('by', 'road'))
            if mode is None: raise SystemExit('trip "%s": unknown "by": %r (use road, flight, ferry)' % (t['name'], s.get('by')))
            if mode == 'f': pts = gc_arc(A, B, max(24, int(hav(A, B) / 40)))
            elif mode == 's': pts = [(A[0] + (B[0] - A[0]) * i / 20, A[1] + (B[1] - A[1]) * i / 20) for i in range(21)]
            else:
                r = osrm(A, B) if routing else None
                pts = thin([A] + r + [B], 0.5) if r else [(A[0] + (B[0] - A[0]) * i / 20, A[1] + (B[1] - A[1]) * i / 20) for i in range(21)]
            km = sum(hav(p, q) for p, q in zip(pts, pts[1:]))
            prevc = legs[-1]['cc'][-1] if legs else start_cc
            endc = s.get('country') or C.at_stop(*B) or prevc
            if mode == 'f': cc = [None] * len(pts); cc[0] = prevc; cc[-1] = endc
            elif mode == 's': cc = [prevc] * (len(pts) - 1) + [endc]
            else:
                cc = []; pc = prevc; lastp = None
                for p in pts:
                    if lastp is None or hav(lastp, p) > 1.5: pc = C.at(*p) or pc; lastp = p
                    cc.append(pc)
                cc[-1] = endc
            legs.append(dict(to=s['name'], label=s.get('label', True), mode=mode, pts=pts, cc=cc, km=km))
            cur = B
        # only countries with an actual stop count; places merely driven through are ignored
        ok = {start_cc} | {l['cc'][-1] for l in legs}; prev = start_cc
        for l in legs:
            for i, c in enumerate(l['cc']):
                if c is None: continue
                if c not in ok: l['cc'][i] = prev
                else: prev = c
        T = dict(name=t['name'], dates=t.get('dates', ''), color=t.get('color') or PALETTE[ti % len(PALETTE)], seconds=t.get('seconds'),
                 legs=legs, km=sum(l['km'] for l in legs), start=(t['from']['lat'], t['from']['lon']) if t.get('from') else None, start_cc=start_cc)
        trips.append(T)
        if verbose:
            seq = [start_cc]
            for l in legs:
                for c in l['cc']:
                    if c and seq[-1] != c: seq.append(c)
            print('%-34s %-16s %7.0f km  %s' % (t['name'], T['dates'], T['km'], ' '.join(x or '?' for x in seq)))
    return trips, C.names


# ============================================================ timeline / camera
def smooth(u):
    return u * u * (3 - 2 * u)


def gauss(v, sig):
    r = int(sig * 3); ker = [math.exp(-0.5 * (k / sig) ** 2) for k in range(-r, r + 1)]
    out = []
    for i in range(len(v)):
        s = w = 0.0
        for k in range(-r, r + 1):
            j = min(len(v) - 1, max(0, i + k)); s += v[j] * ker[k + r]; w += ker[k + r]
        out.append(s / w)
    return out


class Scene:
    """Everything needed to render any frame; rebuilt identically in every worker process."""

    def __init__(self, cfg, routing=True, verbose=False):
        self.cfg = cfg
        self.W, self.H = cfg.get('width', 1920), cfg.get('height', 1080)
        self.FPS = cfg.get('fps', 30)
        self.portrait = self.H > self.W
        if self.portrait:  # vertical video (Instagram Reel, TikTok, Shorts): HUD on top, legend and flags below the map
            self.k = self.W / 1080
            self.OX, self.OY = 0.0, 790 * self.k - self.H / 2
            self.fit, self.fit_outro = (0.62, 0.27), (0.82, 0.30)
        else:
            self.k = self.H / 1080
            self.OX, self.OY = 190 * self.k, -20 * self.k
            self.fit, self.fit_outro = (0.40, 0.42), (0.52, 0.58)
        self.ZMIN, self.ZMAX = 2.3, float(cfg.get('max_zoom', 8.4))
        self.trips, self.names = build_routes(cfg, routing, verbose)
        self.home = merc(cfg['home']['lat'], cfg['home']['lon'])
        self._timeline()

    def _timeline(self):
        cfg, trips, FPS, W, H = self.cfg, self.trips, self.FPS, self.W, self.H
        INTRO, GAP, OUT_A, OUT_B = cfg.get('intro_seconds', 1.3), cfg.get('gap_seconds', 0.12), 1.4, 2.3
        self.INTRO, self.GAP = INTRO, GAP
        for t in trips:
            t['rgb'] = rgb(t['color'])
            for l in t['legs']:
                l['m'] = [merc(*p) for p in l['pts']]
                cum = [0.0]
                for (ax, ay), (bx, by) in zip(l['m'], l['m'][1:]): cum.append(cum[-1] + math.hypot(bx - ax, by - ay))
                l['cum'] = cum
                xs = [p[0] for p in l['m']]; ys = [p[1] for p in l['m']]
                l['bb'] = (min(xs), min(ys), max(xs), max(ys))
                l['w'] = 0.6 + l['km'] ** 0.45 / 4
                l['pause'] = 0.7 if l['label'] else 0.0
            nl = len({l['to'] for l in t['legs'] if l['label']})
            t['auto'] = 0.5 + 0.03 * math.sqrt(t['km']) + 0.3 * nl
        # fit trip durations into the requested total
        total = cfg.get('duration', 58.0)
        nI, nG, nA, nB = int(INTRO * FPS), int(round(GAP * FPS)), int(OUT_A * FPS), int(OUT_B * FPS)
        budget = int(total * FPS) - nI - nA - nB - nG * len(trips) - sum(int(round(t['seconds'] * FPS)) for t in trips if t['seconds'])
        free = sum(t['auto'] for t in trips if not t['seconds'])
        for t in trips:
            t['n'] = int(round(t['seconds'] * FPS)) if t['seconds'] else max(6, int(t['auto'] / free * budget))
            t['dur'] = t['n'] / FPS
            tw = sum(l['w'] + l['pause'] for l in t['legs']); k = t['dur'] / tw; tt = 0
            for l in t['legs']:
                l['t0'] = tt; l['t1'] = tt + l['w'] * k; tt = l['t1'] + l['pause'] * k
        frames = []
        first = trips[0]
        pos0 = merc(*first['start']) if first['start'] else self.home
        cc = first['start_cc']
        for _ in range(nI): frames.append(dict(ph='intro', trip=-1, pos=pos0, km=0.0, cc=cc))
        kmdone = 0.0; self.tstart = []; self.tend = []
        for ti, t in enumerate(trips):
            n = t['n']; self.tstart.append(len(frames))
            if t['start_cc']: cc = t['start_cc']
            for i in range(n):
                tau = (i + 1) / n * t['dur']
                li = len(t['legs']) - 1
                for j, l in enumerate(t['legs']):
                    if tau < l['t1'] or j == li or tau < t['legs'][j + 1]['t0']: li = j; break
                l = t['legs'][li]
                u = max(0.0, min(1.0, (tau - l['t0']) / (l['t1'] - l['t0'])))
                f = smooth(u) if l['mode'] == 'f' else u
                d = f * l['cum'][-1]
                pi = min(len(l['m']) - 2, max(0, bisect.bisect_right(l['cum'], d) - 1))
                seg = l['cum'][pi + 1] - l['cum'][pi]; r = (d - l['cum'][pi]) / seg if seg > 0 else 0
                a, b = l['m'][pi], l['m'][pi + 1]
                c = l['cc'][-1] if f >= 1 else l['cc'][pi]
                if c: cc = c
                frames.append(dict(ph='trip', trip=ti, leg=li, f=f, pi=pi, pos=(a[0] + (b[0] - a[0]) * r, a[1] + (b[1] - a[1]) * r),
                                   km=kmdone + sum(x['km'] for x in t['legs'][:li]) + f * l['km'], cc=cc, tau=tau))
            self.tend.append(len(frames)); kmdone += t['km']
            for _ in range(nG): frames.append(dict(ph='gap', trip=ti, pos=frames[-1]['pos'], km=kmdone, cc=cc))
        allp = [p for t in trips for l in t['legs'] for p in l['m']] + [self.home]
        hl = (cfg['home']['lat'], cfg['home']['lon'])
        near = [merc(*p) for t in trips for l in t['legs'] for p in l['pts'] if hav(p, hl) < 2800] + [self.home]
        bbx = lambda ps: (min(p[0] for p in ps), min(p[1] for p in ps), max(p[0] for p in ps), max(p[1] for p in ps))
        for i in range(nA + nB):
            frames.append(dict(ph='outro', trip=len(trips) - 1, pos=frames[-1]['pos'], km=kmdone, cc=cc, bb=bbx(near) if i < nA else bbx(allp), oi=i))
        NF = len(frames)
        back, fwd = int(0.8 * FPS), int(1.3 * FPS)
        tx, ty, tz = [], [], []
        for i, fr in enumerate(frames):
            if fr['ph'] == 'outro': x0, y0, x1, y1 = fr['bb']; fx, fy = self.fit_outro
            else:
                ps = [frames[j]['pos'] for j in range(max(0, i - back), min(NF, i + fwd + 1)) if frames[j]['ph'] != 'outro']
                x0, y0, x1, y1 = bbx(ps); fx, fy = self.fit
            sx, sy = max(x1 - x0, 1e-9), max(y1 - y0, 1e-9)
            z = math.log2(min(W * fx / (256 * sx), H * fy / (256 * sy)))
            tx.append((x0 + x1) / 2); ty.append((y0 + y1) / 2)
            tz.append(max(self.ZMIN, min(self.ZMAX if fr['ph'] != 'intro' else min(5.2, self.ZMAX), z)))
        tz = gauss(gauss(tz, 0.45 * FPS), 0.25 * FPS); tx = gauss(tx, 0.4 * FPS); ty = gauss(ty, 0.4 * FPS)
        for i, fr in enumerate(frames): fr['cam'] = (tx[i], ty[i], tz[i])
        C = Countries()
        homecc = C.at_stop(cfg['home']['lat'], cfg['home']['lon'])
        self.events = []; self.flags = [(homecc, -1000)] if homecc else []
        prev = frames[0]['cc']
        if prev and prev != homecc: self.flags.append((prev, -1000))
        for i, fr in enumerate(frames):
            if fr['cc'] != prev:
                prev = fr['cc']; self.events.append((i, prev, fr['trip']))
                if prev not in [f[0] for f in self.flags]: self.flags.append((prev, i))
        self.frames = frames

    # ---- map view
    def view(self, cam):
        cx, cy, z = cam; S = 256 * 2 ** z
        return S, cx * S - (self.W / 2 + self.OX), cy * S - (self.H / 2 + self.OY)

    def tiles_for(self, cam):
        S, X0, Y0 = self.view(cam)
        tz = int(max(2, min(11, math.floor(cam[2] + 0.5)))); k = 2 ** tz * 256 / S
        return (tz, k, int(math.floor(X0 * k / 256)), int(math.floor((X0 + self.W) * k / 256)),
                int(math.floor(Y0 * k / 256)), int(math.floor((Y0 + self.H) * k / 256)), 2 ** tz)

    def needed_tiles(self):
        need = set()
        for fr in self.frames:
            tz, k, tx0, tx1, ty0, ty1, n = self.tiles_for(fr['cam'])
            for x in range(tx0, tx1 + 1):
                for y in range(ty0, ty1 + 1):
                    if 0 <= y < n: need.add((tz, x % n, y))
        return need

    def prefetch(self):
        need = sorted(self.needed_tiles())
        missing = [t for t in need if not os.path.exists(tile_path(*t))]
        if missing: print('downloading %d map tiles (%d cached)...' % (len(missing), len(need) - len(missing)))
        with ThreadPoolExecutor(8) as ex: ok = list(ex.map(fetch_tile, missing))
        if not all(ok): print('warning: %d tiles could not be downloaded (shown as dark squares)' % ok.count(False))
        for c, _ in self.flags:
            try: download(FLAG_URL % c, os.path.join(CACHE, 'flags', c + '.png'))
            except Exception as e: print('warning: no flag for', c, e)
        download(NE_URL % '10m', os.path.join(CACHE, 'ne10.geojson'))


def tile_path(z, x, y):
    return os.path.join(CACHE, 'tiles', str(z), '%d_%d.jpg' % (x, y))


def fetch_tile(t):
    try: download(TILE_URL.format(z=t[0], x=t[1], y=t[2]), tile_path(*t), timeout=40); return True
    except Exception: return False


# ============================================================ renderer
class Renderer:
    def __init__(self, sc):
        import cairo
        from PIL import Image
        self.cairo, self.Image, self.sc = cairo, Image, sc
        self.borders = []
        for ft in json.load(open(os.path.join(CACHE, 'ne50.geojson')))['features']:
            g = ft['geometry']
            for po in (g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]):
                ring = [merc(c[1], c[0]) for c in po[0]]
                xs = [p[0] for p in ring]; ys = [p[1] for p in ring]
                self.borders.append((min(xs), min(ys), max(xs), max(ys), ring))
        used = {e[1] for e in sc.events}
        self.shapes = {}
        for ft in json.load(open(os.path.join(CACHE, 'ne10.geojson')))['features']:
            iso = (ft['properties'].get('ISO_A2_EH') or '').lower()
            if iso not in used: continue
            g = ft['geometry']; out = []
            for po in (g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]):
                for r in po: out.append([merc(c[1], c[0]) for c in r[::max(1, len(r) // 2500)]])
            self.shapes[iso] = out
        self.flagimg = {}
        for c, _ in sc.flags:
            src = os.path.join(CACHE, 'flags', c + '.png'); dst = os.path.join(CACHE, 'flags', c + '_rgba.png')
            if os.path.exists(src):
                if not os.path.exists(dst): Image.open(src).convert('RGBA').save(dst)
                self.flagimg[c] = cairo.ImageSurface.create_from_png(dst)
        self.fontfam = sc.cfg.get('font', 'Montserrat')
        self.tile = lru_cache(maxsize=400)(self._tile)

    def _tile(self, z, x, y):
        try: return self.Image.open(tile_path(z, x, y)).convert('RGB')
        except Exception: return self.Image.new('RGB', (256, 256), (8, 12, 20))

    def basemap(self, cam):
        sc, Image = self.sc, self.Image
        tz, k, tx0, tx1, ty0, ty1, n = sc.tiles_for(cam); S, X0, Y0 = sc.view(cam)
        mos = Image.new('RGB', ((tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256), (6, 10, 18))
        for x in range(tx0, tx1 + 1):
            for y in range(ty0, ty1 + 1):
                if 0 <= y < n: mos.paste(self.tile(tz, x % n, y), ((x - tx0) * 256, (y - ty0) * 256))
        return mos.transform((sc.W, sc.H), Image.AFFINE, (k, 0, X0 * k - tx0 * 256, 0, k, Y0 * k - ty0 * 256), Image.BICUBIC)

    # ---- drawing primitives (all sizes in 1080p units, scaled by sc.k)
    def font(self, ctx, size, weight='Regular'):
        cairo = self.cairo
        if self.fontfam == 'Montserrat':  # has real weight-named families
            fam = 'Montserrat' if weight in ('Regular', 'Bold') else 'Montserrat ' + weight
            bold = weight == 'Bold'
        else:
            fam = self.fontfam; bold = weight in ('Bold', 'SemiBold', 'ExtraBold')
        ctx.select_font_face(fam, cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD if bold else cairo.FONT_WEIGHT_NORMAL)
        ctx.set_font_size(size * self.sc.k)

    def text(self, ctx, s, x, y, col=(1, 1, 1), a=1.0, align='l', halo=0.0, spacing=0.0):
        cairo = self.cairo
        if spacing:
            sp = spacing * self.sc.k
            wtot = sum(ctx.text_extents(ch).x_advance + sp for ch in s) - sp
            if align == 'r': x -= wtot
            elif align == 'c': x -= wtot / 2
            for ch in s:
                self.text(ctx, ch, x, y, col, a, 'l', halo); x += ctx.text_extents(ch).x_advance + sp
            return wtot
        e = ctx.text_extents(s)
        if align == 'r': x -= e.x_advance
        elif align == 'c': x -= e.x_advance / 2
        if halo:
            ctx.move_to(x, y); ctx.text_path(s); ctx.set_source_rgba(0, 0, 0, 0.75 * a); ctx.set_line_width(halo * self.sc.k)
            ctx.set_line_join(cairo.LINE_JOIN_ROUND); ctx.stroke()
        ctx.move_to(x, y); ctx.set_source_rgba(col[0], col[1], col[2], a); ctx.show_text(s); ctx.new_path()
        return e.x_advance

    @staticmethod
    def rrect(ctx, x, y, w, h, r):
        ctx.new_sub_path()
        ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0); ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
        ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi); ctx.arc(x + r, y + r, r, math.pi, 1.5 * math.pi); ctx.close_path()

    def flag(self, ctx, iso, x, y, h, a=1.0, scale=1.0):
        img = self.flagimg.get(iso); k = self.sc.k
        if img is None:
            w = h * 1.5; self.rrect(ctx, x, y, w, h, 5 * k); ctx.set_source_rgba(0.4, 0.4, 0.4, a); ctx.fill()
            self.font(ctx, 16, 'Bold'); self.text(ctx, iso.upper(), x + w / 2, y + h * 0.65, a=a, align='c'); return w
        s = h / img.get_height(); w = img.get_width() * s
        ctx.save(); ctx.translate(x + w / 2, y + h / 2); ctx.scale(scale, scale); ctx.translate(-w / 2, -h / 2)
        self.rrect(ctx, 0, 0, w, h, 5 * k); ctx.clip_preserve()
        ctx.save(); ctx.scale(s, s); ctx.set_source_surface(img, 0, 0); ctx.paint_with_alpha(a); ctx.restore()
        ctx.set_source_rgba(1, 1, 1, 0.75 * a); ctx.set_line_width(2.5 * k); ctx.stroke(); ctx.restore()
        return w

    @staticmethod
    def fmt_km(v):
        return '{:,}'.format(int(round(v))).replace(',', ' ')

    def render(self, i):
        cairo, sc = self.cairo, self.sc
        W, H, FPS, k = sc.W, sc.H, sc.FPS, sc.k
        trips, frames, events, flags, cfg = sc.trips, sc.frames, sc.events, sc.flags, sc.cfg
        fr = frames[i]; cam = fr['cam']; S, X0, Y0 = sc.view(cam); z = cam[2]
        buf = bytearray(self.basemap(cam).convert('RGBA').tobytes('raw', 'BGRA'))
        surf = cairo.ImageSurface.create_for_data(buf, cairo.FORMAT_RGB24, W, H, W * 4)
        ctx = cairo.Context(surf)
        ctx.set_source_rgba(0.01, 0.03, 0.08, 0.30); ctx.paint()
        vx0, vy0, vx1, vy1 = X0 / S, Y0 / S, (X0 + W) / S, (Y0 + H) / S
        text, font = self.text, self.font

        def geo(): ctx.save(); ctx.translate(-X0, -Y0); ctx.scale(S, S)

        def path(pts):
            ctx.move_to(*pts[0])
            for p in pts[1:]: ctx.line_to(*p)

        def scr(p): return p[0] * S - X0, p[1] * S - Y0

        # borders
        geo()
        for bx0, by0, bx1, by1, ring in self.borders:
            if bx1 < vx0 or bx0 > vx1 or by1 < vy0 or by0 > vy1: continue
            if (bx1 - bx0) * S < 3 and (by1 - by0) * S < 3: continue
            path(ring); ctx.close_path()
        ctx.restore(); ctx.set_line_width(1.1 * k); ctx.set_source_rgba(1, 1, 1, 0.34); ctx.stroke()

        # country flash on border crossing
        for (ei, iso, ti) in events:
            dt = (i - ei) / FPS
            if 0 <= dt < 1.5 and iso in self.shapes:
                env = min(1, dt / 0.08) * (1 - dt / 1.5) ** 1.6; pulse = 0.75 + 0.25 * math.cos(dt * 2 * math.pi * 2.2)
                c = trips[ti]['rgb']
                geo()
                for ring in self.shapes[iso]: path(ring); ctx.close_path()
                ctx.restore(); ctx.set_fill_rule(cairo.FILL_RULE_EVEN_ODD)
                ctx.set_source_rgba(c[0], c[1], c[2], 0.50 * env * pulse); ctx.fill_preserve()
                ctx.set_source_rgba(1, 1, 1, 0.9 * env); ctx.set_line_width((2 + 3 * env) * k); ctx.set_line_join(cairo.LINE_JOIN_ROUND); ctx.stroke()

        # routes
        cur = fr['trip']
        ctx.set_line_join(cairo.LINE_JOIN_ROUND); ctx.set_line_cap(cairo.LINE_CAP_ROUND)
        lw = (3.2 if z > 4 else 2.4) * k

        def stroke_leg(l, c, a, upto=None, head=None):
            bb = l['bb']
            if bb[2] < vx0 or bb[0] > vx1 or bb[3] < vy0 or bb[1] > vy1: return
            geo(); path(l['m'] if upto is None else l['m'][:upto + 1])
            if head: ctx.line_to(*head)
            ctx.restore()
            ctx.set_dash([]); ctx.set_source_rgba(0, 0, 0, 0.45 * a); ctx.set_line_width(lw + 3 * k); ctx.stroke_preserve()
            if l['mode'] != 'd': ctx.set_dash([9 * k, 8 * k]); ctx.set_line_width(lw * 0.8)
            else: ctx.set_line_width(lw)
            ctx.set_source_rgba(c[0], c[1], c[2], a); ctx.stroke(); ctx.set_dash([])

        for ti, t in enumerate(trips):
            if ti > cur or fr['ph'] == 'intro': break
            done = ti < cur or fr['ph'] in ('gap', 'outro')
            for li, l in enumerate(t['legs']):
                if done or li < fr['leg']: stroke_leg(l, t['rgb'], 0.80 if (done and fr['ph'] != 'outro') else 0.95)
                elif li == fr['leg']: stroke_leg(l, t['rgb'], 1.0, fr['pi'], fr['pos'])

        # home marker
        hx, hy = scr(sc.home); placed = []
        ctx.new_path(); ctx.arc(hx, hy, 6 * k, 0, 7); ctx.set_source_rgba(1, 1, 1, 1); ctx.fill_preserve()
        ctx.set_source_rgba(0, 0, 0, 0.8); ctx.set_line_width(2 * k); ctx.stroke()
        if z > 4.3 and fr['ph'] != 'outro':
            font(ctx, 19, 'SemiBold'); tw = text(ctx, cfg['home']['name'], hx + 11 * k, hy - 9 * k, a=min(1, (z - 4.3) * 2), halo=4)
            placed.append((hx + 8 * k, hy - 30 * k, hx + 14 * k + tw, hy - 4 * k))

        # stops and labels of the current trip
        if cur >= 0 and fr['ph'] != 'outro':
            t = trips[cur]; fade = 1.0
            if fr['ph'] == 'gap': fade = max(0.0, 1 - (i - sc.tend[cur]) / max(1, sc.GAP * FPS))
            seen = set(); upto = fr['leg'] if fr['ph'] == 'trip' else len(t['legs'])
            for li, l in enumerate(t['legs']):
                if not l['label'] or l['to'] in seen or l['to'] == cfg['home']['name']: continue
                if not (li < upto or (li == upto and fr['f'] >= 1)): continue
                seen.add(l['to']); x, y = scr(l['m'][-1])
                if not (-50 < x < W + 50 and -50 < y < H + 50): continue
                a = fade if fr['ph'] != 'trip' else min(1.0, max(0.0, (fr['tau'] - l['t1']) / 0.2 + 0.2))
                ctx.new_path(); ctx.arc(x, y, 5.5 * k, 0, 7); ctx.set_source_rgba(1, 1, 1, a); ctx.fill_preserve()
                ctx.set_source_rgba(*t['rgb'], a); ctx.set_line_width(2.5 * k); ctx.stroke()
                font(ctx, 20, 'SemiBold'); tw = ctx.text_extents(l['to']).x_advance
                for (lx, ly) in ((x + 11 * k, y - 9 * k), (x + 11 * k, y + 24 * k), (x - 11 * k - tw, y - 9 * k), (x - 11 * k - tw, y + 24 * k),
                                 (x - tw / 2, y - 16 * k), (x - tw / 2, y + 32 * k)):
                    r = (lx - 4 * k, ly - 20 * k, lx + tw + 4 * k, ly + 6 * k)
                    if not any(r[0] < q[2] and r[2] > q[0] and r[1] < q[3] and r[3] > q[1] for q in placed):
                        placed.append(r); text(ctx, l['to'], lx, ly, a=a, halo=4); break

        # travelling dot
        if fr['ph'] in ('trip', 'gap', 'intro') and (cur >= 0 or trips[0]['start']):
            c = trips[max(cur, 0)]['rgb']; x, y = scr(fr['pos']); rad = (30 + 5 * math.sin(i * 0.35)) * k
            gr = cairo.RadialGradient(x, y, 2, x, y, rad)
            gr.add_color_stop_rgba(0, c[0], c[1], c[2], 0.75); gr.add_color_stop_rgba(1, c[0], c[1], c[2], 0)
            ctx.set_source(gr); ctx.new_path(); ctx.arc(x, y, rad, 0, 7); ctx.fill()
            ctx.arc(x, y, 8 * k, 0, 7); ctx.set_source_rgb(1, 1, 1); ctx.fill_preserve()
            ctx.set_source_rgb(*c); ctx.set_line_width(4 * k); ctx.stroke()

        # ------------------------------------------------ HUD
        def grad(x0, y0, x1, y1, a0, a1, rect):
            g = cairo.LinearGradient(x0, y0, x1, y1); g.add_color_stop_rgba(0, 0, 0, 0, a0); g.add_color_stop_rgba(1, 0, 0, 0, a1)
            ctx.set_source(g); ctx.rectangle(*rect); ctx.fill()
        P = lambda v: v * k
        pt = sc.portrait
        n = len(trips)
        if pt:
            # y positions in 1080-wide units; the top ~250 and bottom ~330 are left for the app's own overlays
            lrows = (n + 1) // 2 if n > 9 else n; lrow = 30.0; lfs = 17.0
            Y = dict(title=278, name=338, dates=376, kmlabel=278, km=352, toast=420, legend=1150, flags=1150 + lrows * lrow + 38)
            grad(0, 0, 0, P(540), 0.86, 0, (0, 0, W, P(540)))
            grad(0, P(1010), 0, P(1170), 0, 0.84, (0, P(1010), W, P(160)))
            ctx.set_source_rgba(0, 0, 0, 0.84); ctx.rectangle(0, P(1170), W, H - P(1170)); ctx.fill()
            namew, kmsize, kmusize = 560, 60, 28
        else:
            lrows = n; lrow = min(36.0, 640.0 / max(1, n)); lfs = 19 if lrow >= 34 else max(13, lrow * 0.56)
            Y = dict(title=66, name=128, dates=166, kmlabel=62, km=132, toast=64, legend=232, flags=1080 - 92)
            grad(0, 0, P(600), 0, 0.74, 0, (0, 0, P(600), H))
            grad(0, H - P(190), 0, H, 0, 0.78, (0, H - P(190), W, P(190)))
            grad(0, 0, 0, P(170), 0.55, 0, (0, 0, W, P(170)))
            namew, kmsize, kmusize = 520, 76, 34

        def fitted(txt, size, weight, maxw, lo=20):
            font(ctx, size, weight)
            while ctx.text_extents(txt).x_advance > P(maxw) and size > lo: size -= 2; font(ctx, size, weight)

        font(ctx, 21, 'SemiBold'); text(ctx, cfg.get('title', 'MY TRAVELS').upper(), P(50), P(Y['title']), a=0.85, spacing=4)
        if fr['ph'] == 'outro':
            a = min(1, fr['oi'] / 12)
            fitted(cfg.get('outro_title', 'A year on the road'), 46, 'Bold', namew + 22); text(ctx, cfg.get('outro_title', 'A year on the road'), P(50), P(Y['name']), a=a)
            font(ctx, 24, 'Medium'); text(ctx, '%d trips  ·  home base %s' % (n, cfg['home']['name']), P(50), P(Y['dates']), a=0.85 * a)
        elif cur >= 0:
            t = trips[cur]; a = min(1, (i - sc.tstart[cur] + 1) / 8)
            ctx.set_source_rgba(*t['rgb'], a); self.rrect(ctx, P(50), P(Y['name'] - 38), P(7), P(82), P(3.5)); ctx.fill()
            fitted(t['name'], 40, 'Bold', namew); text(ctx, t['name'], P(72), P(Y['name']), a=a)
            font(ctx, 24, 'Medium'); text(ctx, t['dates'], P(72), P(Y['dates']), col=t['rgb'], a=a)
        else:
            lab = cfg['home'].get('label', cfg['home']['name'])
            fitted(lab, 46, 'Bold', namew + 22); text(ctx, lab, P(50), P(Y['name']))
            font(ctx, 24, 'Medium'); text(ctx, 'home base', P(50), P(Y['dates']), a=0.85)
        # legend (two columns in portrait when there are many trips)
        colw = 425 if pt else 470
        for ti, t in enumerate(trips):
            if ti > cur: break
            col, rw = (ti // lrows, ti % lrows)
            x0 = 50 + col * (colw + 22); y = Y['legend'] + rw * lrow
            a = min(1, (i - sc.tstart[ti] + 1) / 8); active = ti == cur and fr['ph'] == 'trip'
            ctx.new_path(); ctx.arc(P(x0 + 10), P(y - lfs * 0.36), P(lfs * 0.42), 0, 7); ctx.set_source_rgba(*t['rgb'], a); ctx.fill()
            font(ctx, lfs, 'SemiBold' if active else 'Regular'); text(ctx, t['name'], P(x0 + 32), P(y), a=a * (1.0 if active else 0.78))
            km = t['km'] if not active else fr['km'] - sum(x['km'] for x in trips[:ti])
            font(ctx, lfs * 0.9, 'Medium')
            text(ctx, self.fmt_km(km) + ' km', P(x0 + colw), P(y), col=t['rgb'] if active else (1, 1, 1), a=a * (1.0 if active else 0.6), align='r')
        # km counter with fixed-width digits
        font(ctx, 20 if not pt else 17, 'SemiBold'); text(ctx, 'DISTANCE TRAVELLED', W - P(52), P(Y['kmlabel']), a=0.8, align='r', spacing=3)
        font(ctx, kmusize, 'Bold'); kmw = ctx.text_extents(' km').x_advance; text(ctx, ' km', W - P(52), P(Y['km']), a=0.9, align='r')
        font(ctx, kmsize, 'Bold'); dw = max(ctx.text_extents(d).x_advance for d in '0123456789'); x = W - P(52) - kmw
        for ch in reversed(self.fmt_km(fr['km'])):
            if ch == ' ': x -= dw * 0.32; continue
            x -= dw; e = ctx.text_extents(ch); text(ctx, ch, x + (dw - e.x_advance) / 2, P(Y['km']))
        # flags (wrapping onto further rows when they do not fit)
        shown = [(c, fi) for c, fi in flags if fi <= i]
        font(ctx, 19 if not pt else 17, 'SemiBold'); wl = text(ctx, cfg.get('flags_title', 'COUNTRIES & TERRITORIES'), P(50), P(Y['flags'] - 16), a=0.8, spacing=3)
        font(ctx, 24 if not pt else 21, 'Bold'); text(ctx, str(len(shown)), P(50) + wl + P(16), P(Y['flags'] - 15))
        fh = 36 if pt else (46 if len(flags) <= 20 else 46 * 20 / len(flags)); gap = 13 * fh / 46
        x = P(50); fy = P(Y['flags'])
        for c, fi in shown:
            im = self.flagimg.get(c); fw = P(fh) * (im.get_width() / im.get_height() if im else 1.5)
            if x + fw > W - P(150 if pt else 40): x = P(50); fy += P(fh + gap)
            dt = (i - fi) / FPS; s2 = 1.0
            if 0 <= dt < 0.45:
                u = dt / 0.45; s2 = 1 + 0.6 * math.sin(u * math.pi) * (1 - u) if u > 0.25 else u / 0.25 * 1.32
            x += self.flag(ctx, c, x, fy, P(fh), 1.0, max(0.05, s2)) + P(gap)
        # toast naming the country just entered
        for m, (ei, iso, ti) in enumerate(events):
            dt = (i - ei) / FPS
            if 0 <= dt < 1.3 and not (m + 1 < len(events) and events[m + 1][0] <= i):
                a = min(1, dt / 0.12) * min(1, (1.3 - dt) / 0.3)
                font(ctx, 30, 'Bold'); name = sc.names.get(iso, iso).upper()
                tw = sum(ctx.text_extents(ch).x_advance + P(3) for ch in name)
                im = self.flagimg.get(iso); fw = P(40) * (im.get_width() / im.get_height() if im else 1.5)
                tot = fw + P(16) + tw + P(44); bx = (W + 2 * sc.OX) / 2 - tot / 2; by = P(Y['toast']) - P(14) * (1 - a)
                self.rrect(ctx, bx, by, tot, P(66), P(33)); ctx.set_source_rgba(0.03, 0.05, 0.09, 0.78 * a); ctx.fill_preserve()
                ctx.set_source_rgba(*trips[ti]['rgb'], a); ctx.set_line_width(P(2.5)); ctx.stroke()
                self.flag(ctx, iso, bx + P(22), by + P(13), P(40), a)
                font(ctx, 30, 'Bold'); text(ctx, name, bx + P(22) + fw + P(16), by + P(44), a=a, spacing=3)
        if fr['ph'] == 'intro':
            a = min(1, (sc.INTRO * FPS - i) / 10); cy = H / 2 + sc.OY
            font(ctx, 150, 'ExtraBold'); text(ctx, str(cfg.get('intro_title', cfg.get('year', ''))), W / 2 + sc.OX, cy - P(100), a=a, align='c', halo=10)
            font(ctx, 40, 'SemiBold'); text(ctx, cfg.get('intro_subtitle', 'A YEAR OF TRAVEL'), W / 2 + sc.OX, cy - P(42), a=a, align='c', halo=6, spacing=8)
        if pt:
            font(ctx, 11.5, 'Regular'); parts = ATTRIBUTION.split('  ·  ')
            text(ctx, parts[0], W / 2, H - P(30), a=0.55, align='c'); text(ctx, '  ·  '.join(parts[1:]), W / 2, H - P(13), a=0.55, align='c')
        else:
            font(ctx, 13, 'Regular'); text(ctx, ATTRIBUTION, W - P(20), H - P(12), a=0.6, align='r')
        surf.flush()
        return bytes(buf)

    def still(self, i):
        return self.Image.frombuffer('RGBA', (self.sc.W, self.sc.H), self.render(i), 'raw', 'BGRA', 0, 1).convert('RGB')


_R = None


def _chunk(args):
    global _R
    cfg, routing, k, a, b, out, crf = args
    if _R is None: _R = Renderer(Scene(cfg, routing))
    sc = _R.sc
    p = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', '%dx%d' % (sc.W, sc.H), '-r', str(sc.FPS),
                          '-i', '-', '-c:v', 'libx264', '-preset', 'medium', '-crf', str(crf), '-pix_fmt', 'yuv420p', '-threads', '2', out],
                         stdin=subprocess.PIPE)
    for i in range(a, b): p.stdin.write(_R.render(i))
    p.stdin.close()
    if p.wait() != 0: raise RuntimeError('ffmpeg failed')
    return out


# ============================================================ draft (Google Timeline -> trips.json)
def parse_ll(v):
    if isinstance(v, dict): v = v.get('latLng') or v.get('point') or ''
    v = v.replace('geo:', '').replace('°', '')
    a, b = v.split(','); return float(a), float(b)


def parse_time(s):
    return datetime.fromisoformat(s.replace('Z', '+00:00')).astimezone(timezone.utc)


def timeline_points(fn, year):
    d = json.load(open(fn))
    segs = d.get('semanticSegments', []) if isinstance(d, dict) else d
    pts = []; acts = []
    for x in segs:
        try:
            s, e = parse_time(x['startTime']), parse_time(x['endTime'])
            if e.year < year or s.year > year: continue
            if 'timelinePath' in x:
                for p in x['timelinePath']:
                    t = parse_time(p['time']) if 'time' in p else s + timedelta(minutes=float(p.get('durationMinutesOffsetFromStartTime', 0)))
                    pts.append((t, parse_ll(p['point'])))
            elif 'visit' in x:
                q = parse_ll(x['visit']['topCandidate']['placeLocation']); pts.append((s, q)); pts.append((e, q))
            elif 'activity' in x:
                a = x['activity']
                if 'start' in a and 'end' in a: pts.append((s, parse_ll(a['start']))); pts.append((e, parse_ll(a['end'])))
                acts.append((s, e, (a.get('topCandidate') or {}).get('type', '').lower()))
        except Exception:
            continue
    pts = [p for p in pts if p[0].year == year]; pts.sort(key=lambda p: p[0])
    return pts, acts


class Gazetteer:
    def __init__(self):
        fn = download(GEONAMES_URL, os.path.join(CACHE, 'cities15000.zip'))
        self.grid = {}
        with zipfile.ZipFile(fn) as z:
            for line in io.TextIOWrapper(z.open('cities15000.txt'), encoding='utf-8'):
                c = line.rstrip('\n').split('\t')
                lat, lon, pop = float(c[4]), float(c[5]), int(c[14] or 0)
                self.grid.setdefault((int(math.floor(lat)), int(math.floor(lon))), []).append((c[1], lat, lon, pop))

    def name(self, lat, lon):
        cand = []
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for n, la, lo, pop in self.grid.get((int(math.floor(lat)) + dy, int(math.floor(lon)) + dx), []):
                    d = hav((lat, lon), (la, lo))
                    if d < 45: cand.append((d - 6 * math.log10(max(pop, 1000)), n, la, lo))
        if not cand: return '%.2f, %.2f' % (lat, lon), lat, lon
        _, n, la, lo = min(cand); return n, la, lo


def fmt_dates(a, b):
    M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    if a.date() == b.date(): return '%d %s' % (a.day, M[a.month - 1])
    if a.month == b.month: return '%d – %d %s' % (a.day, b.day, M[a.month - 1])
    return '%d %s – %d %s' % (a.day, M[a.month - 1], b.day, M[b.month - 1])


def cmd_draft(a):
    if not os.path.exists(a.timeline):
        raise SystemExit('%s not found. Put your Google Timeline export there or pass its path as the first argument.' % a.timeline)
    a.output = a.output or os.path.join(DATA_DIR, 'trips-%d.json' % a.year)
    if os.path.exists(a.output) and not a.force:
        raise SystemExit('%s already exists; it may contain your edits. Use --force to overwrite it or -o to write elsewhere.' % a.output)
    os.makedirs(os.path.dirname(os.path.abspath(a.output)), exist_ok=True)
    pts, acts = timeline_points(a.timeline, a.year)
    if not pts: raise SystemExit('no location points found for %d' % a.year)
    G = Gazetteer(); C = Countries()
    skip = {c.strip().lower() for c in (a.skip_country or '').split(',') if c.strip()}
    bad = skip - set(C.names)
    if bad: raise SystemExit('unknown country code(s): %s (use two-letter ISO codes such as sk, at)' % ', '.join(sorted(bad)))
    if a.home: home = tuple(float(v) for v in a.home.split(','))
    else:  # most common location of the year
        cnt = {}
        for t, q in pts: key = (round(q[0] * 10), round(q[1] * 10)); cnt[key] = cnt.get(key, 0) + 1
        kx = max(cnt, key=cnt.get); near = [q for t, q in pts if (round(q[0] * 10), round(q[1] * 10)) == kx]
        home = (sum(q[0] for q in near) / len(near), sum(q[1] for q in near) / len(near))
    hname, hla, hlo = G.name(*home); homec = (hla, hlo)
    print('home: %s (%.3f, %.3f), %d points in %d' % (hname, hla, hlo, len(pts), a.year))
    # away intervals
    runs = []
    for t, q in pts:
        away = hav(q, homec) > 30
        if runs and runs[-1]['away'] == away: runs[-1]['pts'].append((t, q))
        else: runs.append(dict(away=away, pts=[(t, q)]))
    aw = []
    for r in runs:
        if not r['away']: continue
        s, e = r['pts'][0][0], r['pts'][-1][0]
        if aw and (s - aw[-1]['e']) < timedelta(hours=6): aw[-1]['pts'] += r['pts']; aw[-1]['e'] = e
        else: aw.append(dict(s=s, e=e, pts=list(r['pts'])))
    trips = []
    for r in aw:
        far = max(hav(q, homec) for t, q in r['pts'])
        if far < a.min_km or (len(r['pts']) < 3 and r['e'] - r['s'] < timedelta(hours=1)): continue
        cl = []
        for t, q in r['pts']:
            if cl and hav(cl[-1]['q'], q) < 12: cl[-1]['e'] = t; cl[-1]['n'] += 1
            else: cl.append(dict(q=q, s=t, e=t, n=1))
        keep = set()
        for i, c in enumerate(cl):
            dwell = (c['e'] - c['s']).total_seconds() / 3600
            jump = (i + 1 < len(cl) and hav(c['q'], cl[i + 1]['q']) > 300) or (i > 0 and hav(c['q'], cl[i - 1]['q']) > 300)
            c['stay'] = dwell >= 1.0
            if c['stay'] or jump: keep.add(i)
        ks = sorted(keep)
        for a_, b_ in zip([None] + ks, ks + [None]):  # turnaround points of excursions without a long stop
            A = cl[a_]['q'] if a_ is not None else homec; B = cl[b_]['q'] if b_ is not None else homec
            best = None
            for j in range((a_ if a_ is not None else -1) + 1, b_ if b_ is not None else len(cl)):
                det = hav(A, cl[j]['q']) + hav(cl[j]['q'], B) - hav(A, B)
                if det > max(40, 0.5 * hav(A, B)) and (best is None or det > best[0]): best = (det, j)
            if best: keep.add(best[1]); cl[best[1]]['stay'] = True
        stops = []; prev = homec; prevt = r['s']
        ended_home = r['e'] < pts[-1][0] - timedelta(hours=1)
        seq = [cl[i] for i in sorted(keep)]
        for c in seq + ([dict(q=homec, s=r['e'], e=r['e'], home=True)] if ended_home else []):
            if c.get('home'): n, la, lo = hname, hla, hlo
            else: n, la, lo = G.name(*c['q'])
            if stops and stops[-1]['name'] == n:
                stops[-1]['label'] = stops[-1]['label'] or c.get('stay', False); prevt = c['e']; continue
            d = hav(prev, (la, lo)); hrs = max(0.05, (c['s'] - prevt).total_seconds() / 3600)
            between = {ty for s_, e_, ty in acts if s_ < c['s'] + timedelta(minutes=5) and e_ > prevt - timedelta(minutes=5)}
            if ('flying' in between and d > 350) or d >= 1500 or (d >= 500 and d / hrs >= 150): by = 'flight'
            elif any('ferry' in ty for ty in between) and d < 400: by = 'ferry'
            else: by = 'road'
            stops.append(dict(name=n, lat=round(la, 4), lon=round(lo, 4), by=by, label=bool(c.get('stay')) and not c.get('home')))
            prev = (la, lo); prevt = c['e']
        if not stops: continue
        visited = {C.at_stop(s['lat'], s['lon']) for s in stops} - {C.at_stop(*homec), None}
        if skip and visited and visited <= skip:
            print('  %-14s skipped (only %s)' % (fmt_dates(r['s'], r['e']), ', '.join(sorted(C.names.get(c, c) for c in visited)))); continue
        ccs = []
        for s in stops:
            cc = C.at_stop(s['lat'], s['lon'])
            if s['label'] and cc and cc != C.at_stop(*homec) and cc not in ccs: ccs.append(cc)
        labelled = [s for s in stops if s['label']]
        if len(ccs) > 1: nn = [C.names[c] for c in ccs[:4]]; nm = ', '.join(nn[:-1]) + ' & ' + nn[-1]
        elif len(labelled) == 1: nm = labelled[0]['name']
        elif ccs: nm = C.names[ccs[0]]
        else: nm = max(stops, key=lambda s: hav((s['lat'], s['lon']), homec))['name']
        t = dict(name=nm, dates=fmt_dates(r['s'], r['e']), color=PALETTE[len(trips) % len(PALETTE)], stops=stops)
        trips.append(t)
        print('  %-14s %-34s %s' % (t['dates'], nm, ' > '.join(('%s%s' % ('✈ ' if s['by'] == 'flight' else '', s['name'])) for s in stops)))
    if trips and runs[0]['away'] and aw and aw[0]['s'] == pts[0][0]:
        n, la, lo = G.name(*pts[0][1]); trips[0]['from'] = dict(name=n, lat=round(la, 4), lon=round(lo, 4))
    cfg = dict(title='MY %d TRAVELS' % a.year, year=a.year, duration=58, home=dict(name=hname, label=hname, lat=round(hla, 4), lon=round(hlo, 4)),
               trips=trips)
    json.dump(cfg, open(a.output, 'w'), indent=1, ensure_ascii=False)
    print('\nwrote %s with %d trips. This is a draft: check names, legs (road/flight/ferry) and missing stops, then run "render".' % (a.output, len(trips)))


# ============================================================ commands
DATA_DIR, OUT_DIR = 'data', 'output'


def out_path(a, ext, suffix=''):
    """Explicit -o wins; otherwise output/<name>[-reel]<suffix><ext>, where trips-2026.json gives travels-2026."""
    if a.output: fn = a.output
    else:
        stem = os.path.splitext(os.path.basename(a.trips))[0]
        if stem.startswith('trips'): stem = 'travels' + stem[5:]
        fn = os.path.join(OUT_DIR, stem + ('-reel' if getattr(a, 'reel', False) else '') + suffix + ext)
    os.makedirs(os.path.dirname(os.path.abspath(fn)), exist_ok=True)
    return fn


def load_cfg(a):
    cfg = json.load(open(a.trips))
    if getattr(a, 'duration', None): cfg['duration'] = a.duration
    if getattr(a, 'reel', False): cfg['width'], cfg['height'] = 1080, 1920
    if getattr(a, 'size', None): cfg['width'], cfg['height'] = map(int, a.size.lower().split('x'))
    if getattr(a, 'fps', None): cfg['fps'] = a.fps
    return cfg


def cmd_info(a):
    sc = Scene(load_cfg(a), not a.no_routing, verbose=True)
    print('\n%d trips, %.0f km, %d flags: %s' % (len(sc.trips), sum(t['km'] for t in sc.trips), len(sc.flags), ' '.join(f[0] for f in sc.flags)))
    print('video: %d frames = %.1f s at %d fps; seconds per trip: %s' % (len(sc.frames), len(sc.frames) / sc.FPS, sc.FPS,
                                                                        ', '.join('%.1f' % t['dur'] for t in sc.trips)))


def cmd_preview(a):
    from PIL import Image
    a.output = out_path(a, '.jpg', '-preview')
    sc = Scene(load_cfg(a), not a.no_routing); sc.prefetch(); R = Renderer(sc)
    if a.frames: idx = [int(v) for v in a.frames.split(',')]
    else: idx = [int((j + 0.5) * len(sc.frames) / a.count) for j in range(a.count)]
    if len(idx) == 1: R.still(idx[0]).save(a.output, quality=90); print('wrote', a.output); return
    cols = a.cols; tw = 640; th = int(tw * sc.H / sc.W); rows = (len(idx) + cols - 1) // cols
    sheet = Image.new('RGB', (cols * tw, rows * th))
    for n, i in enumerate(idx): sheet.paste(R.still(i).resize((tw, th), Image.LANCZOS), ((n % cols) * tw, (n // cols) * th))
    sheet.save(a.output, quality=88); print('wrote', a.output, 'frames', idx)


def cmd_render(a):
    from multiprocessing import Pool
    cfg = load_cfg(a); a.output = out_path(a, '.mp4')
    sc = Scene(cfg, not a.no_routing, verbose=True); sc.prefetch()
    NF = len(sc.frames); print('rendering %d frames (%.1f s)...' % (NF, NF / sc.FPS))
    NP = max(1, min(a.jobs or (os.cpu_count() or 4) - 1, NF // 30 or 1))
    tmp = os.path.join(CACHE, 'segments', str(os.getpid())); os.makedirs(tmp, exist_ok=True)
    jobs = [(cfg, not a.no_routing, k, NF * k // NP, NF * (k + 1) // NP, os.path.join(tmp, 'seg_%03d.mp4' % k), a.crf) for k in range(NP)]
    with Pool(NP) as pool: segs = pool.map(_chunk, jobs)
    lst = os.path.join(tmp, 'segs.txt'); open(lst, 'w').write(''.join("file '%s'\n" % s for s in segs))
    subprocess.check_call(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', '-movflags', '+faststart', a.output])
    for s in segs + [lst]: os.remove(s)
    os.rmdir(tmp)
    print('wrote %s (%.1f MB, %.1f s)' % (a.output, os.path.getsize(a.output) / 1e6, NF / sc.FPS))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('draft', help='detect trips in a Google Timeline export and write an editable trips.json')
    p.add_argument('timeline', nargs='?', default=os.path.join(DATA_DIR, 'Timeline.json'), help='Google Timeline export (default: data/Timeline.json)')
    p.add_argument('--year', type=int, required=True); p.add_argument('-o', '--output', help='default: data/trips-YEAR.json')
    p.add_argument('--home', help='"lat,lon" of home; default: the most visited place of the year')
    p.add_argument('--force', action='store_true', help='overwrite an existing trips file')
    p.add_argument('--min-km', type=float, default=100, help='ignore trips that stay within this distance of home (default 100)')
    p.add_argument('--skip-country', metavar='CODES', help='leave out trips that only visit these countries, e.g. "sk" or "sk,at" (ISO codes)')
    p.set_defaults(fn=cmd_draft)

    def common(p):
        p.add_argument('trips'); p.add_argument('--duration', type=float, help='total video length in seconds (default: "duration" in the file, else 58)')
        p.add_argument('--size', help='e.g. 1920x1080 (default) or 1280x720'); p.add_argument('--fps', type=int)
        p.add_argument('--reel', action='store_true', help='vertical 1080x1920 layout for Instagram Reels / TikTok / Shorts')
        p.add_argument('--no-routing', action='store_true', help='do not query the public OSRM server; road legs become straight lines')
    p = sub.add_parser('info', help='print routes, distances, countries and timing'); common(p); p.set_defaults(fn=cmd_info)
    p = sub.add_parser('preview', help='render a contact sheet (or one frame with --frames N)'); common(p)
    p.add_argument('-o', '--output', help='default: output/NAME-preview.jpg'); p.add_argument('--count', type=int, default=15); p.add_argument('--cols', type=int, default=5)
    p.add_argument('--frames', help='comma separated frame numbers instead of an even spread'); p.set_defaults(fn=cmd_preview)
    p = sub.add_parser('render', help='render the video'); common(p)
    p.add_argument('-o', '--output', help='default: output/NAME.mp4 (NAME-reel.mp4 with --reel)'); p.add_argument('--crf', type=int, default=23, help='x264 quality, lower = better/larger (default 23)')
    p.add_argument('--jobs', type=int, help='parallel workers (default: CPU count - 1)'); p.set_defaults(fn=cmd_render)
    a = ap.parse_args(); os.makedirs(CACHE, exist_ok=True); a.fn(a)


if __name__ == '__main__':
    main()
