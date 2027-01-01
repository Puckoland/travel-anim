// Detect trips in a Google Timeline export. A port of "travelanim.py draft"; the result is a draft to be edited.
import { hav } from './geo.js';

export const PALETTE = ['#FFC107', '#FF5252', '#00E5FF', '#B388FF', '#69F0AE', '#FF4FD8', '#C6FF00', '#4D9BFF', '#FF8A65', '#80DEEA',
  '#F48FB1', '#AED581', '#FFE082', '#CE93D8', '#90CAF9', '#FFAB40', '#A7FFEB', '#EA80FC', '#B0BEC5', '#FFFFFF'];

const HOUR = 3600e3;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseLL(v) {
  if (v && typeof v === 'object') v = v.latLng || v.point || '';
  const [a, b] = String(v).replace('geo:', '').replace(/°/g, '').split(',');
  const p = [parseFloat(a), parseFloat(b)];
  if (!isFinite(p[0]) || !isFinite(p[1])) throw new Error('bad coordinate');
  return p;
}

function segments(json) {
  const segs = Array.isArray(json) ? json : json && json.semanticSegments;
  if (!Array.isArray(segs)) throw new Error('This does not look like a Google Timeline export (no timeline segments found).');
  return segs;
}

// Years present in the export with a rough count of records, newest first.
export function timelineYears(json) {
  const n = {};
  for (const x of segments(json)) {
    const y = x.startTime && +x.startTime.slice(0, 4);
    if (y) n[y] = (n[y] || 0) + 1;
  }
  return Object.entries(n).map(([y, c]) => [+y, c]).sort((a, b) => b[0] - a[0]);
}

function timelinePoints(json, year) {
  const pts = [], acts = [];
  for (const x of segments(json)) {
    try {
      const s = Date.parse(x.startTime), e = Date.parse(x.endTime);
      if (new Date(e).getUTCFullYear() < year || new Date(s).getUTCFullYear() > year) continue;
      if (x.timelinePath) {
        for (const p of x.timelinePath) {
          const t = p.time ? Date.parse(p.time) : s + 60e3 * parseFloat(p.durationMinutesOffsetFromStartTime || 0);
          pts.push([t, parseLL(p.point)]);
        }
      } else if (x.visit) {
        const q = parseLL(x.visit.topCandidate.placeLocation);
        pts.push([s, q], [e, q]);
      } else if (x.activity) {
        const a = x.activity;
        if (a.start && a.end) pts.push([s, parseLL(a.start)], [e, parseLL(a.end)]);
        acts.push([s, e, ((a.topCandidate || {}).type || '').toLowerCase()]);
      }
    } catch (err) { /* skip malformed records */ }
  }
  const out = pts.filter(p => new Date(p[0]).getUTCFullYear() === year);
  out.sort((a, b) => a[0] - b[0]);
  return [out, acts];
}

function fmtDates(a, b) {
  a = new Date(a); b = new Date(b);
  const d = x => x.getUTCDate(), m = x => MONTHS[x.getUTCMonth()];
  if (a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10)) return `${d(a)} ${m(a)}`;
  if (a.getUTCMonth() === b.getUTCMonth()) return `${d(a)} – ${d(b)} ${m(a)}`;
  return `${d(a)} ${m(a)} – ${d(b)} ${m(b)}`;
}

const r4 = v => Math.round(v * 1e4) / 1e4;

