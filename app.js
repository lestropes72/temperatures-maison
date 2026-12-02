'use strict';
/* Températures maison : Netatmo + météo publique + périodes géothermie / cheminée.
   Tout est stocké sur le téléphone (localStorage). Aucun serveur. */

const NETATMO = 'https://api.netatmo.com';
const DAY = 86400, HOUR = 3600;
const $ = (s) => document.querySelector(s);
const REDIRECT = location.origin + location.pathname;

/* ---------- stockage ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('tm_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tm_' + k, JSON.stringify(v)); } catch (e) { setStatus('Stockage plein : ' + e.message); } },
  del(k) { try { localStorage.removeItem('tm_' + k); } catch {} },
};
let cfg = store.get('cfg', { id: '', secret: '' });
let tok = store.get('tok', null);           // {access, refresh, exp}
let events = store.get('events', []);       // {id, kind:'geo'|'fire', on, off|null, src:'manual'}
let milestones = store.get('ms', []);       // {id, date:'YYYY-MM-DD', label}
let station = store.get('station', null);
let names = store.get('names', {});         // noms choisis dans l'appli : {cléCapteur: nom}
const nm = (key, fallback) => (names[key] && names[key].trim()) || fallback;   // {devices:[...], lat, lon}
const now = () => Math.floor(Date.now() / 1000);
const uid = () => Math.random().toString(36).slice(2, 10);

function setStatus(t) { $('#status').textContent = t || ''; }
window.addEventListener('error', (e) => setStatus('Erreur : ' + (e.message || 'inconnue')));
window.addEventListener('unhandledrejection', (e) => setStatus('Erreur : ' + ((e.reason && e.reason.message) || 'inconnue')));
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const fmtDT = (ts) => new Date(ts * 1000).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtD = (ts) => new Date(ts * 1000).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
function fmtDur(s) { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; }
function dayKey(ts) { const d = new Date(ts * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function dayStart(key) { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).getTime() / 1000; }

/* ---------- OAuth Netatmo ---------- */
function startLogin() {
  cfg = { id: $('#cfg-id').value.trim(), secret: $('#cfg-secret').value.trim() };
  if (!cfg.id || !cfg.secret) { alert('Renseigne le Client ID et le Client Secret.'); return; }
  store.set('cfg', cfg);
  const state = uid(); store.set('oauth_state', state);
  const u = new URL(NETATMO + '/oauth2/authorize');
  u.searchParams.set('client_id', cfg.id);
  u.searchParams.set('redirect_uri', REDIRECT);
  u.searchParams.set('scope', 'read_station');
  u.searchParams.set('state', state);
  location.href = u.toString();
}

async function tokenRequest(params) {
  const body = new URLSearchParams({ client_id: cfg.id, client_secret: cfg.secret, ...params });
  const r = await fetch(NETATMO + '/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Netatmo a refusé la connexion (' + (j.error || r.status) + ')');
  tok = { access: j.access_token, refresh: j.refresh_token, exp: now() + (j.expires_in || 10800) - 120 };
  store.set('tok', tok);
}

async function handleRedirect() {
  const p = new URLSearchParams(location.search);
  if (!p.has('code') && !p.has('error')) return;
  history.replaceState(null, '', REDIRECT);
  if (p.get('error')) { setStatus('Connexion refusée : ' + p.get('error')); return; }
  if (p.get('state') !== store.get('oauth_state')) { setStatus('Connexion annulée (état invalide).'); return; }
  try {
    await tokenRequest({ grant_type: 'authorization_code', code: p.get('code'), redirect_uri: REDIRECT, scope: 'read_station' });
    setStatus('Netatmo connecté.');
  } catch (e) { setStatus(e.message); }
}

async function accessToken() {
  if (!tok) throw new Error('Netatmo non connecté');
  if (now() >= tok.exp) await tokenRequest({ grant_type: 'refresh_token', refresh_token: tok.refresh });
  return tok.access;
}

