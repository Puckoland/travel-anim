// Geography helpers shared by trip detection, route building and rendering.
// Points are [lat, lon] in degrees unless noted; "merc" points are [x, y] in 0..1 web-mercator space.

export function hav(a, b) {
  const R = 6371.0088, p1 = a[0] * Math.PI / 180, p2 = b[0] * Math.PI / 180, dl = (b[1] - a[1]) * Math.PI / 180;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function merc(lat, lon) {
  lat = Math.max(-85, Math.min(85, lat));
  return [(lon + 180) / 360, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2];
}

export function gcArc(a, b, n) {
  const r = Math.PI / 180, la1 = a[0] * r, lo1 = a[1] * r, la2 = b[0] * r, lo2 = b[1] * r;
  const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
  if (d < 1e-9) return [a, b];
  const out = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
    const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2), z = A * Math.sin(la1) + B * Math.sin(la2);
    out.push([Math.atan2(z, Math.hypot(x, y)) / r, Math.atan2(y, x) / r]);
  }
  return out;
}

export function straight(a, b, n = 20) {
  const out = [];
  for (let i = 0; i <= n; i++) out.push([a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n]);
  return out;
}

// Country lookup on the outlines in data/countries.json (rings are flat [lon, lat, lon, lat, ...] arrays).
export class Countries {
  constructor(feats) {
    this.all = feats;
    this.feats = feats.filter(f => f.iso).map(f => ({ ...f, area: (f.bb[2] - f.bb[0]) * (f.bb[3] - f.bb[1]) })).sort((a, b) => a.area - b.area);
    this.names = Object.fromEntries(this.feats.map(f => [f.iso, f.name]));
    this.last = null;
  }

  static inRing(x, y, r) {
    let c = false;
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  inFeat(f, lat, lon) {
    const b = f.bb;
    if (!(b[0] <= lon && lon <= b[2] && b[1] <= lat && lat <= b[3])) return false;
    for (const po of f.polys) {
      if (Countries.inRing(lon, lat, po[0]) && !po.slice(1).some(h => Countries.inRing(lon, lat, h))) return true;
    }
    return false;
  }

  at(lat, lon) {
    if (this.last && this.last.area < 400 && this.inFeat(this.last, lat, lon)) return this.last.iso;
    for (const f of this.feats) if (this.inFeat(f, lat, lon)) { this.last = f; return f.iso; }
    return null;
  }

  // Like at(), but tolerant of coastal points that fall just outside a simplified outline.
  atStop(lat, lon) {
    let c = this.at(lat, lon);
    for (const r of [0.015, 0.04, 0.08]) {
      if (c) break;
      for (const [dy, dx] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        c = this.at(lat + dy * r, lon + dx * r);
        if (c) break;
      }
    }
    return c;
  }
}

const fold = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// City names from data/cities.json: rows of [name, lat, lon, population, country code], largest first.
export class Gazetteer {
  constructor(rows) {
    this.rows = rows;
    this.grid = new Map();
    for (const c of rows) {
      const k = Math.floor(c[1]) + ',' + Math.floor(c[2]);
      if (!this.grid.has(k)) this.grid.set(k, []);
      this.grid.get(k).push(c);
    }
    this.folded = null;
  }

  // Nearest sizeable city: [name, lat, lon]. Bigger cities win over slightly closer small ones.
  name(lat, lon) {
    let best = null;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      for (const c of this.grid.get((Math.floor(lat) + dy) + ',' + (Math.floor(lon) + dx)) || []) {
        const d = hav([lat, lon], [c[1], c[2]]);
        if (d >= 45) continue;
        const score = d - 6 * Math.log10(Math.max(c[3], 1000));
        if (!best || score < best[0]) best = [score, c];
      }
    }
    return best ? [best[1][0], best[1][1], best[1][2]] : [lat.toFixed(2) + ', ' + lon.toFixed(2), lat, lon];
  }

  search(q, limit = 8) {
    q = fold(q.trim());
    if (q.length < 2) return [];
    if (!this.folded) this.folded = this.rows.map(c => fold(c[0]));
    const starts = [], contains = [];
    for (let i = 0; i < this.rows.length && starts.length < limit; i++) {
      const n = this.folded[i];
      if (n.startsWith(q)) starts.push(this.rows[i]);
      else if (contains.length < limit && n.includes(q)) contains.push(this.rows[i]);
    }
    return starts.concat(contains).slice(0, limit);
  }
}
