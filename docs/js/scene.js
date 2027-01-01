// Route building, timing and camera path. A port of build_routes() and Scene from travelanim.py;
// keep the two in step so a trips file renders the same in both.
import { hav, merc, gcArc, straight } from './geo.js';
import { PALETTE } from './draft.js';

export const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/';
const MODES = { road: 'd', flight: 'f', ferry: 's', line: 's' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
const smooth = u => u * u * (3 - 2 * u);

let lastOsrm = 0;
const osrmUrl = (a, b) => `${OSRM_URL}${a[1].toFixed(4)},${a[0].toFixed(4)};${b[1].toFixed(4)},${b[0].toFixed(4)}?overview=full&geometries=geojson`;

async function osrm(a, b) {
  const url = osrmUrl(a, b);
  try {
    const cache = 'caches' in globalThis ? await caches.open('travelanim-osrm') : null;
    let res = cache && await cache.match(url);
    if (!res && cache) {  // the same road the other way round was already looked up: reuse it reversed
      const back = await cache.match(osrmUrl(b, a));
      if (back) {
        const j = await back.json();
        if (j.code === 'Ok' && j.routes[0].distance / 1000 <= 3.0 * hav(a, b) + 30) return j.routes[0].geometry.coordinates.map(c => [c[1], c[0]]).reverse();
      }
    }
    if (!res) {
      const wait = lastOsrm + 1100 - Date.now();  // the public demo server asks for at most one request per second
      if (wait > 0) await sleep(wait);
      lastOsrm = Date.now();
      res = await fetch(url);
      if (!res.ok) return null;
      if (cache) await cache.put(url, res.clone());
    }
    const j = await res.json();
    if (j.code !== 'Ok') return null;
    const r = j.routes[0];
    if (r.distance / 1000 > 3.0 * hav(a, b) + 30) return null;
    return r.geometry.coordinates.map(c => [c[1], c[0]]);
  } catch (e) {
    return null;
  }
}

function thin(pts, km) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) if (hav(out[out.length - 1], pts[i]) >= km) out.push(pts[i]);
  out.push(pts[pts.length - 1]);
  return out;
}

export function validate(cfg) {
  if (!cfg || !cfg.home || !isFinite(cfg.home.lat) || !isFinite(cfg.home.lon)) throw new Error('The trips file has no valid "home".');
  if (!Array.isArray(cfg.trips) || !cfg.trips.length) throw new Error('There are no trips yet.');
  for (const t of cfg.trips) {
    if (!Array.isArray(t.stops) || !t.stops.length) throw new Error(`Trip "${t.name}" has no stops.`);
    for (const s of t.stops) {
      if (!isFinite(s.lat) || !isFinite(s.lon)) throw new Error(`Trip "${t.name}": stop "${s.name}" has no valid position.`);
      if (!MODES[s.by || 'road']) throw new Error(`Trip "${t.name}": unknown leg type "${s.by}" (use road, flight or ferry).`);
    }
  }
}