async function api(path, params, retry = true) {
  const u = new URL(NETATMO + '/api/' + path);
  Object.entries(params || {}).forEach(([k, v]) => v != null && u.searchParams.set(k, v));
  const r = await fetch(u, { headers: { Authorization: 'Bearer ' + await accessToken() } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 403 && retry && j.error && (j.error.code === 2 || j.error.code === 3)) {
    tok.exp = 0; return api(path, params, false);
  }
  if (!r.ok) throw new Error('Netatmo : ' + ((j.error && j.error.message) || r.status));
  return j.body;
}

/* ---------- données Netatmo ---------- */
const TYPE_NAMES = { NAMain: 'Station', NAModule1: 'Extérieur', NAModule4: 'Intérieur', NAModule3: 'Pluie', NAModule2: 'Vent' };

async function loadStation() {
  const b = await api('getstationsdata', {});
  const devices = (b.devices || []).map(d => ({
    id: d._id, name: d.module_name || d.station_name, type: d.type, setup: d.date_setup,
    dash: d.dashboard_data || null, place: d.place || {},
    modules: (d.modules || []).map(m => ({ id: m._id, name: m.module_name, type: m.type, setup: m.last_setup, dash: m.dashboard_data || null, reachable: m.reachable })),
  }));
  const loc = devices[0] && devices[0].place && devices[0].place.location;
  station = { devices, lat: loc ? loc[1] : null, lon: loc ? loc[0] : null, city: devices[0] && devices[0].place.city, at: now() };
  store.set('station', station);
}

/* Liste des capteurs de température : [{key, dev, mod, name, type, setup}] */
function sensors() {
  if (!station) return [];
  const out = [];
  for (const d of station.devices) {
    out.push({ key: d.id, dev: d.id, mod: null, name: nm(d.id, d.name), orig: d.name, type: d.type, setup: d.setup });
    for (const m of d.modules) if (m.type === 'NAModule1' || m.type === 'NAModule4')
      out.push({ key: d.id + '|' + m.id, dev: d.id, mod: m.id, name: nm(d.id + '|' + m.id, m.name), orig: m.name, type: m.type, setup: m.setup || d.setup });
  }
  return out;
}

async function getMeasure(s, scale, types, begin, end) {
  const rows = [];
  let b = begin;
  for (let guard = 0; guard < 60 && b < end; guard++) {
    const body = await api('getmeasure', { device_id: s.dev, module_id: s.mod, scale, type: types, date_begin: b, date_end: end, limit: 1024, optimize: 'false', real_time: 'true' });
    const ts = Object.keys(body || {}).map(Number).sort((a, c) => a - c);
    if (!ts.length) break;
    for (const t of ts) rows.push([t, ...body[t]]);
    const last = ts[ts.length - 1];
    if (last + 1 <= b) break;
    b = last + 1;
    if (ts.length < 1024) break;
  }
  return rows;
}

/* Cache journalier : [ts, moyenne, min, max] */
async function syncDaily(s) {
  const key = 'daily_' + s.key;
  const c = store.get(key, { rows: [] });
  const begin = c.rows.length ? c.rows[c.rows.length - 2 >= 0 ? c.rows.length - 2 : 0][0] : (s.setup || now() - 4 * 365 * DAY);
  const fresh = await getMeasure(s, '1day', 'temperature,min_temp,max_temp', begin, now());
  const map = new Map(c.rows.map(r => [r[0], r]));
  for (const r of fresh) map.set(r[0], r);
  c.rows = [...map.values()].sort((a, b) => a[0] - b[0]);
  store.set(key, c);
  return c.rows;
}

/* Données horaires pour une fenêtre courte (pas de cache long) */
const hourlyMem = new Map();
async function hourly(s, begin, end) {
  const k = s.key + ':' + begin;
  if (hourlyMem.has(k) && now() - hourlyMem.get(k).at < 900) return hourlyMem.get(k).rows;
  const scale = end - begin <= 2.5 * DAY ? '30min' : '1hour';
  const rows = await getMeasure(s, scale, 'temperature', begin, end);
  hourlyMem.set(k, { at: now(), rows });
  return rows;
}

/* ---------- météo publique (Open-Meteo, sans clé) ---------- */
async function syncOutdoor(fromTs) {
  if (!station || station.lat == null) return store.get('out', { h: [] }).h;
  const c = store.get('out', { h: [] });          // h : [[ts, temp]] horaire
  const lastTs = c.h.length ? c.h[c.h.length - 1][0] : 0;
  const lat = station.lat.toFixed(3), lon = station.lon.toFixed(3);
  const merged = new Map(c.h);
  const archEnd = now() - 6 * DAY;
  const start = lastTs ? Math.min(lastTs - 2 * DAY, archEnd) : fromTs;
  if (start < archEnd && (!lastTs || lastTs < archEnd)) {
    const u = `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}&start_date=${dayKey(start)}&end_date=${dayKey(archEnd)}&hourly=temperature_2m&timeformat=unixtime&timezone=auto`;
    const j = await (await fetch(u)).json();
    if (j.hourly) j.hourly.time.forEach((t, i) => j.hourly.temperature_2m[i] != null && merged.set(t, j.hourly.temperature_2m[i]));
  }
  const u2 = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&past_days=10&forecast_days=1&hourly=temperature_2m&timeformat=unixtime&timezone=auto`;
  const j2 = await (await fetch(u2)).json();
  if (j2.hourly) j2.hourly.time.forEach((t, i) => t <= now() && j2.hourly.temperature_2m[i] != null && merged.set(t, j2.hourly.temperature_2m[i]));
  c.h = [...merged.entries()].sort((a, b) => a[0] - b[0]);
  store.set('out', c);
  return c.h;
}
function outdoorDaily() {
  const h = store.get('out', { h: [] }).h, acc = new Map();
  for (const [t, v] of h) { const k = dayKey(t); const a = acc.get(k) || [0, 0]; a[0] += v; a[1]++; acc.set(k, a); }
  const m = new Map(); for (const [k, [s, n]] of acc) if (n >= 18) m.set(k, s / n);
  return m;
}

/* ---------- synchronisation ---------- */
let syncing = false;
async function syncAll() {
  if (syncing || !tok) return;
  syncing = true;
  try {
    setStatus('Mise à jour…');
    await loadStation();
    renderNow(); fillSelects(); renderNames();
    const ss = sensors();
    for (let i = 0; i < ss.length; i++) { setStatus(`Historique ${i + 1}/${ss.length}…`); await syncDaily(ss[i]); }
    const oldest = Math.min(...ss.map(s => s.setup || now()));
    setStatus('Météo publique…');
    try { await syncOutdoor(oldest); } catch (e) { console.warn(e); }
    store.set('lastSync', now());
    setStatus('À jour ' + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }));
    renderChart(); renderCompare();
  } catch (e) {
    setStatus(e.message || 'Erreur de mise à jour');
    if (/Failed to fetch|NetworkError|Load failed/i.test(e.message)) setStatus('Réseau ou Netatmo injoignable');
  } finally { syncing = false; }
}

/* ---------- périodes ---------- */
function openEvent(kind) { return events.find(e => e.kind === kind && e.off == null); }
function saveEvents() { events.sort((a, b) => a.on - b.on); store.set('events', events); }
function toggle(kind) {
  const o = openEvent(kind);
  if (o) o.off = now(); else events.push({ id: uid(), kind, on: now(), off: null, src: 'manual' });
  saveEvents(); renderToggles(); renderEventLists(); renderChart();
}
function intervals(kind, from, to) {
  return events.filter(e => e.kind === kind).map(e => [Math.max(e.on, from), Math.min(e.off == null ? now() : e.off, to)]).filter(([a, b]) => b > a);
}
function overlapHours(kind, from, to) { return intervals(kind, from, to).reduce((s, [a, b]) => s + (b - a), 0) / HOUR; }
const KIND = { geo: 'Géothermie', fire: 'Cheminée' };

/* ---------- rendu : Maintenant ---------- */
function renderToggles() {
  for (const kind of ['geo', 'fire']) {
    const btn = $(kind === 'geo' ? '#btn-geo' : '#btn-fire'), o = openEvent(kind);
    btn.classList.toggle('on', !!o);
    btn.querySelector('.t-state').textContent = o ? (kind === 'geo' ? 'Allumée' : 'Allumée') : 'Éteinte';
    btn.querySelector('.t-since').textContent = o ? 'depuis ' + fmtDur(now() - o.on) : 'Touchez pour allumer';
  }
}
function renderNow() {
  const el = $('#current');
  if (!station) { el.innerHTML = '<p class="muted">Connecte Netatmo dans Réglages.</p>'; return; }
  const cards = [];
  for (const d of station.devices) {
    const all = [{ name: nm(d.id, d.name), type: d.type, dash: d.dash }, ...d.modules.filter(m => m.type !== 'NAModule3' && m.type !== 'NAModule2').map(m => ({ ...m, name: nm(d.id + '|' + m.id, m.name) }))];
    for (const m of all) {
      const t = m.dash && m.dash.Temperature;
      const sub = [];
      if (m.dash && m.dash.Humidity != null) sub.push(m.dash.Humidity + ' %');
      if (m.dash && m.dash.CO2 != null) sub.push(m.dash.CO2 + ' ppm');
      cards.push(`<div class="card"><div class="name">${esc(m.name)}</div><div class="val">${t != null ? t.toFixed(1) + '°' : '–'}</div><div class="sub">${esc(sub.join(' · '))}</div></div>`);
    }
  }
  const h = store.get('out', { h: [] }).h; const lastOut = h.length ? h[h.length - 1] : null;
  if (lastOut && now() - lastOut[0] < 3 * HOUR) cards.push(`<div class="card"><div class="name">Météo ${esc(station.city || 'publique')}</div><div class="val">${lastOut[1].toFixed(1)}°</div><div class="sub">référence extérieure</div></div>`);
  el.innerHTML = cards.join('');
}
function renderEventLists() {
  const all = [...events].sort((a, b) => b.on - a.on);
  const li = (e, del) => `<li><span><i class="dot ${e.kind}"></i>${KIND[e.kind]} · ${fmtDT(e.on)} → ${e.off ? fmtDT(e.off) : 'en cours'}${e.off ? ' <span class="muted">(' + fmtDur(e.off - e.on) + ')</span>' : ''}</span>${del ? `<button data-del="${e.id}">Suppr.</button>` : ''}</li>`;
  $('#last-events').innerHTML = all.slice(0, 6).map(e => li(e, false)).join('') || '<li class="muted">Aucune période enregistrée.</li>';
  $('#ev-list').innerHTML = all.map(e => li(e, true)).join('') || '<li class="muted">Aucune période.</li>';
  const ms = [...milestones].sort((a, b) => a.date < b.date ? 1 : -1);
  $('#ms-list').innerHTML = ms.map(m => `<li><span><i class="dot ms"></i>${esc(m.date)} · ${esc(m.label)}</span><button data-delms="${m.id}">Suppr.</button></li>`).join('') || '<li class="muted">Aucun repère.</li>';
}

/* ---------- rendu : Courbes ---------- */
let charts = [], range = 7, chartRun = 0, dayOffset = 0;
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const bandsPlugin = {
  id: 'bands',
  beforeDatasetsDraw(c) {
    const x = c.scales.x, a = c.chartArea, ctx = c.ctx, opt = c.options.plugins.bands || {};
    ctx.save();
    const rows = [['geo', css('--geo-band'), css('--geo'), 'Géo'], ['fire', css('--fire-band'), css('--fire'), 'Chem.']];
    rows.forEach(([kind, band, solid, label], i) => {
      const y = a.top - 30 + i * 11;
      if (opt.strips) {
        ctx.fillStyle = css('--panel2'); ctx.fillRect(a.left, y, a.right - a.left, 8);
        ctx.fillStyle = css('--muted'); ctx.font = '10px system-ui'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillText(label, a.left - 4, y + 4);
      }
      for (const [s, e] of intervals(kind, x.min, x.max)) {
        const p1 = x.getPixelForValue(s), p2 = x.getPixelForValue(e), w = Math.max(2, p2 - p1);
        ctx.fillStyle = band; ctx.fillRect(p1, a.top, w, a.bottom - a.top);
        if (opt.strips) { ctx.fillStyle = solid; ctx.fillRect(p1, y, w, 8); }
      }
    });
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.strokeStyle = css('--accent'); ctx.setLineDash([4, 4]); ctx.fillStyle = css('--accent'); ctx.font = '11px system-ui';
    for (const m of milestones) {
      const t = dayStart(m.date); if (t < x.min || t > x.max) continue;
      const p = x.getPixelForValue(t);
      ctx.beginPath(); ctx.moveTo(p, a.top); ctx.lineTo(p, a.bottom); ctx.stroke();
      ctx.fillText(m.label, Math.min(p + 4, a.right - 80), a.top + 12);
    }
    ctx.restore();
  },
};
function xTick(v, spanDays) {
  const d = new Date(v * 1000);
  if (spanDays <= 1.01) return d.getHours() + 'h';
  if (spanDays <= 2.5) return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  if (spanDays <= 60) return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
  return d.toLocaleDateString('fr-FR', { month: 'short', year: '2-digit' });
}
async function seriesFor(s, begin, end, span) {
  if (span <= 31) return (await hourly(s, begin, Math.min(end, now()))).map(r => ({ x: r[0], y: r[1] }));
  return store.get('daily_' + s.key, { rows: [] }).rows.filter(r => r[0] >= begin).map(r => ({ x: r[0], y: r[1] }));
}
const ROOM_COLORS = ['#4f8cff', '#c77dff', '#f2c94c', '#ff6b9a', '#56ccf2'];
async function renderChart() {
  if (!$('#chart') || !$('#chart-out') || !$('#chart-diff') || !$('#chart-legend')) return;
  const ss = sensors();
  if (!ss.length) { $('#chart-note').textContent = 'Connecte Netatmo dans Réglages.'; return; }
  const run = ++chartRun;
  const t = now(), oldest = Math.min(...ss.map(s => s.setup || t - 365 * DAY));
  let begin, end;
  if (range === 1) {   // une journée calendaire, de 0 h à 24 h
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - dayOffset);
    begin = d.getTime() / 1000; const e = new Date(d); e.setDate(e.getDate() + 1); end = e.getTime() / 1000;
    $('#day-label').textContent = dayOffset === 0 ? "Aujourd'hui" : dayOffset === 1 ? 'Hier' : (x => x.charAt(0).toUpperCase() + x.slice(1))(d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }));
    $('#day-next').disabled = dayOffset === 0;
  } else { end = t; begin = range ? t - range * DAY : oldest; }
  $('#day-nav').hidden = range !== 1;
  const span = (end - begin) / DAY;
  let outPts, note = span > 31 ? 'Moyennes journalières.' : '';
  if (span <= 31) outPts = store.get('out', { h: [] }).h.filter(r => r[0] >= begin && r[0] <= end).map(r => ({ x: r[0], y: r[1] }));
  else outPts = [...outdoorDaily().entries()].map(([k, v]) => ({ x: dayStart(k), y: v })).filter(p => p.x >= begin).sort((a, b) => a.x - b.x);
  const datasets = [];
  for (let i = 0; i < ss.length; i++) {
    let pts = [];
    try { pts = await seriesFor(ss[i], begin, end, span); } catch (e) { note = e.message; }
    if (run !== chartRun) return;
    const c = ROOM_COLORS[i % ROOM_COLORS.length];
    datasets.push({ label: ss[i].name, data: pts, borderColor: c, backgroundColor: c, borderWidth: 2, pointRadius: 0, tension: .25, spanGaps: 2 * DAY });
  }
  // écart entre deux pièces (A moins B), points appariés au plus proche dans le temps
  const ia = ss.findIndex(s => s.key === $('#diff-a').value), ib = ss.findIndex(s => s.key === $('#diff-b').value);
  const diffPts = [];
  if (ia >= 0 && ib >= 0 && ia !== ib) {
    const A = datasets[ia].data, B = datasets[ib].data, tol = span <= 31 ? 40 * 60 : 12 * HOUR;
    let j = 0;
    for (const p of A) {
      while (j + 1 < B.length && Math.abs(B[j + 1].x - p.x) <= Math.abs(B[j].x - p.x)) j++;
      if (B[j] && Math.abs(B[j].x - p.x) <= tol) diffPts.push({ x: p.x, y: Math.round((p.y - B[j].y) * 10) / 10 });
    }
  }
  const lastD = diffPts.length ? diffPts[diffPts.length - 1].y : null;
  $('#diff-cur').textContent = lastD != null ? 'dernier écart ' + (lastD > 0 ? '+' : '') + lastD.toFixed(1) + '°' : '';
  const diffSet = { label: 'Écart', data: diffPts, borderColor: '#e8e8e8', backgroundColor: '#e8e8e8', borderWidth: 2, pointRadius: 0, tension: .25, spanGaps: 2 * DAY,
    fill: { target: { value: 0 }, above: 'rgba(255,122,61,.18)', below: 'rgba(79,140,255,.18)' } };
  const outSet = { label: 'Dehors (météo)', data: outPts, borderColor: css('--out'), backgroundColor: css('--out'), borderWidth: 2, pointRadius: 0, tension: .25 };
  $('#chart-legend').innerHTML = [...datasets, outSet].map(d => {
    const last = d.data.length ? d.data[d.data.length - 1].y : null;
    return `<span><i class="sw" style="background:${d.borderColor}"></i>${esc(d.label)}${last != null ? ' <b>' + last.toFixed(1) + '°</b>' : ''}</span>`;
  }).join('') + '<span><i class="sw sw-geo"></i>Géothermie</span><span><i class="sw sw-fire"></i>Cheminée</span>';
  // axe Y de largeur fixe pour que les deux graphiques restent alignés
  const yAxis = { grace: '3%', ticks: { color: css('--muted'), callback: v => Number(v).toFixed(Number.isInteger(v) ? 0 : 1) + '°' }, grid: { color: css('--line') }, afterFit: sc => { sc.width = 44; } };
  const mkOptions = (strips, top) => ({
    responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
    layout: { padding: { top } },
    interaction: { mode: 'index', axis: 'x', intersect: false },
    scales: {
      x: { type: 'linear', min: begin, max: end, ticks: { color: css('--muted'), maxTicksLimit: range === 1 ? 9 : 6, maxRotation: 0, callback: v => xTick(v, span) }, grid: { color: css('--line') },
           afterBuildTicks: sc => { if (range === 1) { const tk = []; for (let v = begin; v <= end; v += 3 * HOUR) tk.push({ value: v }); sc.ticks = tk; } } },
      y: yAxis,
    },
    plugins: { bands: { strips }, legend: { display: false }, tooltip: { callbacks: { title: it => it.length ? fmtDT(it[0].parsed.x) : '', label: it => `${it.dataset.label} : ${it.parsed.y.toFixed(1)}°` } } },
  });
  charts.forEach(c => c.destroy());
  charts = [
    new Chart($('#chart'), { type: 'line', data: { datasets }, options: mkOptions(true, 34), plugins: [bandsPlugin] }),
    new Chart($('#chart-diff'), { type: 'line', data: { datasets: [diffSet] }, options: (o => { o.scales.y = { ...o.scales.y, ticks: { ...o.scales.y.ticks, callback: v => (v > 0 ? '+' : '') + Number(v).toFixed(Number.isInteger(v) ? 0 : 1) + '°' }, grid: { color: c => c.tick && c.tick.value === 0 ? css('--muted') : css('--line') } }; return o; })(mkOptions(false, 6)), plugins: [bandsPlugin] }),
    new Chart($('#chart-out'), { type: 'line', data: { datasets: [outSet] }, options: mkOptions(false, 6), plugins: [bandsPlugin] }),
  ];
  $('#chart-note').textContent = note;
}

/* ---------- rendu : Comparer ---------- */
let scatter;
function dailyTable(s, from, to) {
  const rows = store.get('daily_' + s.key, { rows: [] }).rows, od = outdoorDaily(), out = [];
  for (const r of rows) {
    const k = dayKey(r[0]); if (k < from || k > to || r[1] == null) continue;
    const t0 = dayStart(k), t1 = t0 + DAY;
    out.push({ k, t0, tin: r[1], tout: od.has(k) ? od.get(k) : null, geo: overlapHours('geo', t0, t1), fire: overlapHours('fire', t0, t1) });
  }
  return out;
}
function groupOf(d, mode, msDate) {
  if (mode === 'milestone') return d.k < msDate ? 'Avant' : 'Après';
  if (d.geo >= 1 && d.fire >= 1) return 'Géothermie + cheminée';
  if (d.geo >= 1) return 'Géothermie';
  if (d.fire >= 1) return 'Cheminée';
  return 'Ni l\'un ni l\'autre';
}
const GROUP_COLORS = () => ({ 'Géothermie': css('--geo'), 'Cheminée': css('--fire'), 'Géothermie + cheminée': '#c9a227', 'Ni l\'un ni l\'autre': css('--out'), 'Avant': css('--out'), 'Après': css('--accent') });
function renderCompare() {
  const s = sensors().find(x => x.key === $('#cmp-module').value);
  const mode = $('#cmp-mode').value;
  $('#cmp-milestone').hidden = mode !== 'milestone';
  if (!s) { $('#cmp-table').innerHTML = '<p class="muted">Pas encore de données.</p>'; return; }
  const msDate = $('#cmp-milestone').value;
  if (mode === 'milestone' && !msDate) { $('#cmp-table').innerHTML = '<p class="muted">Ajoute un repère dans Réglages (ex : mise en service de la géothermie).</p>'; if (scatter) scatter.destroy(); return; }
  const from = $('#cmp-from').value || '2000-01-01', to = $('#cmp-to').value || '2100-01-01';
  const days = dailyTable(s, from, to);
  const groups = new Map();
  for (const d of days) { const g = groupOf(d, mode, msDate); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(d); }
  const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const f = (v, u = '°') => v == null ? '–' : v.toFixed(1) + u;
  let html = '<table><tr><th>Groupe</th><th>Jours</th><th>Pièce</th><th>Dehors</th><th>Écart</th></tr>';
  for (const [g, arr] of groups) {
    const withOut = arr.filter(d => d.tout != null);
    html += `<tr><td>${esc(g)}</td><td>${arr.length}</td><td>${f(avg(arr.map(d => d.tin)))}</td><td>${f(avg(withOut.map(d => d.tout)))}</td><td>${f(avg(withOut.map(d => d.tin - d.tout)))}</td></tr>`;
  }
  html += '</table>';
  if (mode === 'state') html += '<p class="small muted">Un jour compte pour un groupe dès 1 h de fonctionnement enregistrée ce jour-là.</p>';
  if (!days.length) html = '<p class="muted">Pas de données sur cette période.</p>';
  $('#cmp-table').innerHTML = html;
  const C = GROUP_COLORS();
  const datasets = [...groups.entries()].map(([g, arr]) => ({ label: g, data: arr.filter(d => d.tout != null).map(d => ({ x: d.tout, y: d.tin, k: d.k })), backgroundColor: C[g] || css('--accent'), pointRadius: 3 }));
  if (scatter) scatter.destroy();
  scatter = new Chart($('#scatter'), { type: 'scatter', data: { datasets }, options: {
    responsive: true, maintainAspectRatio: false, animation: false,
    scales: { x: { title: { display: true, text: 'Dehors (°C)', color: css('--muted') }, ticks: { color: css('--muted'), callback: v => Number(v).toFixed(1) }, grid: { color: css('--line') } },
              y: { title: { display: true, text: s.name + ' (°C)', color: css('--muted') }, ticks: { color: css('--muted'), callback: v => Number(v).toFixed(1) }, grid: { color: css('--line') } } },
    plugins: { legend: { labels: { color: css('--text'), boxWidth: 10 } }, tooltip: { callbacks: { label: it => `${it.raw.k} : ${it.raw.y.toFixed(1)}° dedans, ${it.raw.x.toFixed(1)}° dehors` } } },
  } });
}

/* ---------- noms des capteurs ---------- */
function renderNames() {
  const el = $('#names'); if (!el) return;
  const ss = sensors();
  el.innerHTML = ss.length ? ss.map(s => `<label>Nom Netatmo : ${esc(s.orig)}<input data-name="${esc(s.key)}" value="${esc(names[s.key] || '')}" placeholder="${esc(s.orig)}"></label>`).join('') : '<p class="muted small">Connecte Netatmo d\'abord.</p>';
}
function saveNames() {
  document.querySelectorAll('[data-name]').forEach(i => { const v = i.value.trim(); if (v) names[i.dataset.name] = v; else delete names[i.dataset.name]; });
  store.set('names', names); renderNow(); fillSelects(); renderChart(); renderCompare();
  setStatus('Noms enregistrés');
}

/* ---------- sélecteurs ---------- */
function fillSelects() {
  const ss = sensors();
  for (const sel of ['#cmp-module']) {
    const el = $(sel), cur = el.value || store.get('sel' + sel, '');
    el.innerHTML = ss.map(s => `<option value="${esc(s.key)}">${esc(s.name)}</option>`).join('');
    if (ss.some(s => s.key === cur)) el.value = cur;
  }
  for (const [sel, pick] of [['#diff-a', s => s.type === 'NAModule1'], ['#diff-b', s => s.type === 'NAMain']]) {
    const el = $(sel); if (!el) continue;
    const cur = store.get('sel' + sel, '') || (ss.find(pick) || {}).key || '';
    el.innerHTML = ss.map(s => `<option value="${esc(s.key)}">${esc(s.name)}</option>`).join('');
    if (ss.some(s => s.key === cur)) el.value = cur;
  }
  const m = $('#cmp-milestone'), cur = m.value;
  m.innerHTML = milestones.map(x => `<option value="${esc(x.date)}">${esc(x.date)} · ${esc(x.label)}</option>`).join('');
  if (cur) m.value = cur;
}

/* ---------- interface ---------- */
function bind() {
  document.querySelectorAll('nav.bottom button').forEach(b => b.onclick = () => {
    document.querySelectorAll('nav.bottom button').forEach(x => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'chart') renderChart();
    if (b.dataset.tab === 'compare') renderCompare();
  });
  $('#btn-geo').onclick = () => toggle('geo');
  $('#btn-fire').onclick = () => toggle('fire');
  document.querySelectorAll('#chart-range button').forEach(b => b.onclick = () => {
    document.querySelectorAll('#chart-range button').forEach(x => x.classList.toggle('on', x === b));
    range = Number(b.dataset.r); dayOffset = 0; renderChart();
  });
  for (const id of ['#diff-a', '#diff-b']) $(id).onchange = (e) => { store.set('sel' + id, e.target.value); renderChart(); };
  $('#day-prev').onclick = () => { dayOffset++; renderChart(); };
  $('#day-next').onclick = () => { if (dayOffset > 0) { dayOffset--; renderChart(); } };
  $('#cmp-module').onchange = (e) => { store.set('sel#cmp-module', e.target.value); renderCompare(); };
  for (const id of ['#cmp-mode', '#cmp-milestone', '#cmp-from', '#cmp-to']) $(id).onchange = renderCompare;
  $('#cfg-id').value = cfg.id; $('#cfg-secret').value = cfg.secret;
  $('#redirect-uri').textContent = REDIRECT;
  $('#btn-connect').onclick = startLogin;
  $('#btn-sync').onclick = syncAll;
  $('#names-save').onclick = saveNames;
  $('#btn-logout').onclick = () => { if (confirm('Oublier la connexion Netatmo sur ce téléphone ?')) { tok = null; store.del('tok'); setStatus('Netatmo déconnecté.'); } };
  $('#ms-add').onclick = () => {
    const date = $('#ms-date').value, label = $('#ms-label').value.trim();
    if (!date || !label) return;
    milestones.push({ id: uid(), date, label }); store.set('ms', milestones);
    $('#ms-label').value = ''; renderEventLists(); fillSelects();
  };
  $('#pe-add').onclick = () => {
    const on = Date.parse($('#pe-on').value) / 1000, off = Date.parse($('#pe-off').value) / 1000;
    if (!on || !off || off <= on) { alert('Indique un début et une fin valides.'); return; }
    events.push({ id: uid(), kind: $('#pe-kind').value, on, off, src: 'manual' }); saveEvents(); renderEventLists();
  };
  document.body.addEventListener('click', (e) => {
    const d = e.target.closest('[data-del]'), m = e.target.closest('[data-delms]');
    if (d && confirm('Supprimer cette période ?')) { events = events.filter(x => x.id !== d.dataset.del); saveEvents(); renderEventLists(); renderToggles(); }
    if (m && confirm('Supprimer ce repère ?')) { milestones = milestones.filter(x => x.id !== m.dataset.delms); store.set('ms', milestones); renderEventLists(); fillSelects(); }
  });
  $('#btn-export').onclick = () => {
    const blob = new Blob([JSON.stringify({ v: 1, events, milestones }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'temperatures-maison-' + dayKey(now()) + '.json'; a.click();
  };
  $('#file-import').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      const ids = new Set(events.map(x => x.id));
      for (const x of j.events || []) if (!ids.has(x.id) && (x.kind === 'geo' || x.kind === 'fire') && Number.isFinite(x.on)) events.push(x);
      const mids = new Set(milestones.map(x => x.id));
      for (const x of j.milestones || []) if (!mids.has(x.id) && /^\d{4}-\d{2}-\d{2}$/.test(x.date)) milestones.push({ id: x.id, date: x.date, label: String(x.label || '') });
      saveEvents(); store.set('ms', milestones); renderEventLists(); renderToggles(); fillSelects();
      alert('Import terminé.');
    } catch { alert('Fichier illisible.'); }
  };
}

async function init() {
  bind();
  await handleRedirect();
  renderToggles(); renderEventLists(); renderNow(); fillSelects(); renderNames();
  setInterval(renderToggles, 60000);
  if (tok) {
    const last = store.get('lastSync', 0);
    if (now() - last > 600) syncAll(); else setStatus('À jour ' + new Date(last * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }));
  } else setStatus('Netatmo non connecté');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
