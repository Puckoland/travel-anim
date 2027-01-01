// Draws one frame of a Scene onto a 2D canvas. A port of Renderer.render() from travelanim.py.
import { merc } from './geo.js';

export const TILE_URL = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/';
export const FLAG_URL = 'https://flagcdn.com/h80/';
export const ATTRIBUTION = 'Imagery: Sentinel-2 cloudless 2016 by EOX IT Services GmbH (CC BY 4.0, contains modified Copernicus Sentinel data 2016)'
  + '  ·  Borders: Natural Earth  ·  Routing: OSRM, © OpenStreetMap contributors  ·  Flags: flagcdn.com';
const WEIGHT = { Regular: 400, Medium: 500, SemiBold: 600, Bold: 700, ExtraBold: 800 };
const TAU = Math.PI * 2;
const rgba = (c, a) => `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${Math.max(0, Math.min(1, a))})`;
const fmtKm = v => Math.round(v).toLocaleString('en-US').replace(/,/g, ' ');

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// Map tiles: compressed images are kept for the whole render, decoded bitmaps only in a small LRU cache.
export class Tiles {
  constructor(maxDecoded = 260) { this.blobs = new Map(); this.bitmaps = new Map(); this.max = maxDecoded; }

  // The tile server occasionally refuses a request when many arrive at once, so retry with growing pauses.
  async fetchOne(key, attempts = 4) {
    if (this.blobs.get(key)) return true;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const r = await fetch(TILE_URL + key + '.jpg');
        if (r.ok) { this.blobs.set(key, await r.blob()); return true; }
      } catch (e) { /* retry */ }
      await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
    }
    this.blobs.set(key, null);
    return false;
  }

  // Downloads every tile; returns how many could not be fetched even after a slower second pass.
  async fetchAll(keys, onProgress, signal) {
    const todo = keys.filter(k => !this.blobs.get(k));
    let done = 0;
    await pool(todo, 6, async k => {
      if (signal && signal.aborted) return;
      await this.fetchOne(k);
      if (onProgress) onProgress(++done, todo.length);
    });
    let failed = 0;
    for (const k of todo) {
      if (this.blobs.get(k) || (signal && signal.aborted)) continue;
      this.bitmaps.delete(k);
      if (!await this.fetchOne(k, 3)) failed++;
    }
    return failed;
  }

  // Make sure the given tiles are decoded; call before draw().
  async ensure(keys) {
    const missing = keys.filter(k => !this.bitmaps.has(k));
    if (missing.length) {
      await pool(missing, 6, async k => {
        if (!this.blobs.has(k)) await this.fetchOne(k, 2);
        const b = this.blobs.get(k);
        let bmp = null;
        if (b) { try { bmp = await createImageBitmap(b); } catch (e) { bmp = null; } }
        this.bitmaps.set(k, bmp);
      });
    }
    for (const k of keys) { const v = this.bitmaps.get(k); this.bitmaps.delete(k); this.bitmaps.set(k, v); }  // mark as recently used
    while (this.bitmaps.size > this.max) {
      const [k, v] = this.bitmaps.entries().next().value;
      if (v && v.close) v.close();
      this.bitmaps.delete(k);
    }
  }

  get(key) { return this.bitmaps.get(key) || null; }
}

export async function loadFlags(isos) {
  const out = new Map();
  await pool(isos, 6, async iso => {
    try {
      const r = await fetch(FLAG_URL + iso + '.png');
      if (r.ok) out.set(iso, await createImageBitmap(await r.blob()));
    } catch (e) { /* drawn as a grey box with the code */ }
  });
  return out;
}

function ringPath(path, ring) {
  for (let i = 0; i < ring.length; i += 2) {
    const [x, y] = merc(ring[i + 1], ring[i]);
    if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
  }
  path.closePath();
}