// Returns trips with legs: { to, label, mode, pts, cc, km }. onProgress(done, total) reports routed legs.
export async function buildRoutes(cfg, C, { routing = true, onProgress } = {}) {
  validate(cfg);
  let cur = [cfg.home.lat, cfg.home.lon];
  const total = cfg.trips.reduce((n, t) => n + t.stops.length, 0);
  let done = 0;
  const trips = [];
  for (let ti = 0; ti < cfg.trips.length; ti++) {
    const t = cfg.trips[ti];
    if (t.from) cur = [t.from.lat, t.from.lon];
    const startCc = C.atStop(cur[0], cur[1]);
    const legs = [];
    for (const s of t.stops) {
      const A = cur, B = [s.lat, s.lon], mode = MODES[s.by || 'road'];
      let pts;
      if (mode === 'f') pts = gcArc(A, B, Math.max(24, Math.floor(hav(A, B) / 40)));
      else if (mode === 's') pts = straight(A, B);
      else {
        const r = routing && hav(A, B) > 0.2 ? await osrm(A, B) : null;
        pts = r ? thin([A, ...r, B], 0.5) : straight(A, B);
      }
      let km = 0;
      for (let i = 1; i < pts.length; i++) km += hav(pts[i - 1], pts[i]);
      const prevc = legs.length ? legs[legs.length - 1].cc[legs[legs.length - 1].cc.length - 1] : startCc;
      const endc = s.country || C.atStop(B[0], B[1]) || prevc;
      let cc;
      if (mode === 'f') { cc = new Array(pts.length).fill(null); cc[0] = prevc; cc[cc.length - 1] = endc; }
      else if (mode === 's') { cc = new Array(pts.length).fill(prevc); cc[cc.length - 1] = endc; }
      else {
        cc = []; let pc = prevc, lastp = null;
        for (const p of pts) {
          if (!lastp || hav(lastp, p) > 1.5) { pc = C.at(p[0], p[1]) || pc; lastp = p; }
          cc.push(pc);
        }
        cc[cc.length - 1] = endc;
      }
      legs.push({ to: s.name, label: s.label !== false, mode, pts, cc, km });
      cur = B;
      if (onProgress) onProgress(++done, total);
    }
    // only countries with an actual stop count; places merely driven through are ignored
    const ok = new Set([startCc, ...legs.map(l => l.cc[l.cc.length - 1])]);
    let prev = startCc;
    for (const l of legs) for (let i = 0; i < l.cc.length; i++) {
      const c = l.cc[i];
      if (c === null) continue;
      if (!ok.has(c)) l.cc[i] = prev; else prev = c;
    }
    trips.push({
      name: t.name || 'Trip', dates: t.dates || '', color: t.color || PALETTE[ti % PALETTE.length], seconds: t.seconds || null,
      legs, km: legs.reduce((s, l) => s + l.km, 0), start: t.from ? [t.from.lat, t.from.lon] : null, startCc,
    });
  }
  return trips;
}

function gauss(v, sig) {
  const r = Math.floor(sig * 3), ker = [];
  for (let k = -r; k <= r; k++) ker.push(Math.exp(-0.5 * (k / sig) ** 2));
  const out = new Array(v.length);
  for (let i = 0; i < v.length; i++) {
    let s = 0, w = 0;
    for (let k = -r; k <= r; k++) {
      const j = Math.min(v.length - 1, Math.max(0, i + k));
      s += v[j] * ker[k + r]; w += ker[k + r];
    }
    out[i] = s / w;
  }
  return out;
}

function bisectRight(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (x < a[mid]) hi = mid; else lo = mid + 1; }
  return lo;
}

const bbox = ps => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of ps) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  return [x0, y0, x1, y1];
};

// Everything needed to draw any frame of the video.
export class Scene {
  constructor(cfg, trips, C) {
    this.cfg = cfg; this.trips = trips; this.names = C.names;
    this.W = cfg.width || 1920; this.H = cfg.height || 1080; this.FPS = cfg.fps || 30;
    this.portrait = this.H > this.W;
    if (this.portrait) {  // vertical video: HUD on top, legend and flags below the map
      this.k = this.W / 1080; this.OX = 0; this.OY = 790 * this.k - this.H / 2;
      this.fit = [0.62, 0.27]; this.fitOutro = [0.82, 0.30];
    } else {
      this.k = this.H / 1080; this.OX = 190 * this.k; this.OY = -20 * this.k;
      this.fit = [0.40, 0.42]; this.fitOutro = [0.52, 0.58];
    }
    this.ZMIN = 2.3; this.ZMAX = +(cfg.max_zoom || 8.4);
    this.home = merc(cfg.home.lat, cfg.home.lon);
    this.homeCc = C.atStop(cfg.home.lat, cfg.home.lon);
    this.timeline();
  }