// opts: { year, home: [lat, lon] | null, minKm, skip: ['sk', ...] }. Returns { cfg, log, skipped }.
export function detectTrips(json, opts, G, C) {
  const year = opts.year, minKm = opts.minKm ?? 100, skip = new Set(opts.skip || []);
  const [pts, acts] = timelinePoints(json, year);
  if (!pts.length) throw new Error('No location points found for ' + year + '.');
  let home = opts.home;
  if (!home) {  // most common location of the year
    const cnt = new Map(), key = q => Math.round(q[0] * 10) + ',' + Math.round(q[1] * 10);
    for (const [, q] of pts) cnt.set(key(q), (cnt.get(key(q)) || 0) + 1);
    const kx = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const near = pts.filter(p => key(p[1]) === kx).map(p => p[1]);
    home = [near.reduce((s, q) => s + q[0], 0) / near.length, near.reduce((s, q) => s + q[1], 0) / near.length];
  }
  const [hname, hla, hlo] = G.name(home[0], home[1]), homec = [hla, hlo], homecc = C.atStop(hla, hlo);
  const runs = [];
  for (const [t, q] of pts) {
    const away = hav(q, homec) > 30;
    if (runs.length && runs[runs.length - 1].away === away) runs[runs.length - 1].pts.push([t, q]);
    else runs.push({ away, pts: [[t, q]] });
  }
  const aw = [];
  for (const r of runs) {
    if (!r.away) continue;
    const s = r.pts[0][0], e = r.pts[r.pts.length - 1][0], last = aw[aw.length - 1];
    if (last && s - last.e < 6 * HOUR) { last.pts.push(...r.pts); last.e = e; } else aw.push({ s, e, pts: r.pts.slice() });
  }
  const trips = [], log = [], skipped = [];
  const lastT = pts[pts.length - 1][0];
  for (const r of aw) {
    let far = 0;
    for (const [, q] of r.pts) far = Math.max(far, hav(q, homec));
    if (far < minKm || (r.pts.length < 3 && r.e - r.s < HOUR)) continue;
    const cl = [];
    for (const [t, q] of r.pts) {
      const c = cl[cl.length - 1];
      if (c && hav(c.q, q) < 12) { c.e = t; c.n++; } else cl.push({ q, s: t, e: t, n: 1 });
    }
    const keep = new Set();
    cl.forEach((c, i) => {
      const jump = (i + 1 < cl.length && hav(c.q, cl[i + 1].q) > 300) || (i > 0 && hav(c.q, cl[i - 1].q) > 300);
      c.stay = (c.e - c.s) / HOUR >= 1.0;
      if (c.stay || jump) keep.add(i);
    });
    const ks = [...keep].sort((a, b) => a - b), A_ = [null, ...ks], B_ = [...ks, null];
    for (let n = 0; n < A_.length; n++) {  // turnaround points of excursions without a long stop
      const a = A_[n], b = B_[n], A = a !== null ? cl[a].q : homec, B = b !== null ? cl[b].q : homec;
      let best = null;
      for (let j = (a !== null ? a : -1) + 1; j < (b !== null ? b : cl.length); j++) {
        const det = hav(A, cl[j].q) + hav(cl[j].q, B) - hav(A, B);
        if (det > Math.max(40, 0.5 * hav(A, B)) && (!best || det > best[0])) best = [det, j];
      }
      if (best) { keep.add(best[1]); cl[best[1]].stay = true; }
    }
    const stops = [];
    let prev = homec, prevt = r.s;
    const endedHome = r.e < lastT - HOUR;
    const seq = [...keep].sort((a, b) => a - b).map(i => cl[i]);
    if (endedHome) seq.push({ q: homec, s: r.e, e: r.e, home: true });
    for (const c of seq) {
      const [n, la, lo] = c.home ? [hname, hla, hlo] : G.name(c.q[0], c.q[1]);
      const lastStop = stops[stops.length - 1];
      if (lastStop && lastStop.name === n) { lastStop.label = lastStop.label || !!c.stay; prevt = c.e; continue; }
      const d = hav(prev, [la, lo]), hrs = Math.max(0.05, (c.s - prevt) / HOUR);
      const between = new Set(acts.filter(([s_, e_]) => s_ < c.s + 5 * 60e3 && e_ > prevt - 5 * 60e3).map(a => a[2]));
      let by = 'road';
      if ((between.has('flying') && d > 350) || d >= 1500 || (d >= 500 && d / hrs >= 150)) by = 'flight';
      else if ([...between].some(ty => ty.includes('ferry')) && d < 400) by = 'ferry';
      stops.push({ name: n, lat: r4(la), lon: r4(lo), by, label: !!c.stay && !c.home });
      prev = [la, lo]; prevt = c.e;
    }
    if (!stops.length) continue;
    const visited = new Set(stops.map(s => C.atStop(s.lat, s.lon)).filter(c => c && c !== homecc));
    const dates = fmtDates(r.s, r.e);
    if (skip.size && visited.size && [...visited].every(c => skip.has(c))) {
      skipped.push(`${dates}: only ${[...visited].map(c => C.names[c] || c).sort().join(', ')}`);
      continue;
    }
    const ccs = [];
    for (const s of stops) {
      const cc = C.atStop(s.lat, s.lon);
      if (s.label && cc && cc !== homecc && !ccs.includes(cc)) ccs.push(cc);
    }
    const labelled = stops.filter(s => s.label);
    let nm;
    if (ccs.length > 1) { const nn = ccs.slice(0, 4).map(c => C.names[c]); nm = nn.slice(0, -1).join(', ') + ' & ' + nn[nn.length - 1]; }
    else if (labelled.length === 1) nm = labelled[0].name;
    else if (ccs.length) nm = C.names[ccs[0]];
    else nm = stops.slice().sort((a, b) => hav([b.lat, b.lon], homec) - hav([a.lat, a.lon], homec))[0].name;
    for (const s of stops) if (s.label) delete s.label;
    trips.push({ name: nm, dates, color: PALETTE[trips.length % PALETTE.length], stops });
    log.push(`${dates}: ${nm}`);
  }
  if (trips.length && runs[0].away && aw.length && aw[0].s === pts[0][0]) {
    const [n, la, lo] = G.name(pts[0][1][0], pts[0][1][1]);
    trips[0].from = { name: n, lat: r4(la), lon: r4(lo) };
  }
  const label = homecc && C.names[homecc] ? `${hname}, ${C.names[homecc]}` : hname;
  const cfg = { title: `MY ${year} TRAVELS`, year, duration: 58, home: { name: hname, label, lat: r4(hla), lon: r4(hlo) }, trips };
  return { cfg, log, skipped, points: pts.length };
}
