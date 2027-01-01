// Page logic: loading data, the trip editor with its map, preview and video creation.
import { hav, gcArc, Countries, Gazetteer } from './geo.js';
import { detectTrips, timelineYears, PALETTE } from './draft.js';
import { buildRoutes, Scene, validate } from './scene.js';
import { Renderer, Tiles, loadFlags, buildBorders } from './render.js';
import { encodeVideo, encodingSupported } from './encode.js';

const $ = id => document.getElementById(id);
const STORE = 'travelanim-trips';
const EDIT_TILES = 'https://tiles.maps.eox.at/wmts/1.0.0/osm_3857/default/g/{z}/{y}/{x}.jpg';
const r4 = v => Math.round(v * 1e4) / 1e4;

function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c);
  return e;
}

function say(el, text, kind = '') { el.textContent = text; el.className = 'msg ' + kind; }

// ---------------------------------------------------------------- state
let C, G, borders;                       // countries, gazetteer, border paths
let cfg = null;                          // the trips file being edited
let sel = { trip: 0, stop: null };       // selected trip and stop (map clicks insert after the selected stop)
let timeline = null;                     // parsed Timeline.json, kept in memory only
let mapMode = 'stop';                    // 'stop' | 'home'
let dirty = true, built = null, busy = false, abort = null, playing = false, drawToken = 0, videoUrl = null;
const tiles = new Tiles();

const ready = (async () => {
  const [cs, cities] = await Promise.all(['data/countries.json', 'data/cities.json'].map(async u => {
    const r = await fetch(u);
    if (!r.ok) throw new Error('Could not load ' + u);
    return r.json();
  }));
  C = new Countries(cs); G = new Gazetteer(cities); borders = buildBorders(C);
})();
ready.catch(e => say($('startMsg'), 'Could not load the map data: ' + e.message + ' Reload the page to try again.', 'bad'));

// ---------------------------------------------------------------- trips file handling
function normalise(c) {
  if (!c || typeof c !== 'object' || !c.home || !Array.isArray(c.trips)) throw new Error('This is not a trips file (it needs "home" and "trips").');
  if (!isFinite(c.home.lat) || !isFinite(c.home.lon)) throw new Error('The trips file has no valid home position.');
  c.home.name = c.home.name || 'Home';
  c.title = c.title || (c.year ? `MY ${c.year} TRAVELS` : 'MY TRAVELS');
  c.duration = +c.duration || 58;
  c.trips.forEach((t, i) => {
    t.name = t.name || 'Trip ' + (i + 1); t.dates = t.dates || ''; t.color = t.color || PALETTE[i % PALETTE.length];
    t.stops = Array.isArray(t.stops) ? t.stops : [];
    for (const s of t.stops) { s.by = s.by === 'line' ? 'ferry' : (s.by || 'road'); s.name = s.name || ''; }
  });
  return c;
}

function saveLocal() { try { localStorage.setItem(STORE, JSON.stringify(cfg)); } catch (e) { /* storage full or blocked */ } }

function tripsJson() {
  // same layout as the command-line tool: one stop per line
  return JSON.stringify(cfg, null, 1).replace(/\{\n\s+"name": [^{}]*?\n\s+\}/g, m => (m.includes('"lat"') && !m.includes('"stops"') ? m.replace(/\n\s+/g, ' ').replace('{ ', '{').replace(' }', '}') : m)) + '\n';
}

function changed({ list = false, map = true, fit = false } = {}) {
  dirty = true; saveLocal();
  if (list) renderTrips();
  if (map) renderMap(fit);
  if (built) say($('renderMsg'), 'Trips changed. Update the preview to see them.', 'warn');
}