  timeline() {
    const { cfg, trips, FPS, W, H } = this;
    const INTRO = cfg.intro_seconds ?? 1.3, GAP = cfg.gap_seconds ?? 0.12, OUT_A = 1.4, OUT_B = 2.3;
    this.INTRO = INTRO; this.GAP = GAP;
    for (const t of trips) {
      t.rgb = rgb(t.color);
      for (const l of t.legs) {
        l.m = l.pts.map(p => merc(p[0], p[1]));
        const cum = [0];
        for (let i = 1; i < l.m.length; i++) cum.push(cum[i - 1] + Math.hypot(l.m[i][0] - l.m[i - 1][0], l.m[i][1] - l.m[i - 1][1]));
        l.cum = cum; l.bb = bbox(l.m);
        l.w = 0.6 + l.km ** 0.45 / 4; l.pause = l.label ? 0.7 : 0;
      }
      const nl = new Set(t.legs.filter(l => l.label).map(l => l.to)).size;
      t.auto = 0.5 + 0.03 * Math.sqrt(t.km) + 0.3 * nl;
    }
    // fit trip durations into the requested total
    const total = cfg.duration || 58;
    const nI = Math.floor(INTRO * FPS), nG = Math.round(GAP * FPS), nA = Math.floor(OUT_A * FPS), nB = Math.floor(OUT_B * FPS);
    const pinned = trips.reduce((s, t) => s + (t.seconds ? Math.round(t.seconds * FPS) : 0), 0);
    const budget = Math.floor(total * FPS) - nI - nA - nB - nG * trips.length - pinned;
    const free = trips.reduce((s, t) => s + (t.seconds ? 0 : t.auto), 0);
    for (const t of trips) {
      t.n = t.seconds ? Math.round(t.seconds * FPS) : Math.max(6, Math.floor(t.auto / free * budget));
      t.dur = t.n / FPS;
      const tw = t.legs.reduce((s, l) => s + l.w + l.pause, 0), k = t.dur / tw;
      let tt = 0;
      for (const l of t.legs) { l.t0 = tt; l.t1 = tt + l.w * k; tt = l.t1 + l.pause * k; }
    }
    const frames = [];
    const first = trips[0], pos0 = first.start ? merc(first.start[0], first.start[1]) : this.home;
    let cc = first.startCc;
    for (let i = 0; i < nI; i++) frames.push({ ph: 'intro', trip: -1, pos: pos0, km: 0, cc });
    let kmdone = 0;
    this.tstart = []; this.tend = [];
    trips.forEach((t, ti) => {
      const n = t.n;
      this.tstart.push(frames.length);
      if (t.startCc) cc = t.startCc;
      const kmBefore = [0];
      for (const l of t.legs) kmBefore.push(kmBefore[kmBefore.length - 1] + l.km);
      for (let i = 0; i < n; i++) {
        const tau = (i + 1) / n * t.dur;
        let li = t.legs.length - 1;
        for (let j = 0; j < t.legs.length; j++) {
          if (tau < t.legs[j].t1 || j === li || tau < t.legs[j + 1].t0) { li = j; break; }
        }
        const l = t.legs[li];
        const u = Math.max(0, Math.min(1, (tau - l.t0) / (l.t1 - l.t0)));
        const f = l.mode === 'f' ? smooth(u) : u;
        const d = f * l.cum[l.cum.length - 1];
        const pi = Math.min(l.m.length - 2, Math.max(0, bisectRight(l.cum, d) - 1));
        const seg = l.cum[pi + 1] - l.cum[pi], r = seg > 0 ? (d - l.cum[pi]) / seg : 0;
        const a = l.m[pi], b = l.m[pi + 1];
        const c = f >= 1 ? l.cc[l.cc.length - 1] : l.cc[pi];
        if (c) cc = c;
        frames.push({ ph: 'trip', trip: ti, leg: li, f, pi, pos: [a[0] + (b[0] - a[0]) * r, a[1] + (b[1] - a[1]) * r],
          km: kmdone + kmBefore[li] + f * l.km, cc, tau });
      }
      this.tend.push(frames.length); kmdone += t.km;
      for (let i = 0; i < nG; i++) frames.push({ ph: 'gap', trip: ti, pos: frames[frames.length - 1].pos, km: kmdone, cc });
    });
    const allp = [this.home], near = [this.home], hl = [cfg.home.lat, cfg.home.lon];
    for (const t of trips) for (const l of t.legs) for (let i = 0; i < l.m.length; i++) {
      allp.push(l.m[i]);
      if (hav(l.pts[i], hl) < 2800) near.push(l.m[i]);
    }
    const bbA = bbox(near), bbB = bbox(allp);
    for (let i = 0; i < nA + nB; i++) {
      frames.push({ ph: 'outro', trip: trips.length - 1, pos: frames[frames.length - 1].pos, km: kmdone, cc, bb: i < nA ? bbA : bbB, oi: i });
    }
    const NF = frames.length, back = Math.floor(0.8 * FPS), fwd = Math.floor(1.3 * FPS);
    let tx = [], ty = [], tz = [];
    for (let i = 0; i < NF; i++) {
      const fr = frames[i];
      let bb, fx, fy;
      if (fr.ph === 'outro') { bb = fr.bb; [fx, fy] = this.fitOutro; }
      else {
        const ps = [];
        for (let j = Math.max(0, i - back); j < Math.min(NF, i + fwd + 1); j++) if (frames[j].ph !== 'outro') ps.push(frames[j].pos);
        bb = bbox(ps); [fx, fy] = this.fit;
      }
      const sx = Math.max(bb[2] - bb[0], 1e-9), sy = Math.max(bb[3] - bb[1], 1e-9);
      const z = Math.log2(Math.min(W * fx / (256 * sx), H * fy / (256 * sy)));
      tx.push((bb[0] + bb[2]) / 2); ty.push((bb[1] + bb[3]) / 2);
      tz.push(Math.max(this.ZMIN, Math.min(fr.ph !== 'intro' ? this.ZMAX : Math.min(5.2, this.ZMAX), z)));
    }
    tz = gauss(gauss(tz, 0.45 * FPS), 0.25 * FPS); tx = gauss(tx, 0.4 * FPS); ty = gauss(ty, 0.4 * FPS);
    for (let i = 0; i < NF; i++) frames[i].cam = [tx[i], ty[i], tz[i]];
    this.events = []; this.flags = this.homeCc ? [[this.homeCc, -1000]] : [];
    let prev = frames[0].cc;
    if (prev && prev !== this.homeCc) this.flags.push([prev, -1000]);
    for (let i = 0; i < NF; i++) {
      const fr = frames[i];
      if (fr.cc !== prev) {
        prev = fr.cc; this.events.push([i, prev, fr.trip]);
        if (!this.flags.some(f => f[0] === prev)) this.flags.push([prev, i]);
      }
    }
    this.frames = frames;
  }

  view(cam) {
    const S = 256 * 2 ** cam[2];
    return [S, cam[0] * S - (this.W / 2 + this.OX), cam[1] * S - (this.H / 2 + this.OY)];
  }

  tilesFor(cam) {
    const [S, X0, Y0] = this.view(cam);
    const tz = Math.max(2, Math.min(11, Math.floor(cam[2] + 0.5))), k = 2 ** tz * 256 / S;
    return { tz, k, tx0: Math.floor(X0 * k / 256), tx1: Math.floor((X0 + this.W) * k / 256),
      ty0: Math.floor(Y0 * k / 256), ty1: Math.floor((Y0 + this.H) * k / 256), n: 2 ** tz };
  }

  tileKeys(i) {
    const { tz, tx0, tx1, ty0, ty1, n } = this.tilesFor(this.frames[i].cam), out = [];
    for (let x = tx0; x <= tx1; x++) for (let y = ty0; y <= ty1; y++) if (y >= 0 && y < n) out.push(`${tz}/${y}/${((x % n) + n) % n}`);
    return out;
  }

  allTileKeys() {
    const need = new Set();
    for (let i = 0; i < this.frames.length; i++) for (const k of this.tileKeys(i)) need.add(k);
    return [...need];
  }
}