// Country outlines as Path2D objects in mercator space, built once per page load.
export function buildBorders(countries) {
  return countries.all.map(f => {
    const outline = new Path2D(), shape = new Path2D();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const parts = [];
    for (const po of f.polys) {
      const p = new Path2D(); ringPath(p, po[0]);
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (let i = 0; i < po[0].length; i += 2) {
        const [x, y] = merc(po[0][i + 1], po[0][i]);
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
      parts.push({ path: p, bb: [bx0, by0, bx1, by1] });
      for (const r of po) ringPath(shape, r);
      x0 = Math.min(x0, bx0); y0 = Math.min(y0, by0); x1 = Math.max(x1, bx1); y1 = Math.max(y1, by1);
    }
    return { iso: f.iso, parts, shape, bb: [x0, y0, x1, y1] };
  });
}

export class Renderer {
  // assets: { borders (from buildBorders), tiles (Tiles), flags (Map iso -> ImageBitmap) }
  constructor(scene, assets) {
    this.sc = scene; this.borders = assets.borders; this.tiles = assets.tiles; this.flags = assets.flags;
    this.shapes = new Map(assets.borders.filter(b => b.iso).map(b => [b.iso, b.shape]));
    this.font = scene.cfg.font || 'Montserrat';
    for (const t of scene.trips) for (const l of t.legs) {
      const p = new Path2D();
      l.m.forEach((q, i) => (i ? p.lineTo(q[0], q[1]) : p.moveTo(q[0], q[1])));
      l.path = p;
    }
  }

  prepare(i) { return this.tiles.ensure(this.sc.tileKeys(i)); }

  setFont(ctx, size, weight = 'Regular') { ctx.font = `${WEIGHT[weight]} ${size * this.sc.k}px "${this.font}", "Helvetica Neue", Arial, sans-serif`; }

  text(ctx, s, x, y, { col = [1, 1, 1], a = 1, align = 'l', halo = 0, spacing = 0 } = {}) {
    const k = this.sc.k;
    if (spacing) {
      const sp = spacing * k, chars = [...s], ws = chars.map(ch => ctx.measureText(ch).width);
      const wtot = ws.reduce((t, w) => t + w + sp, 0) - sp;
      if (align === 'r') x -= wtot; else if (align === 'c') x -= wtot / 2;
      chars.forEach((ch, i) => { this.text(ctx, ch, x, y, { col, a, halo }); x += ws[i] + sp; });
      return wtot;
    }
    const w = ctx.measureText(s).width;
    if (align === 'r') x -= w; else if (align === 'c') x -= w / 2;
    ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
    if (halo) {
      ctx.lineJoin = 'round'; ctx.lineWidth = halo * k; ctx.strokeStyle = `rgba(0,0,0,${0.75 * a})`;
      ctx.strokeText(s, x, y);
    }
    ctx.fillStyle = rgba(col, a); ctx.fillText(s, x, y);
    return w;
  }

  rrect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  flagWidth(iso, h) { const im = this.flags.get(iso); return h * (im ? im.width / im.height : 1.5); }

  flag(ctx, iso, x, y, h, a = 1, scale = 1) {
    const im = this.flags.get(iso), k = this.sc.k, w = this.flagWidth(iso, h);
    ctx.save();
    ctx.translate(x + w / 2, y + h / 2); ctx.scale(scale, scale); ctx.translate(-w / 2, -h / 2);
    this.rrect(ctx, 0, 0, w, h, 5 * k);
    if (im) {
      ctx.save(); ctx.clip(); ctx.globalAlpha = a; ctx.drawImage(im, 0, 0, w, h); ctx.restore();
      this.rrect(ctx, 0, 0, w, h, 5 * k); ctx.strokeStyle = `rgba(255,255,255,${0.75 * a})`; ctx.lineWidth = 2.5 * k; ctx.stroke();
    } else {
      ctx.fillStyle = `rgba(102,102,102,${a})`; ctx.fill();
      this.setFont(ctx, 16, 'Bold'); this.text(ctx, iso.toUpperCase(), w / 2, h * 0.65, { a, align: 'c' });
    }
    ctx.restore();
    return w;
  }

  basemap(ctx, cam) {
    const sc = this.sc, { tz, k, tx0, tx1, ty0, ty1, n } = sc.tilesFor(cam), [, X0, Y0] = sc.view(cam);
    ctx.fillStyle = 'rgb(6,10,18)'; ctx.fillRect(0, 0, sc.W, sc.H);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    const size = 256 / k;
    for (let x = tx0; x <= tx1; x++) for (let y = ty0; y <= ty1; y++) {
      if (y < 0 || y >= n) continue;
      const bmp = this.tiles.get(`${tz}/${y}/${((x % n) + n) % n}`);
      const px0 = Math.round(x * size - X0), py0 = Math.round(y * size - Y0), px1 = Math.round((x + 1) * size - X0), py1 = Math.round((y + 1) * size - Y0);
      if (bmp) ctx.drawImage(bmp, px0, py0, px1 - px0, py1 - py0);
      else { ctx.fillStyle = 'rgb(8,12,20)'; ctx.fillRect(px0, py0, px1 - px0, py1 - py0); }
    }
  }

  draw(ctx, i) {
    const sc = this.sc, { W, H, FPS, k, trips, frames, events, flags, cfg } = sc;
    const fr = frames[i], cam = fr.cam, [S, X0, Y0] = sc.view(cam), z = cam[2];
    const P = v => v * k, T = (s, x, y, o) => this.text(ctx, s, x, y, o), F = (s, w) => this.setFont(ctx, s, w);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.setLineDash([]);
    this.basemap(ctx, cam);
    ctx.fillStyle = 'rgba(3,8,20,0.30)'; ctx.fillRect(0, 0, W, H);
    const vx0 = X0 / S, vy0 = Y0 / S, vx1 = (X0 + W) / S, vy1 = (Y0 + H) / S;
    const off = bb => bb[2] < vx0 || bb[0] > vx1 || bb[3] < vy0 || bb[1] > vy1;
    const geo = () => { ctx.save(); ctx.setTransform(S, 0, 0, S, -X0, -Y0); };  // mercator space; line widths are divided by S
    const scr = p => [p[0] * S - X0, p[1] * S - Y0];

    // borders
    geo(); ctx.lineWidth = 1.1 * k / S; ctx.strokeStyle = 'rgba(255,255,255,0.34)'; ctx.lineJoin = 'round';
    for (const b of this.borders) {
      if (off(b.bb)) continue;
      for (const part of b.parts) {
        if (off(part.bb) || ((part.bb[2] - part.bb[0]) * S < 3 && (part.bb[3] - part.bb[1]) * S < 3)) continue;
        ctx.stroke(part.path);
      }
    }
    ctx.restore();

    // country flash on border crossing
    for (const [ei, iso, ti] of events) {
      const dt = (i - ei) / FPS, shape = this.shapes.get(iso);
      if (dt >= 0 && dt < 1.5 && shape) {
        const env = Math.min(1, dt / 0.08) * (1 - dt / 1.5) ** 1.6, pulse = 0.75 + 0.25 * Math.cos(dt * TAU * 2.2);
        geo();
        ctx.fillStyle = rgba(trips[ti].rgb, 0.50 * env * pulse); ctx.fill(shape, 'evenodd');
        ctx.strokeStyle = `rgba(255,255,255,${0.9 * env})`; ctx.lineWidth = (2 + 3 * env) * k / S; ctx.lineJoin = 'round'; ctx.stroke(shape);
        ctx.restore();
      }
    }

    // routes
    const cur = fr.trip, lw = (z > 4 ? 3.2 : 2.4) * k;
    const strokeLeg = (l, c, a, upto, head) => {
      if (off(l.bb)) return;
      let path = l.path;
      if (upto !== undefined) {
        path = new Path2D(); path.moveTo(l.m[0][0], l.m[0][1]);
        for (let j = 1; j <= upto; j++) path.lineTo(l.m[j][0], l.m[j][1]);
        path.lineTo(head[0], head[1]);
      }
      geo(); ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.setLineDash([]); ctx.strokeStyle = `rgba(0,0,0,${0.45 * a})`; ctx.lineWidth = (lw + 3 * k) / S; ctx.stroke(path);
      if (l.mode !== 'd') { ctx.setLineDash([9 * k / S, 8 * k / S]); ctx.lineWidth = lw * 0.8 / S; } else ctx.lineWidth = lw / S;
      ctx.strokeStyle = rgba(c, a); ctx.stroke(path);
      ctx.restore();
    };
    for (let ti = 0; ti < trips.length; ti++) {
      if (ti > cur || fr.ph === 'intro') break;
      const t = trips[ti], done = ti < cur || fr.ph === 'gap' || fr.ph === 'outro';
      t.legs.forEach((l, li) => {
        if (done || li < fr.leg) strokeLeg(l, t.rgb, done && fr.ph !== 'outro' ? 0.80 : 0.95);
        else if (li === fr.leg) strokeLeg(l, t.rgb, 1.0, fr.pi, fr.pos);
      });
    }

    // home marker
    const [hx, hy] = scr(sc.home), placed = [];
    ctx.beginPath(); ctx.arc(hx, hy, 6 * k, 0, TAU); ctx.fillStyle = '#fff'; ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.lineWidth = 2 * k; ctx.stroke();
    if (z > 4.3 && fr.ph !== 'outro') {
      F(19, 'SemiBold'); const tw = T(cfg.home.name, hx + 11 * k, hy - 9 * k, { a: Math.min(1, (z - 4.3) * 2), halo: 4 });
      placed.push([hx + 8 * k, hy - 30 * k, hx + 14 * k + tw, hy - 4 * k]);
    }

    // stops and labels of the current trip
    if (cur >= 0 && fr.ph !== 'outro') {
      const t = trips[cur];
      let fade = 1;
      if (fr.ph === 'gap') fade = Math.max(0, 1 - (i - sc.tend[cur]) / Math.max(1, sc.GAP * FPS));
      const seen = new Set(), upto = fr.ph === 'trip' ? fr.leg : t.legs.length;
      t.legs.forEach((l, li) => {
        if (!l.label || seen.has(l.to) || l.to === cfg.home.name) return;
        if (!(li < upto || (li === upto && fr.f >= 1))) return;
        seen.add(l.to);
        const [x, y] = scr(l.m[l.m.length - 1]);
        if (!(x > -50 && x < W + 50 && y > -50 && y < H + 50)) return;
        const a = fr.ph !== 'trip' ? fade : Math.min(1, Math.max(0, (fr.tau - l.t1) / 0.2 + 0.2));
        ctx.beginPath(); ctx.arc(x, y, 5.5 * k, 0, TAU); ctx.fillStyle = `rgba(255,255,255,${a})`; ctx.fill();
        ctx.strokeStyle = rgba(t.rgb, a); ctx.lineWidth = 2.5 * k; ctx.stroke();
        F(20, 'SemiBold'); const tw = ctx.measureText(l.to).width;
        for (const [lx, ly] of [[x + 11 * k, y - 9 * k], [x + 11 * k, y + 24 * k], [x - 11 * k - tw, y - 9 * k], [x - 11 * k - tw, y + 24 * k],
          [x - tw / 2, y - 16 * k], [x - tw / 2, y + 32 * k]]) {
          const r = [lx - 4 * k, ly - 20 * k, lx + tw + 4 * k, ly + 6 * k];
          if (!placed.some(q => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1])) { placed.push(r); T(l.to, lx, ly, { a, halo: 4 }); break; }
        }
      });
    }

    // travelling dot
    if ((fr.ph === 'trip' || fr.ph === 'gap' || fr.ph === 'intro') && (cur >= 0 || trips[0].start)) {
      const c = trips[Math.max(cur, 0)].rgb, [x, y] = scr(fr.pos), rad = (30 + 5 * Math.sin(i * 0.35)) * k;
      const gr = ctx.createRadialGradient(x, y, 2, x, y, rad);
      gr.addColorStop(0, rgba(c, 0.75)); gr.addColorStop(1, rgba(c, 0));
      ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, rad, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, 8 * k, 0, TAU); ctx.fillStyle = '#fff'; ctx.fill();
      ctx.strokeStyle = rgba(c, 1); ctx.lineWidth = 4 * k; ctx.stroke();
    }

    // ------------------------------------------------ HUD
    const grad = (x0, y0, x1, y1, a0, a1, rect) => {
      const g = ctx.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, `rgba(0,0,0,${a0})`); g.addColorStop(1, `rgba(0,0,0,${a1})`);
      ctx.fillStyle = g; ctx.fillRect(...rect);
    };
    const pt = sc.portrait, n = trips.length;
    let lrows, lrow, lfs, Y, namew, kmsize, kmusize;
    if (pt) {
      // y positions in 1080-wide units; the top ~250 and bottom ~330 are left for the app's own overlays
      lrows = n > 9 ? Math.floor((n + 1) / 2) : n; lrow = 30; lfs = 17;
      Y = { title: 278, name: 338, dates: 376, kmlabel: 278, km: 352, toast: 420, legend: 1150, flags: 1150 + lrows * lrow + 38 };
      grad(0, 0, 0, P(540), 0.86, 0, [0, 0, W, P(540)]);
      grad(0, P(1010), 0, P(1170), 0, 0.84, [0, P(1010), W, P(160)]);
      ctx.fillStyle = 'rgba(0,0,0,0.84)'; ctx.fillRect(0, P(1170), W, H - P(1170));
      namew = 560; kmsize = 60; kmusize = 28;
    } else {
      lrows = n; lrow = Math.min(36, 640 / Math.max(1, n)); lfs = lrow >= 34 ? 19 : Math.max(13, lrow * 0.56);
      Y = { title: 66, name: 128, dates: 166, kmlabel: 62, km: 132, toast: 64, legend: 232, flags: 1080 - 92 };
      grad(0, 0, P(600), 0, 0.74, 0, [0, 0, P(600), H]);
      grad(0, H - P(190), 0, H, 0, 0.78, [0, H - P(190), W, P(190)]);
      grad(0, 0, 0, P(170), 0.55, 0, [0, 0, W, P(170)]);
      namew = 520; kmsize = 76; kmusize = 34;
    }
    const fitted = (txt, size, weight, maxw, lo = 20) => {
      F(size, weight);
      while (ctx.measureText(txt).width > P(maxw) && size > lo) { size -= 2; F(size, weight); }
    };
    F(21, 'SemiBold'); T((cfg.title || 'MY TRAVELS').toUpperCase(), P(50), P(Y.title), { a: 0.85, spacing: 4 });
    if (fr.ph === 'outro') {
      const a = Math.min(1, fr.oi / 12), ot = cfg.outro_title || 'A year on the road';
      fitted(ot, 46, 'Bold', namew + 22); T(ot, P(50), P(Y.name), { a });
      F(24, 'Medium'); T(`${n} trips  ·  home base ${cfg.home.name}`, P(50), P(Y.dates), { a: 0.85 * a });
    } else if (cur >= 0) {
      const t = trips[cur], a = Math.min(1, (i - sc.tstart[cur] + 1) / 8);
      this.rrect(ctx, P(50), P(Y.name - 38), P(7), P(82), P(3.5)); ctx.fillStyle = rgba(t.rgb, a); ctx.fill();
      fitted(t.name, 40, 'Bold', namew); T(t.name, P(72), P(Y.name), { a });
      F(24, 'Medium'); T(t.dates, P(72), P(Y.dates), { col: t.rgb, a });
    } else {
      const lab = cfg.home.label || cfg.home.name;
      fitted(lab, 46, 'Bold', namew + 22); T(lab, P(50), P(Y.name));
      F(24, 'Medium'); T('home base', P(50), P(Y.dates), { a: 0.85 });
    }
    // legend (two columns in portrait when there are many trips)
    const colw = pt ? 425 : 470;
    let kmBefore = 0;
    for (let ti = 0; ti < n; ti++) {
      if (ti > cur) break;
      const t = trips[ti], col = Math.floor(ti / lrows), rw = ti % lrows, x0 = 50 + col * (colw + 22), y = Y.legend + rw * lrow;
      const a = Math.min(1, (i - sc.tstart[ti] + 1) / 8), active = ti === cur && fr.ph === 'trip';
      ctx.beginPath(); ctx.arc(P(x0 + 10), P(y - lfs * 0.36), P(lfs * 0.42), 0, TAU); ctx.fillStyle = rgba(t.rgb, a); ctx.fill();
      F(lfs, active ? 'SemiBold' : 'Regular'); T(t.name, P(x0 + 32), P(y), { a: a * (active ? 1 : 0.78) });
      const km = active ? fr.km - kmBefore : t.km;
      F(lfs * 0.9, 'Medium');
      T(fmtKm(km) + ' km', P(x0 + colw), P(y), { col: active ? t.rgb : [1, 1, 1], a: a * (active ? 1 : 0.6), align: 'r' });
      kmBefore += t.km;
    }
    // km counter with fixed-width digits
    F(pt ? 17 : 20, 'SemiBold'); T('DISTANCE TRAVELLED', W - P(52), P(Y.kmlabel), { a: 0.8, align: 'r', spacing: 3 });
    F(kmusize, 'Bold'); const kmw = ctx.measureText(' km').width; T(' km', W - P(52), P(Y.km), { a: 0.9, align: 'r' });
    F(kmsize, 'Bold');
    const dw = Math.max(...'0123456789'.split('').map(d => ctx.measureText(d).width));
    let x = W - P(52) - kmw;
    for (const ch of fmtKm(fr.km).split('').reverse()) {
      if (ch === ' ') { x -= dw * 0.32; continue; }
      x -= dw; T(ch, x + (dw - ctx.measureText(ch).width) / 2, P(Y.km));
    }
    // flags (wrapping onto further rows when they do not fit)
    const shown = flags.filter(f => f[1] <= i);
    F(pt ? 17 : 19, 'SemiBold'); const wl = T(cfg.flags_title || 'COUNTRIES & TERRITORIES', P(50), P(Y.flags - 16), { a: 0.8, spacing: 3 });
    F(pt ? 21 : 24, 'Bold'); T(String(shown.length), P(50) + wl + P(16), P(Y.flags - 15));
    const fh = pt ? 36 : (flags.length <= 20 ? 46 : 46 * 20 / flags.length), gap = 13 * fh / 46;
    x = P(50);
    let fy = P(Y.flags);
    for (const [c, fi] of shown) {
      const fw = this.flagWidth(c, P(fh));
      if (x + fw > W - P(pt ? 150 : 40)) { x = P(50); fy += P(fh + gap); }
      const dt = (i - fi) / FPS;
      let s2 = 1;
      if (dt >= 0 && dt < 0.45) { const u = dt / 0.45; s2 = u > 0.25 ? 1 + 0.6 * Math.sin(u * Math.PI) * (1 - u) : u / 0.25 * 1.32; }
      x += this.flag(ctx, c, x, fy, P(fh), 1, Math.max(0.05, s2)) + P(gap);
    }
    // toast naming the country just entered
    events.forEach(([ei, iso, ti], m) => {
      const dt = (i - ei) / FPS;
      if (dt >= 0 && dt < 1.3 && !(m + 1 < events.length && events[m + 1][0] <= i)) {
        const a = Math.min(1, dt / 0.12) * Math.min(1, (1.3 - dt) / 0.3), name = (sc.names[iso] || iso).toUpperCase();
        F(30, 'Bold');
        const tw = [...name].reduce((s, ch) => s + ctx.measureText(ch).width + P(3), 0), fw = this.flagWidth(iso, P(40));
        const tot = fw + P(16) + tw + P(44), bx = (W + 2 * sc.OX) / 2 - tot / 2, by = P(Y.toast) - P(14) * (1 - a);
        this.rrect(ctx, bx, by, tot, P(66), P(33)); ctx.fillStyle = `rgba(8,13,23,${0.78 * a})`; ctx.fill();
        ctx.strokeStyle = rgba(trips[ti].rgb, a); ctx.lineWidth = P(2.5); ctx.stroke();
        this.flag(ctx, iso, bx + P(22), by + P(13), P(40), a);
        F(30, 'Bold'); T(name, bx + P(22) + fw + P(16), by + P(44), { a, spacing: 3 });
      }
    });
    if (fr.ph === 'intro') {
      const a = Math.min(1, (sc.INTRO * FPS - i) / 10), cy = H / 2 + sc.OY;
      F(150, 'ExtraBold'); T(String(cfg.intro_title ?? cfg.year ?? ''), W / 2 + sc.OX, cy - P(100), { a, align: 'c', halo: 10 });
      F(40, 'SemiBold'); T(cfg.intro_subtitle || 'A YEAR OF TRAVEL', W / 2 + sc.OX, cy - P(42), { a, align: 'c', halo: 6, spacing: 8 });
    }
    if (pt) {
      F(11.5); const parts = ATTRIBUTION.split('  ·  ');
      T(parts[0], W / 2, H - P(30), { a: 0.55, align: 'c' }); T(parts.slice(1).join('  ·  '), W / 2, H - P(13), { a: 0.55, align: 'c' });
    } else { F(13); T(ATTRIBUTION, W - P(20), H - P(12), { a: 0.6, align: 'r' }); }
    ctx.restore();
  }
}