function setCfg(c, message) {
  cfg = normalise(c); sel = { trip: 0, stop: null }; dirty = true; built = null;
  $('edit').hidden = false; $('render').hidden = false; $('stage').hidden = true; $('result').hidden = true;
  fillSettings(); renderTrips(); initMap(); renderMap(true); saveLocal();
  say($('startMsg'), message || '');
  say($('renderMsg'), '');
  $('edit').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// position a trip starts from: its own "from", else where the previous trip ended, else home
function tripStart(ti) {
  let cur = [cfg.home.lat, cfg.home.lon];
  for (let i = 0; i <= ti && i < cfg.trips.length; i++) {
    const t = cfg.trips[i];
    if (t.from) cur = [t.from.lat, t.from.lon];
    if (i === ti) break;
    if (t.stops.length) { const s = t.stops[t.stops.length - 1]; cur = [s.lat, s.lon]; }
  }
  return cur;
}

// ---------------------------------------------------------------- start section
$('tlFile').addEventListener('change', async ev => {
  const f = ev.target.files[0];
  if (!f) return;
  say($('startMsg'), 'Reading ' + f.name + '…');
  try {
    timeline = JSON.parse(await f.text());
    const years = timelineYears(timeline);
    if (!years.length) throw new Error('No dated records found in this file.');
    $('tlYear').replaceChildren(...years.map(([y, n]) => h('option', { value: y }, `${y} (${n.toLocaleString('en-US')} records)`)));
    const lastFull = years.find(([y]) => y < new Date().getFullYear()) || years[0];
    $('tlYear').value = lastFull[0];
    $('tlName').textContent = f.name; $('tlOptions').hidden = false;
    say($('startMsg'), 'Timeline loaded. Pick the year and detect trips.');
  } catch (e) {
    timeline = null; $('tlOptions').hidden = true;
    say($('startMsg'), 'Could not read that file: ' + e.message, 'bad');
  }
});

$('tlDetect').addEventListener('click', async () => {
  try {
    await ready;
    const skip = $('tlSkip').value.toLowerCase().split(/[\s,;]+/).filter(Boolean);
    const unknown = skip.filter(c => !C.names[c]);
    if (unknown.length) throw new Error(`Unknown country code: ${unknown.join(', ')}. Use two-letter codes such as sk or at.`);
    const res = detectTrips(timeline, { year: +$('tlYear').value, minKm: +$('tlMinKm').value || 0, skip }, G, C);
    if (!res.cfg.trips.length) throw new Error('No trips found for that year with these settings. Try a smaller distance.');
    let msg = `Found ${res.cfg.trips.length} trips from ${res.cfg.home.name}.`;
    if (res.skipped.length) msg += ` Left out ${res.skipped.length} (${res.skipped.join('; ')}).`;
    setCfg(res.cfg, msg + ' Check them below before creating the video.');
  } catch (e) { say($('startMsg'), e.message, 'bad'); }
});

$('tripsFile').addEventListener('change', async ev => {
  const f = ev.target.files[0];
  if (!f) return;
  try { await ready; setCfg(JSON.parse(await f.text()), 'Opened ' + f.name + '.'); }
  catch (e) { say($('startMsg'), 'Could not open that file: ' + e.message, 'bad'); }
  ev.target.value = '';
});

$('loadExample').addEventListener('click', async () => {
  try {
    await ready;
    const r = await fetch('example-trips.json');
    if (!r.ok) throw new Error('example not found');
    setCfg(await r.json(), 'Loaded the example: four made-up trips from Vienna.');
  } catch (e) { say($('startMsg'), 'Could not load the example: ' + e.message, 'bad'); }
});

$('startEmpty').addEventListener('click', async () => {
  await ready;
  const year = new Date().getFullYear() - (new Date().getMonth() < 6 ? 1 : 0);
  setCfg({ title: `MY ${year} TRAVELS`, year, duration: 40, home: { name: 'Home', label: 'Home', lat: 48.2082, lon: 16.3738 }, trips: [] },
    'Empty year created. First click the map where you live, then add a trip.');
  setMapMode('home');
});

try {
  if (localStorage.getItem(STORE)) {
    $('resume').hidden = false;
    $('resume').addEventListener('click', async () => {
      try { await ready; setCfg(JSON.parse(localStorage.getItem(STORE)), 'Restored the trips you were editing.'); }
      catch (e) { say($('startMsg'), 'Could not restore: ' + e.message, 'bad'); }
    });
  }
} catch (e) { /* storage blocked */ }

// ---------------------------------------------------------------- settings
const SETTINGS = [['sTitle', c => c.title, (c, v) => { c.title = v; }], ['sIntro', c => c.intro_title ?? c.year ?? '', (c, v) => { c.intro_title = v; }],
  ['sSub', c => c.intro_subtitle || 'A YEAR OF TRAVEL', (c, v) => { c.intro_subtitle = v; }],
  ['sOutro', c => c.outro_title || 'A year on the road', (c, v) => { c.outro_title = v; }],
  ['sDuration', c => c.duration, (c, v) => { c.duration = Math.max(8, Math.min(180, +v || 58)); }],
  ['sHomeName', c => c.home.name, (c, v) => { c.home.name = v || 'Home'; }], ['sHomeLabel', c => c.home.label || c.home.name, (c, v) => { c.home.label = v; }]];
function fillSettings() { for (const [id, get] of SETTINGS) $(id).value = get(cfg); }
for (const [id, , set] of SETTINGS) $(id).addEventListener('input', ev => { if (cfg) { set(cfg, ev.target.value); changed({ map: id === 'sHomeName' }); } });
$('sHomeMove').addEventListener('click', () => setMapMode(mapMode === 'home' ? 'stop' : 'home'));

function setMapMode(m) {
  mapMode = m;
  $('mapHint').hidden = m !== 'home';
  $('mapHint').textContent = 'Click the map where home is';
  $('sHomeMove').textContent = m === 'home' ? 'Cancel moving home' : 'Move home: click the map';
}

// ---------------------------------------------------------------- trip list
const iconBtn = (txt, label, fn, disabled) => h('button', { class: 'icon', type: 'button', title: label, 'aria-label': label, disabled, onclick: ev => { ev.stopPropagation(); fn(); } }, txt);
function move(arr, i, d) { const j = i + d; if (j < 0 || j >= arr.length) return false; [arr[i], arr[j]] = [arr[j], arr[i]]; return true; }

function renderTrips() {
  const box = $('trips');
  if (!cfg.trips.length) { box.replaceChildren(h('p', { class: 'hint' }, 'No trips yet. Add one, then click the map to place its stops.')); return; }
  sel.trip = Math.max(0, Math.min(sel.trip, cfg.trips.length - 1));
  box.replaceChildren(...cfg.trips.map((t, ti) => {
    const selected = ti === sel.trip;
    const head = h('div', { class: 'trip-head' },
      h('input', { type: 'color', value: t.color, title: 'Trip colour', 'aria-label': 'Trip colour', oninput: ev => { t.color = ev.target.value; changed(); if (selected) ev.target.closest('.trip').querySelectorAll('.num').forEach(n => { n.style.background = t.color; }); } }),
      h('input', { type: 'text', class: 'name', value: t.name, 'aria-label': 'Trip name', onfocus: () => selectTrip(ti, null, false), oninput: ev => { t.name = ev.target.value; changed({ map: false }); } }),
      h('input', { type: 'text', class: 'dates', value: t.dates, placeholder: 'dates', 'aria-label': 'Trip dates', onfocus: () => selectTrip(ti, null, false), oninput: ev => { t.dates = ev.target.value; changed({ map: false }); } }),
      iconBtn('↑', 'Move trip earlier', () => { if (move(cfg.trips, ti, -1)) { if (sel.trip === ti) sel.trip--; else if (sel.trip === ti - 1) sel.trip++; changed({ list: true }); } }, ti === 0),
      iconBtn('↓', 'Move trip later', () => { if (move(cfg.trips, ti, 1)) { if (sel.trip === ti) sel.trip++; else if (sel.trip === ti + 1) sel.trip--; changed({ list: true }); } }, ti === cfg.trips.length - 1),
      iconBtn('✕', 'Delete trip', () => { if (confirm(`Delete the trip "${t.name}"?`)) { cfg.trips.splice(ti, 1); sel = { trip: Math.min(sel.trip > ti ? sel.trip - 1 : sel.trip, cfg.trips.length - 1), stop: null }; changed({ list: true, fit: true }); } }));
    const card = h('div', { class: 'trip' + (selected ? ' sel' : '') }, head);
    if (!selected) {
      const names = t.stops.filter(s => s.label !== false).map(s => s.name);
      card.append(h('div', { class: 'trip-sub', onclick: () => selectTrip(ti, null, true) },
        t.stops.length ? `${t.stops.length} stops: ${[...new Set(names)].join(', ') || 'no named stops'}` : 'No stops yet. Select to add some.'));
    } else card.append(renderStops(t, ti));
    return card;
  }));
}

function selectTrip(ti, stop = null, fit = true) {
  if (sel.trip === ti && sel.stop === stop) return;
  const redrawList = sel.trip !== ti;
  sel = { trip: ti, stop };
  if (redrawList) { renderTrips(); renderMap(fit); } else { markStopRows(); renderMap(false); }
}

function markStopRows() {
  document.querySelectorAll('#trips .stop').forEach((row, i) => row.classList.toggle('sel', i === sel.stop));
}

function renderStops(t, ti) {
  const box = h('div', { class: 'stops' });
  if (t.from) {
    box.append(h('div', { class: 'row hint' }, `Starts at ${t.from.name || 'another place'} instead of where the previous trip ended.`,
      h('button', { type: 'button', onclick: () => { delete t.from; changed({ list: true, fit: true }); } }, 'Remove')));
  }
  t.stops.forEach((s, si) => {
    box.append(h('div', { class: 'stop' + (si === sel.stop ? ' sel' : '') },
      h('button', { class: 'num', type: 'button', style: `background:${t.color}`, title: 'Select this stop; new stops are added after it', 'aria-label': `Select stop ${si + 1}`, onclick: () => selectTrip(ti, sel.stop === si ? null : si, false) }, String(si + 1)),
      h('input', { type: 'text', value: s.name, 'aria-label': `Name of stop ${si + 1}`, onfocus: () => selectTrip(ti, si, false), oninput: ev => { s.name = ev.target.value; changed({ map: false }); }, onchange: () => renderMap(false) }),
      h('select', { 'aria-label': `How stop ${si + 1} is reached`, title: 'How this stop is reached', onchange: ev => { s.by = ev.target.value; changed(); } },
        ...[['road', 'road'], ['flight', 'flight'], ['ferry', 'ferry']].map(([v, l]) => h('option', { value: v, selected: s.by === v }, l))),
      h('label', { title: 'Show the name and a dot in the video. Turn off for airports, via points and repeat visits.' },
        h('input', { type: 'checkbox', checked: s.label !== false, onchange: ev => { if (ev.target.checked) delete s.label; else s.label = false; changed(); } }), 'name'),
      iconBtn('↑', 'Move stop earlier', () => { if (move(t.stops, si, -1)) { sel.stop = si - 1; changed({ list: true }); } }, si === 0),
      iconBtn('↓', 'Move stop later', () => { if (move(t.stops, si, 1)) { sel.stop = si + 1; changed({ list: true }); } }, si === t.stops.length - 1),
      iconBtn('✕', 'Delete stop', () => { t.stops.splice(si, 1); sel.stop = null; changed({ list: true }); })));
  });
  const input = h('input', { type: 'text', placeholder: 'Add a stop: type a city name…', autocomplete: 'off', 'aria-label': 'Search for a city to add as a stop' });
  const list = h('ul', { class: 'suggest', hidden: true });
  let results = [], hi = 0;
  const show = () => {
    results = G.search(input.value); hi = 0;
    list.hidden = !results.length;
    list.replaceChildren(...results.map((c, i) => h('li', { class: i === hi ? 'hi' : '', onmousedown: ev => { ev.preventDefault(); pick(i); } },
      h('span', {}, c[0]), h('small', {}, `${C.names[c[4]] || c[4].toUpperCase()}`))));
  };
  const pick = i => { const c = results[i]; if (!c) return; addStop(c[1], c[2], c[0]); };
  input.addEventListener('input', show);
  input.addEventListener('blur', () => { list.hidden = true; });
  input.addEventListener('keydown', ev => {
    if (list.hidden) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault(); hi = (hi + (ev.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
      [...list.children].forEach((li, i) => li.classList.toggle('hi', i === hi));
    } else if (ev.key === 'Enter') { ev.preventDefault(); pick(hi); } else if (ev.key === 'Escape') list.hidden = true;
  });
  box.append(h('div', { class: 'addstop' }, input, list));
  const last = t.stops[t.stops.length - 1];
  const atHome = last && hav([last.lat, last.lon], [cfg.home.lat, cfg.home.lon]) < 1;
  box.append(h('div', { class: 'row' },
    h('button', { type: 'button', disabled: !t.stops.length || atHome, onclick: () => { sel.stop = null; addStop(cfg.home.lat, cfg.home.lon, cfg.home.name, false); } }, 'Add return home'),
    h('span', { class: 'hint' }, sel.stop === null ? 'New stops go at the end.' : `New stops go after stop ${sel.stop + 1}.`)));
  return box;
}

function addStop(lat, lon, name, label = true) {
  if (!cfg.trips.length) { cfg.trips.push({ name: 'New trip', dates: '', color: PALETTE[0], stops: [] }); sel = { trip: 0, stop: null }; }
  const t = cfg.trips[sel.trip], idx = sel.stop === null ? t.stops.length : sel.stop + 1;
  const prev = idx > 0 ? [t.stops[idx - 1].lat, t.stops[idx - 1].lon] : tripStart(sel.trip);
  const s = { name, lat: r4(lat), lon: r4(lon), by: hav(prev, [lat, lon]) > 700 ? 'flight' : 'road' };
  if (!label) s.label = false;
  t.stops.splice(idx, 0, s);
  sel.stop = idx;
  changed({ list: true });
}

$('addTrip').addEventListener('click', () => {
  cfg.trips.push({ name: 'New trip', dates: '', color: PALETTE[cfg.trips.length % PALETTE.length], stops: [] });
  sel = { trip: cfg.trips.length - 1, stop: null };
  changed({ list: true });
  const inp = document.querySelector('#trips .trip.sel .name');
  if (inp) { inp.focus(); inp.select(); }
});

$('saveTrips').addEventListener('click', () => {
  const a = h('a', { href: URL.createObjectURL(new Blob([tripsJson()], { type: 'application/json' })), download: `trips-${cfg.year || 'year'}.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ---------------------------------------------------------------- map
let map = null, layer = null;
function initMap() {
  if (map) { map.invalidateSize(); return; }
  map = L.map('map', { worldCopyJump: true, zoomSnap: 0.5 }).setView([cfg.home.lat, cfg.home.lon], 5);
  L.tileLayer(EDIT_TILES, { maxZoom: 14, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, rendering © <a href="https://maps.eox.at">EOX</a>' }).addTo(map);
  layer = L.layerGroup().addTo(map);
  map.on('click', ev => {
    const { lat, lng } = ev.latlng.wrap();
    if (mapMode === 'home') {
      const [n] = G.name(lat, lng), cc = C.atStop(lat, lng);
      cfg.home = { name: n, label: cc && C.names[cc] ? `${n}, ${C.names[cc]}` : n, lat: r4(lat), lon: r4(lng) };
      setMapMode('stop'); fillSettings(); changed({ list: true });
      return;
    }
    if (!cfg.trips.length) { say($('startMsg'), ''); }
    addStop(lat, lng, G.name(lat, lng)[0]);
  });
}

const pin = (cls, text, color) => L.divIcon({ className: '', iconSize: [24, 24], iconAnchor: [12, 12], html: `<div class="pin ${cls}" style="width:24px;height:24px;${color ? 'background:' + color : ''}">${text}</div>` });

function tripLines(ti) {
  const t = cfg.trips[ti], segs = [];
  let cur = tripStart(ti);
  for (const s of t.stops) {
    const B = [s.lat, s.lon];
    segs.push({ pts: s.by === 'flight' ? gcArc(cur, B, 32) : [cur, B], dashed: s.by !== 'road' });
    cur = B;
  }
  return segs;
}

function renderMap(fit) {
  if (!map) return;
  layer.clearLayers();
  cfg.trips.forEach((t, ti) => {
    const on = ti === sel.trip;
    for (const seg of tripLines(ti)) {
      L.polyline(seg.pts, { color: t.color, weight: on ? 4 : 2, opacity: on ? 1 : 0.45, dashArray: seg.dashed ? '7 7' : null, interactive: false }).addTo(layer);
    }
    if (!on) {
      const line = L.polyline(tripLines(ti).flatMap(s => s.pts), { opacity: 0, weight: 14 }).addTo(layer);
      line.on('click', ev => { L.DomEvent.stop(ev); selectTrip(ti, null, true); });
      line.bindTooltip(t.name, { sticky: true });
    }
  });
  L.marker([cfg.home.lat, cfg.home.lon], { icon: pin('home', '⌂'), interactive: false, keyboard: false, zIndexOffset: -100 }).addTo(layer);
  const t = cfg.trips[sel.trip];
  if (t) {
    t.stops.forEach((s, si) => {
      const m = L.marker([s.lat, s.lon], { icon: pin((s.label === false ? 'dim ' : '') + (si === sel.stop ? 'cur' : ''), si + 1, t.color), draggable: true, title: s.name, zIndexOffset: si === sel.stop ? 500 : 0 }).addTo(layer);
      m.on('click', () => selectTrip(sel.trip, si, false));
      m.on('dragend', () => {
        const p = m.getLatLng().wrap(), wasAuto = !s.name || s.name === G.name(s.lat, s.lon)[0];
        s.lat = r4(p.lat); s.lon = r4(p.lng);
        if (wasAuto) s.name = G.name(s.lat, s.lon)[0];
        sel.stop = si; changed({ list: true });
      });
    });
    if (fit) {
      const pts = [tripStart(sel.trip), ...t.stops.map(s => [s.lat, s.lon])];
      if (pts.length > 1) map.fitBounds(L.latLngBounds(pts).pad(0.25), { maxZoom: 9 }); else map.setView(pts[0], 5);
    }
  } else if (fit) map.setView([cfg.home.lat, cfg.home.lon], 5);
}

// ---------------------------------------------------------------- preview and render
const canvas = $('canvas'), ctx = canvas.getContext('2d', { alpha: false });
const tick = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });  // not throttled like setTimeout
const fmtKm = v => Math.round(v).toLocaleString('en-US').replace(/,/g, ' ');

function setBusy(on, cancellable = false) {
  busy = on;
  for (const id of ['buildPreview', 'renderBtn', 'format', 'play', 'slider']) $(id).disabled = on;
  $('cancelBtn').hidden = !(on && cancellable);
  $('progress').hidden = !on;
  if (!on) $('progress').value = 0;
}
const progress = (done, total) => { $('progress').max = total; $('progress').value = done; };

async function build() {
  const [W, H] = $('format').value.split('x').map(Number);
  if (built && !dirty && built.scene.W === W && built.scene.H === H) return built;
  await ready;
  validate(cfg);
  say($('renderMsg'), 'Working out the routes… (road legs are looked up once, about a second each, then remembered)');
  const rc = { ...JSON.parse(JSON.stringify(cfg)), width: W, height: H };
  const trips = await buildRoutes(rc, C, { onProgress: progress });
  const scene = new Scene(rc, trips, C);
  say($('renderMsg'), 'Loading fonts and flags…');
  await Promise.all([400, 500, 600, 700, 800].map(w => document.fonts.load(`${w} 20px "Montserrat"`, 'Ağ')));
  const flags = await loadFlags(scene.flags.map(f => f[0]));
  canvas.width = W; canvas.height = H;
  built = { scene, renderer: new Renderer(scene, { borders, tiles, flags }) };
  dirty = false;
  $('slider').max = scene.frames.length - 1;
  $('stage').hidden = false;
  return built;
}

function summary(scene) {
  const km = scene.trips.reduce((s, t) => s + t.km, 0);
  return `${scene.trips.length} trips · ${fmtKm(km)} km · ${scene.flags.length} flags · ${(scene.frames.length / scene.FPS).toFixed(1)} s`;
}

async function drawPreview(i) {
  const token = ++drawToken, b = built;
  if (!b) return;
  await b.renderer.prepare(i);
  if (token !== drawToken || b !== built) return;
  b.renderer.draw(ctx, i);
  $('time').textContent = `${(i / b.scene.FPS).toFixed(1)} / ${(b.scene.frames.length / b.scene.FPS).toFixed(1)} s`;
}

$('buildPreview').addEventListener('click', async () => {
  if (busy) return;
  playing = false; setBusy(true);
  try {
    const b = await build();
    const i = Math.min(+$('slider').value || Math.floor(b.scene.frames.length * 0.4), b.scene.frames.length - 1);
    $('slider').value = i;
    await drawPreview(i);
    say($('renderMsg'), `Preview ready: ${summary(b.scene)}. Drag the slider or press play; preview playback may skip frames.`);
  } catch (e) { say($('renderMsg'), e.message, 'bad'); }
  setBusy(false);
});

$('format').addEventListener('change', () => { if (built) say($('renderMsg'), 'Format changed. Update the preview to see it.', 'warn'); });
$('slider').addEventListener('input', () => { playing = false; drawPreview(+$('slider').value); });

$('play').addEventListener('click', async () => {
  if (!built || busy) return;
  if (playing) { playing = false; return; }
  playing = true; $('play').textContent = '❚❚';
  const sc = built.scene, n = sc.frames.length;
  let i0 = +$('slider').value;
  if (i0 >= n - 1) i0 = 0;
  const t0 = performance.now();
  while (playing) {
    const i = Math.min(n - 1, i0 + Math.floor((performance.now() - t0) / 1000 * sc.FPS));
    $('slider').value = i;
    await drawPreview(i);
    if (i >= n - 1) break;
    await new Promise(r => requestAnimationFrame(r));
  }
  playing = false; $('play').textContent = '▶';
});

$('cancelBtn').addEventListener('click', () => { if (abort) abort.abort(); });

$('renderBtn').addEventListener('click', async () => {
  if (busy) return;
  if (!encodingSupported()) { say($('renderMsg'), 'This browser cannot create video files. Use a current Chrome, Edge or Safari; the preview still works here.', 'bad'); return; }
  playing = false; setBusy(true, true); abort = new AbortController();
  $('result').hidden = true;
  const started = performance.now();
  try {
    const b = await build(), sc = b.scene, n = sc.frames.length;
    say($('renderMsg'), 'Downloading map imagery…');
    const failedTiles = await tiles.fetchAll(sc.allTileKeys(), progress, abort.signal);
    if (abort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    say($('renderMsg'), `Creating the video: ${summary(sc)}. Keep this tab open and visible.`);
    const { blob, codec } = await encodeVideo({
      canvas, frames: n, fps: sc.FPS, bitrate: sc.W * sc.H >= 1920 * 1080 ? 6.5e6 : 3.5e6, signal: abort.signal, onProgress: progress,
      drawFrame: async i => {
        await b.renderer.prepare(i); b.renderer.draw(ctx, i);
        if (i % 2 === 0) { await tick(); $('slider').value = i; }
      },
    });
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = URL.createObjectURL(blob);
    $('video').src = videoUrl;
    $('download').href = videoUrl;
    $('download').download = `travels-${cfg.year || 'year'}${sc.portrait ? '-reel' : ''}.mp4`;
    $('resultInfo').textContent = `${(blob.size / 1e6).toFixed(1)} MB · ${sc.W}×${sc.H} · ${(n / sc.FPS).toFixed(1)} s · ${codec}`;
    $('result').hidden = false;
    const missing = failedTiles ? ` ${failedTiles} map tiles could not be downloaded and appear as dark squares; creating the video again usually fixes that.` : '';
    if (codec !== 'H.264') say($('renderMsg'), `Done, but this browser has no H.264 encoder, so the file uses ${codec}. It plays in browsers; Instagram and some phones may refuse it. Chrome, Edge or Safari give H.264.` + missing, 'warn');
    else say($('renderMsg'), `Done in ${Math.round((performance.now() - started) / 1000)} s.` + missing, missing ? 'warn' : '');
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    say($('renderMsg'), e.name === 'AbortError' ? 'Cancelled.' : 'Could not create the video: ' + e.message, e.name === 'AbortError' ? '' : 'bad');
  }
  abort = null; setBusy(false);
});
