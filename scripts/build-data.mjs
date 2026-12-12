// Builds data.json for the SLC board (index.html + phone.html).
// Runs on GitHub Actions every ~15 minutes. Same card logic as the board's in-browser code.
// No API keys: UDOT data comes through the public relay Worker (which holds the key).
import fs from 'node:fs';

const OUT = process.env.OUT || 'data.json';
const UA = 'slc-board-data/1.0 (https://github.com/bflynfree/slc-board; bflynfree@users.noreply.github.com)';
const RELAY = process.env.RELAY_URL || 'https://udot-relay.bflynfree.workers.dev/';
const HEARTBEAT_MS = 30 * 60 * 1000;
const log = (...a) => console.log(...a);
const problems = [];

const ORIGIN = { name:'Salt Lake City, UT', lat:40.7539165, lon:-112.0440868 };
const DEST = [
  { name:'Burley, ID',        lat:42.5358, lon:-113.7928, via:'I-84 W', fallback:{duration:10924, distance:283000} },
  { name:'Mountain Home, ID', lat:43.1329, lon:-115.6912, via:'I-84 W', fallback:{duration:18058, distance:487293} },
  { name:'Idaho Falls, ID',   lat:43.4917, lon:-112.0339, via:'I-15 N', fallback:{duration:13000, distance:338000} },
  { name:'Dubois, ID',        lat:44.176298, lon:-112.230820, via:'I-15 N', fallback:{duration:15912, distance:429663} },
  { name:'Lima, MT',          lat:44.6369, lon:-112.5919, via:'I-15 N', fallback:{duration:19240, distance:498900} },
  { name:'Rock Springs, WY',  lat:41.586056, lon:-109.219454, via:'I-80 E', fallback:{duration:11880, distance:305775} },
  { name:'Wamsutter, WY',     lat:41.6678, lon:-107.9781, via:'I-80 E', fallback:{duration:14880, distance:386000} },
  { name:'Rawlins, WY',       lat:41.790788, lon:-107.239176, via:'I-80 E', fallback:{duration:18108, distance:479547} },
  { name:'Grand Junction, CO',lat:39.0639, lon:-108.5506, via:'I-70 E', fallback:{duration:16800, distance:430000} },
  { name:'Dove Creek, CO',    lat:37.7638, lon:-108.9057, via:'US-191', fallback:{duration:22863, distance:512205} },
  { name:'Beaver, UT',        lat:38.276900, lon:-112.641100, via:'I-15 S', fallback:{duration:12816, distance:328309} },
  { name:'St. George, UT',    lat:37.109877, lon:-113.583206, via:'I-15 S', fallback:{duration:18756, distance:494000} },
  { name:'Carlin, NV',        lat:40.713059, lon:-116.107088, via:'I-80 W', fallback:{duration:14508, distance:395846} }
];
const byDest = n => DEST.find(d => d.name === n);
const CARD_PLACES = ['Mountain Home, ID','Burley, ID','Lima, MT','Dubois, ID','Idaho Falls, ID','Carlin, NV']
  .map(byDest).concat([ORIGIN], ['Rock Springs, WY','Wamsutter, WY','Rawlins, WY','Grand Junction, CO','Dove Creek, CO','Beaver, UT','St. George, UT'].map(byDest));
const ALL = [ORIGIN, ...DEST];
const CORRIDORS = [
  ['Burley, ID', 'Mountain Home, ID'],
  ['Idaho Falls, ID', 'Dubois, ID', 'Lima, MT'],
  ['Rock Springs, WY', 'Wamsutter, WY', 'Rawlins, WY'],
  ['Grand Junction, CO'],
  ['Dove Creek, CO'],
  ['Beaver, UT', 'St. George, UT'],
  ['Carlin, NV']
];
const NWS_FORECAST = {
  'Mountain Home, ID': 'https://api.weather.gov/gridpoints/BOI/147,61/forecast',
  'Burley, ID': 'https://api.weather.gov/gridpoints/PIH/60,39/forecast',
  'Idaho Falls, ID': 'https://api.weather.gov/gridpoints/PIH/124,74/forecast',
  'Dubois, ID': 'https://api.weather.gov/gridpoints/PIH/122,107/forecast',
  'Lima, MT': 'https://api.weather.gov/gridpoints/TFX/39,16/forecast',
  'Rock Springs, WY': 'https://api.weather.gov/gridpoints/RIW/84,46/forecast',
  'Wamsutter, WY': 'https://api.weather.gov/gridpoints/RIW/127,46/forecast',
  'Rawlins, WY': 'https://api.weather.gov/gridpoints/CYS/29,50/forecast',
  'Grand Junction, CO': 'https://api.weather.gov/gridpoints/GJT/95,102/forecast',
  'Dove Creek, CO': 'https://api.weather.gov/gridpoints/GJT/77,45/forecast',
  'Beaver, UT': 'https://api.weather.gov/gridpoints/SLC/60,67/forecast',
  'St. George, UT': 'https://api.weather.gov/gridpoints/SLC/20,20/forecast',
  'Carlin, NV': 'https://api.weather.gov/gridpoints/LKN/110,128/forecast',
  'Salt Lake City, UT': 'https://api.weather.gov/gridpoints/SLC/95,176/forecast'
};
const WINTER_RE = /Winter Weather Advisory|Winter Storm Watch|Winter Storm Warning|Blizzard Watch|Blizzard Warning|Ice Storm Watch|Ice Storm Warning/i;
const OTHER_ALERT_RE = /Severe Thunderstorm Warning|Tornado Warning|High Wind Warning/i;
const WINTER_STATES = ['UT','ID','MT','WY','CO','NV'];

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function fetchJson(url, { ms = 12000, retries = 3, headers = {}, okStatuses = [] } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA, Accept: 'application/geo+json, application/json', ...headers } });
      clearTimeout(t);
      if (res.ok || okStatuses.includes(res.status)) return await res.json();
      lastErr = new Error('http ' + res.status);
      if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) break;
    } catch (e) { clearTimeout(t); lastErr = e; }
    await sleep(600 * (attempt + 1));
  }
  throw lastErr || new Error('fetch failed');
}
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
const r3 = v => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);

// ---------- wind sampling (same as index.html) ----------
function sampleCoords(coords, n) {
  if (!coords || !coords.length) return [];
  const count = Math.min(n, coords.length);
  const out = [];
  for (let i = 0; i < count; i++) out.push(coords[Math.round(i * (coords.length - 1) / Math.max(count - 1, 1))]);
  return out;
}
function firstGrid(prop) {
  const vals = (prop && prop.values) || [];
  const now = Date.now();
  const hit = vals.find(v => {
    const t = String(v.validTime || '');
    const start = Date.parse(t.split('/')[0]);
    const hours = /PT(\d+)H/.exec(t);
    const end = start + ((hours ? Number(hours[1]) : 1) * 3600000);
    return now >= start && now < end;
  }) || vals[0];
  return hit && hit.value != null ? hit.value : 0;
}
function toMph(value, uom) {
  const u = String(uom || '').toLowerCase();
  if (u.includes('m_s') || u.includes('m/s')) return value * 2.23694;
  if (u.includes('km_h') || u.includes('km/h')) return value * 0.621371;
  return value;
}
function codeFromText(t) {
  t = (t || '').toLowerCase();
  const parts = t.split(/\bthen\b/).map(s => s.trim()).filter(Boolean);
  const main = parts.length > 1 ? parts[parts.length - 1] : t;
  if (main.includes('thunder')) return 95;
  if (main.includes('snow')) return 73;
  if (main.includes('rain') || main.includes('shower')) return 63;
  if (main.includes('fog')) return 45;
  if (main.includes('cloud')) return 3;
  if (main.includes('sun') || main.includes('clear')) return 0;
  return 2;
}
const NWS_HDR = { Accept: 'application/geo+json' };
async function windAt(lat, lon) {
  const pt = await fetchJson('https://api.weather.gov/points/' + lat.toFixed(4) + ',' + lon.toFixed(4), { headers: NWS_HDR });
  const rel = pt.properties.relativeLocation && pt.properties.relativeLocation.properties;
  const loc = rel ? (rel.city + ', ' + rel.state) : '';
  try {
    const grid = pt.properties.forecastGridData ? await fetchJson(pt.properties.forecastGridData, { headers: NWS_HDR }) : null;
    const g = (grid && grid.properties) || {};
    const spd = Math.round(toMph(firstGrid(g.windSpeed), g.windSpeed && g.windSpeed.uom));
    const gst = Math.round(toMph(firstGrid(g.windGust) || firstGrid(g.windSpeed), (g.windGust && g.windGust.uom) || (g.windSpeed && g.windSpeed.uom)));
    const named = (loc === 'Salt Lake City, UT' && Math.hypot(lat - ORIGIN.lat, lon - ORIGIN.lon) > 0.15) ? '' : loc;
    if (spd || gst) {
      return { spd, gst, daySpd: spd, dayGst: gst, rain: 0, snow: firstGrid(g.snowfallAmount) / 25.4, ice: firstGrid(g.iceAccumulation) / 25.4, vis: firstGrid(g.visibility) ? Math.round(firstGrid(g.visibility) * 3.28084) : 99999, precip: 0, code: (firstGrid(g.snowfallAmount) || firstGrid(g.iceAccumulation)) ? 73 : 0, loc: named };
    }
  } catch (e) {}
  const fc = await fetchJson(pt.properties.forecast, { headers: NWS_HDR });
  const now = (fc.properties.periods || [])[0] || {};
  const nums = String(now.windSpeed || '').match(/\d+/g) || ['0'];
  const spd = Math.max(...nums.map(Number));
  const gustText = String(now.detailedForecast || '') + ' ' + String(now.shortForecast || '');
  const gmatch = gustText.match(/gusts?(?: as high as| up to| to)?\s*(\d+)/i);
  const gst = gmatch ? Number(gmatch[1]) : spd;
  const snow = /snow|ice|sleet|freezing|wintry/i.test(now.shortForecast || '');
  return { spd, gst, daySpd: spd, dayGst: gst, rain: 0, snow: snow ? 0.1 : 0, ice: 0, vis: 99999, precip: 0, code: snow ? 73 : codeFromText(now.shortForecast), loc };
}
function blankWind() {
  return { spd:0, gst:0, daySpd:0, dayGst:0, rain:0, snow:0, ice:0, vis:99999, precip:0, code:0, windLoc:'', snowLoc:'', visLoc:'' };
}
function foldWind(list) {
  return list.reduce((m, w) => ({
    spd: Math.max(m.spd, w.spd || 0),
    gst: Math.max(m.gst, w.gst || 0),
    daySpd: Math.max(m.daySpd, w.daySpd || 0),
    dayGst: Math.max(m.dayGst, w.dayGst || 0),
    rain: Math.max(m.rain, w.rain || 0),
    snow: Math.max(m.snow, w.snow || 0),
    ice: Math.max(m.ice || 0, w.ice || 0),
    vis: Math.min(m.vis == null ? 99999 : m.vis, w.vis == null ? 99999 : w.vis),
    precip: Math.max(m.precip, w.precip || 0),
    code: Math.max(m.code, w.code || 0),
    windLoc: (Math.max(w.spd || 0, w.gst || 0) > 45 && Math.max(w.spd || 0, w.gst || 0) >= Math.max(m.spd, m.gst)) ? (w.loc || m.windLoc || 'along the route') : m.windLoc,
    snowLoc: ((w.snow || 0) + (w.ice || 0) >= (m.snow || 0) + (m.ice || 0)) ? (w.loc || m.snowLoc) : m.snowLoc,
    visLoc: ((w.vis == null ? 99999 : w.vis) <= (m.vis == null ? 99999 : m.vis)) ? (w.loc || m.visLoc) : m.visLoc
  }), blankWind());
}
const ROUTE_WIND = {};
const ROUTE_PTS = {};
async function loadRouteWinds(prev) {
  await pool(CORRIDORS, 3, async names => {
    const stops = names.map(byDest).filter(Boolean);
    try {
      const chain = [ORIGIN, ...stops].map(p => p.lon + ',' + p.lat).join(';');
      const j = await fetchJson('https://router.project-osrm.org/route/v1/driving/' + chain + '?overview=simplified&geometries=geojson', { ms: 15000 });
      const coords = (j.routes && j.routes[0] && j.routes[0].geometry.coordinates) || [];
      if (!coords.length) throw new Error('empty route');
      const pts = sampleCoords(coords, Math.max(6, stops.length * 4));
      const winds = (await pool(pts, 4, async c => { try { return await windAt(c[1], c[0]); } catch (e) { return null; } })).filter(Boolean);
      if (!winds.length) throw new Error('no wind samples');
      let used = 0;
      stops.forEach((s, i) => {
        const cut = Math.round(((i + 1) / stops.length) * winds.length);
        const slice = winds.slice(0, Math.max(cut, used + 1));
        used = slice.length;
        ROUTE_WIND[s.name] = foldWind(slice);
        ROUTE_PTS[s.name] = pts.slice(0, Math.max(cut, 1));
      });
    } catch (e) {
      problems.push('route wind ' + names.join('/') + ': ' + e.message);
      stops.forEach(s => {
        if (prev && prev.routeWind && prev.routeWind[s.name]) { ROUTE_WIND[s.name] = prev.routeWind[s.name]; if (prev.routePts && prev.routePts[s.name]) ROUTE_PTS[s.name] = prev.routePts[s.name]; }
        else ROUTE_WIND[s.name] = null;
      });
    }
  });
}

// ---------- drive times (OSRM, same as index.html) ----------
async function osrmDrive(d) {
  const url = 'https://router.project-osrm.org/route/v1/driving/' + ORIGIN.lon + ',' + ORIGIN.lat + ';' + d.lon + ',' + d.lat + '?overview=false';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const j = await fetchJson(url, { ms: 12000, retries: 1, okStatuses: [400] });
      if (j.code === 'Ok' && j.routes && j.routes[0]) return { duration: j.routes[0].duration, distance: j.routes[0].distance, closed: false, live: true };
      if (j.code === 'NoRoute') return { duration: null, distance: null, closed: true, live: true };
    } catch (e) {}
    await sleep(400 * (attempt + 1));
  }
  return null;
}
function applyLiveTime(d, r) {
  const fb = d.fallback || {};
  const wx = ROUTE_WIND[d.name] || {};
  const baseDist = (r.distance != null ? r.distance : fb.distance);
  const miles = baseDist != null ? baseDist / 1609.34 : null;
  const baseline = miles != null ? Math.round((miles / 58) * 3600) : null;
  let factor = 1;
  const notes = [];
  if ((wx.snow || 0) >= 0.05 || (wx.code >= 71 && wx.code <= 86)) { factor += 0.35; notes.push('snow'); }
  else if ((wx.rain || 0) >= 0.05 || (wx.code >= 51 && wx.code <= 67) || (wx.code >= 80 && wx.code <= 82)) { factor += 0.15; notes.push('rain'); }
  if ((wx.gst || 0) >= 58 || (wx.dayGst || 0) >= 58) { factor += 0.20; notes.push('high wind'); }
  else if ((wx.gst || 0) >= 46 || (wx.dayGst || 0) >= 46) { factor += 0.12; notes.push('wind'); }
  const liveDur = baseline != null ? Math.round(baseline * factor) : null;
  const extra = (baseline && liveDur != null) ? (liveDur - baseline) : 0;
  const delayed = extra >= 3 * 3600;
  const closed = !!r.closed;
  return { duration: liveDur, returnDur: liveDur != null ? liveDur : null, distance: baseDist, closed, delayed,
    note: closed ? 'Road Closed?' : delayed ? 'Check route for issues' : (notes.length ? notes.join(' + ') : d.via) };
}

// ---------- city forecasts + alerts (same as index.html) ----------
async function nwsForecast(p) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let pt = null, fc = null;
      try {
        pt = await fetchJson('https://api.weather.gov/points/' + p.lat.toFixed(4) + ',' + p.lon.toFixed(4), { headers: NWS_HDR, retries: 2 });
        if (pt && pt.properties && pt.properties.forecast) fc = await fetchJson(pt.properties.forecast, { headers: NWS_HDR, retries: 2 });
      } catch (e) {}
      if (!fc || !fc.properties || !((fc.properties.periods || []).length)) {
        const fallback = NWS_FORECAST[p.name];
        if (!fallback) throw new Error('no forecast');
        fc = await fetchJson(fallback, { headers: NWS_HDR, retries: 2 });
      }
      const all = (fc && fc.properties && fc.properties.periods) || [];
      if (!all.length) throw new Error('no periods');
      const periods = all.filter(x => x.isDaytime).slice(0, 4);
      const days = periods.length ? periods : all.slice(0, 4);
      const now = (all[0] && all[0].temperature != null) ? all[0] : (days[0] || {});
      if (now.temperature == null) throw new Error('no temp');
      const spd = now.windSpeed ? Math.max(...(String(now.windSpeed).match(/\d+/g) || ['0']).map(Number)) : 0;
      let gst = spd, dir = 0;
      try {
        const gridUrl = (pt && pt.properties && pt.properties.forecastGridData) || (NWS_FORECAST[p.name] ? NWS_FORECAST[p.name].replace(/\/forecast$/, '') : null);
        const grid = gridUrl ? await fetchJson(gridUrl, { headers: NWS_HDR, retries: 2 }) : null;
        const g = (grid && grid.properties) || {};
        const ggst = Math.round(toMph(firstGrid(g.windGust) || firstGrid(g.windSpeed), (g.windGust && g.windGust.uom) || (g.windSpeed && g.windSpeed.uom)));
        dir = Math.round(firstGrid(g.windDirection) || 0);
        if (ggst) gst = Math.max(gst, ggst);
      } catch (e) {}
      const gmatch = String(now.detailedForecast || '').match(/gusts?(?: as high as| up to| to)?\s*(\d+)/i);
      if (gmatch) gst = Math.max(gst, Number(gmatch[1]));
      return {
        t: now.temperature, s: now.shortForecast || '', w: spd, g: gst, dir,
        days: days.map(x => ({ t: x.startTime.slice(0, 10), hi: x.temperature, s: x.shortForecast || '' }))
      };
    } catch (e) {
      if (attempt === 2) return null;
      await sleep(400 * (attempt + 1));
    }
  }
  return null;
}
async function nwsAlert(p) {
  try {
    const j = await fetchJson('https://api.weather.gov/alerts/active?point=' + p.lat.toFixed(4) + ',' + p.lon.toFixed(4), { headers: NWS_HDR, retries: 2 });
    const feats = j.features || [];
    const winter = feats.find(f => WINTER_RE.test((f.properties && f.properties.event) || ''));
    const hit = winter || feats.find(f => OTHER_ALERT_RE.test((f.properties && f.properties.event) || ''));
    return hit ? hit.properties.event : null;
  } catch (e) { return null; }
}

// ---------- winter corridor zones (same as index.html) ----------
function milesBetween(a, b) {
  const R = 3958.8;
  const dLat = (b.lat - a.lat) * Math.PI / 180, dLon = (b.lon - a.lon) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
function nearCorridor(pt, dest, band) {
  const steps = 12;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = { lat: ORIGIN.lat + (dest.lat - ORIGIN.lat) * t, lon: ORIGIN.lon + (dest.lon - ORIGIN.lon) * t };
    if (milesBetween(pt, p) <= band) return true;
  }
  return false;
}
function ringsOf(coords) {
  const out = [];
  (function walk(n) {
    if (!n || !n.length) return;
    if (typeof n[0][0] === 'number') out.push(n);
    else n.forEach(walk);
  })(coords);
  return out;
}
function pip(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function inAnyPoly(lon, lat, polys) {
  for (const c of polys) for (const ring of ringsOf(c)) if (pip(lon, lat, ring)) return true;
  return false;
}
function corridorSamples(p) {
  const rp = ROUTE_PTS[p.name];
  if (rp && rp.length > 1) {
    const s = sampleCoords(rp, 13).map(c => [c[1], c[0]]);
    if (s.length > 1) return s;
  }
  const out = [];
  for (let i = 0; i < 13; i++) { const t = i / 12; out.push([ORIGIN.lat + (p.lat - ORIGIN.lat) * t, ORIGIN.lon + (p.lon - ORIGIN.lon) * t]); }
  return out;
}
async function loadWinterHits() {
  const alerts = [];
  await Promise.all(WINTER_STATES.map(async st => {
    try {
      const j = await fetchJson('https://api.weather.gov/alerts/active?area=' + st, { headers: NWS_HDR });
      (j.features || []).forEach(f => {
        const ev = f.properties && f.properties.event;
        if (ev && WINTER_RE.test(ev)) {
          const areaDesc = f.properties.areaDesc || '';
          if (alerts.some(a => a.event === ev && a.areaDesc === areaDesc)) return;
          alerts.push({ event: ev, areaDesc, polys: [], zones: ((f.properties.geocode || {}).UGC) || [] });
        }
      });
    } catch (e) { problems.push('winter alerts ' + st + ': ' + e.message); }
  }));
  const zoneCache = {};
  const allZones = [...new Set(alerts.flatMap(a => a.zones))];
  await pool(allZones, 4, async z => {
    try {
      const j = await fetchJson('https://api.weather.gov/zones/forecast/' + z, { headers: NWS_HDR, retries: 2 });
      const c = (j.geometry && j.geometry.coordinates) || null;
      if (c) zoneCache[z] = c;
    } catch (e) {}
  });
  for (const a of alerts) for (const z of a.zones) if (zoneCache[z]) a.polys.push(zoneCache[z]);
  const live = alerts.filter(a => a.polys.length);
  const hits = {};
  ALL.forEach(x => { hits[x.name] = null; });
  for (const a of live) {
    ALL.forEach(x => {
      if (hits[x.name]) return;
      const cands = [[x.lat, x.lon]].concat(corridorSamples(x));
      if (cands.some(pt => inAnyPoly(pt[1], pt[0], a.polys))) hits[x.name] = a.event;
    });
  }
  return { hits, alerts: live.map(a => ({ event: a.event, areaDesc: a.areaDesc })) };
}

// ---------- UDOT closures + out-of-state alerts via the relay (events, passes, alerts, message signs) ----------
const PLACES = [
  ['carlin tunnels', 'Carlin Tunnels, NV', 'NV', 40.7152, -116.1070], ['carlin', 'Carlin, NV', 'NV', 40.7131, -116.1071],
  ['elko', 'Elko, NV', 'NV', 40.8324, -115.7631], ['wells', 'Wells, NV', 'NV', 41.1113, -114.9648],
  ['west wendover', 'West Wendover, NV', 'NV', 40.7391, -114.0737], ['wendover', 'Wendover, UT/NV', 'NV', 40.7391, -114.0373],
  ['battle mountain', 'Battle Mountain, NV', 'NV', 40.6422, -116.9337], ['winnemucca', 'Winnemucca, NV', 'NV', 40.9730, -117.7357],
  ['lovelock', 'Lovelock, NV', 'NV', 40.1788, -118.4735], ['reno', 'Reno, NV', 'NV', 39.5296, -119.8138],
  ['mesquite', 'Mesquite, NV', 'NV', 36.8055, -114.0672], ['las vegas', 'Las Vegas, NV', 'NV', 36.1716, -115.1391],
  ['ely', 'Ely, NV', 'NV', 39.2474, -114.8886],
  ['evanston', 'Evanston, WY', 'WY', 41.2683, -110.9632], ['fort bridger', 'Fort Bridger, WY', 'WY', 41.3186, -110.3918],
  ['little america', 'Little America, WY', 'WY', 41.5391, -109.6910], ['green river, wy', 'Green River, WY', 'WY', 41.5286, -109.4660],
  ['rock springs', 'Rock Springs, WY', 'WY', 41.5875, -109.2029], ['wamsutter', 'Wamsutter, WY', 'WY', 41.6678, -107.9781],
  ['rawlins', 'Rawlins, WY', 'WY', 41.7911, -107.2387], ['laramie', 'Laramie, WY', 'WY', 41.3114, -105.5911],
  ['cheyenne', 'Cheyenne, WY', 'WY', 41.1400, -104.8202], ['sinclair', 'Sinclair, WY', 'WY', 41.7766, -107.1114],
  ['pocatello', 'Pocatello, ID', 'ID', 42.8713, -112.4455], ['idaho falls', 'Idaho Falls, ID', 'ID', 43.4917, -112.0339],
  ['burley', 'Burley, ID', 'ID', 42.5358, -113.7928], ['twin falls', 'Twin Falls, ID', 'ID', 42.5630, -114.4609],
  ['mountain home', 'Mountain Home, ID', 'ID', 43.1329, -115.6912], ['boise', 'Boise, ID', 'ID', 43.6150, -116.2023],
  ['malad', 'Malad City, ID', 'ID', 42.1913, -112.2497], ['dubois', 'Dubois, ID', 'ID', 44.1763, -112.2308],
  ['monida', 'Monida Pass, MT', 'MT', 44.5586, -112.3125], ['lima', 'Lima, MT', 'MT', 44.6369, -112.5919],
  ['dillon', 'Dillon, MT', 'MT', 45.2166, -112.6377], ['butte', 'Butte, MT', 'MT', 46.0038, -112.5348],
  ['grand junction', 'Grand Junction, CO', 'CO', 39.0639, -108.5506], ['dove creek', 'Dove Creek, CO', 'CO', 37.7638, -108.9057],
  ['cortez', 'Cortez, CO', 'CO', 37.3489, -108.5859], ['denver', 'Denver, CO', 'CO', 39.7392, -104.9903],
  ['page', 'Page, AZ', 'AZ', 36.9147, -111.4558], ['kanab', 'Kanab, UT', 'UT', 37.0475, -112.5263],
  ['flagstaff', 'Flagstaff, AZ', 'AZ', 35.1983, -111.6513], ['ontario', 'Ontario, OR', 'OR', 44.0266, -116.9629],
  ['farmington', 'Farmington, NM', 'NM', 36.7281, -108.2187]
];
PLACES.sort((a, b) => b[0].length - a[0].length);
const STATE_NAMES = { nevada: 'NV', idaho: 'ID', wyoming: 'WY', colorado: 'CO', arizona: 'AZ', montana: 'MT', oregon: 'OR', 'new mexico': 'NM' };
const OUT_STATES = ['NV', 'ID', 'WY', 'CO', 'AZ', 'MT', 'OR', 'NM'];
function findPlace(text) {
  const low = text.toLowerCase();
  let best = null;
  for (const pl of PLACES) {
    const re = new RegExp('\\b' + pl[0].replace(/[.*+?^()|[\]\\]/g, '\\$&') + '\\b');
    const m = re.exec(low);
    if (m && (!best || m.index < best.idx)) best = { idx: m.index, name: pl[1], state: pl[2], lat: pl[3], lon: pl[4] };
  }
  return best;
}
const CLOSED_RE = /\b(closed|closure)\b/i;
const BLOCK_RE = /\b(accident|crash|collision|blocked|blocking|overturned|jackknifed|disabled)\b/i;
const WX_RE = /\b(blizzard|black ice|chain law|chains?|chain requirement|high winds?|wind advisory|winds?|snow|snowing|whiteout|white-out|ice|icy|slick|winter|fog|dust|visibility|avalanche|slide|flood(?:ing)?|rock ?fall|travel advisory|no travel)\b/i;
function parseAlert(raw, src, tsec) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (/re-?opened|no longer closed|now open|has been lifted/i.test(text)) return null;
  let type = null, closed = false;
  if (CLOSED_RE.test(text)) { type = 'closure'; closed = true; }
  else if (BLOCK_RE.test(text) && /\b(I|US|SR)-?\s?\d{1,3}\b/i.test(text)) { type = 'closure'; }
  else if (WX_RE.test(text)) { type = 'weather'; }
  if (!type) return null;
  const place = findPlace(text);
  let state = place ? place.state : null;
  if (!state) { const m = text.match(/,\s*(NV|ID|WY|CO|AZ|MT|OR|NM)\b/); if (m) state = m[1]; }
  if (!state) { const m = text.toLowerCase().match(/\b(nevada|idaho|wyoming|colorado|arizona|montana|oregon|new mexico)\b/); if (m) state = STATE_NAMES[m[1]]; }
  if (!state || !OUT_STATES.includes(state)) return null;
  const rm = text.match(/\b(I|US|SR)-?\s?(\d{1,3})\b/i);
  const road = rm ? (rm[1].toUpperCase() + '-' + rm[2]) : '';
  let loc = place ? place.name : '';
  if (!loc) { const lm = text.match(/\b(?:at|near|in|between)\s+([A-Za-z0-9 .'\/-]{3,40}?)(?:[,.]|\s+(?:use|please|expect|due)\b|$)/i); if (lm) loc = lm[1].trim(); }
  let msg = text.replace(/\bPlease visit \S+( for more information)?\.?/i, '').trim();
  if (src === 'sign') msg = msg.replace(/\s+/g, ' ');
  if (msg.length > 140) msg = msg.slice(0, 137).trim() + '...';
  const norm = text.toUpperCase().replace(/\b(EB|WB|NB|SB)\b/g, '').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const key = type + '|' + closed + '|' + road + '|' + state + '|' + loc.toLowerCase() + (loc ? '' : '|' + norm.slice(0, 50));
  const a = { key, state, road, loc, type, closed, msg, src, time: tsec ? new Date(tsec * 1000).toISOString() : null };
  if (place) { a.lat = r3(place.lat); a.lon = r3(place.lon); }
  return a;
}
async function loadUdot() {
  const get = async type => {
    try { const j = await fetchJson(RELAY + '?type=' + type, { ms: 15000, headers: { Accept: 'application/json' } }); return Array.isArray(j) ? j : []; }
    catch (e) { problems.push('relay ' + type + ': ' + e.message); return null; }
  };
  const [events, passes, alertsRaw, signs] = await Promise.all([get('event'), get('mountainpasses'), get('alerts'), get('messagesigns')]);
  const nowSec = Date.now() / 1000;
  const closures = (events || []).filter(e => String(e.EventCategory || '').toLowerCase() === 'road closure' && e.Latitude && e.Longitude)
    .map(e => { const label = e.RoadwayName || e.Name || e.Location || 'Utah closure'; return { label, interstate: /\bI[-\s]?\d|\bInterstate\b/i.test(label), lat: e.Latitude, lon: e.Longitude, src: 'event' }; });
  const closedPasses = (passes || []).filter(p => (p.SeasonalInfo || []).some(s => /closed/i.test(s.SeasonalClosureStatus || '')) && p.Latitude && p.Longitude)
    .map(p => ({ label: (p.Name || 'Pass') + ' closed', interstate: false, lat: p.Latitude, lon: p.Longitude, src: 'pass' }));
  // out-of-state alerts: UDOT statewide alerts + message signs, de-duplicated
  const found = new Map();
  const add = (a) => {
    if (!a) return;
    const old = found.get(a.key);
    if (!old) { a.n = 1; found.set(a.key, a); }
    else { old.n++; if (a.time && (!old.time || a.time > old.time)) old.time = a.time; }
  };
  (alertsRaw || []).forEach(a => {
    if (a.StartTime && a.StartTime > nowSec + 3600) return;
    if (a.EndTime && a.EndTime < nowSec) return;
    add(parseAlert((a.Message || '') + ' ' + (a.Notes || ''), 'alert', a.LastUpdated || a.StartTime));
  });
  (signs || []).forEach(s => add(parseAlert((s.Messages || []).join(' '), 'sign', s.LastUpdated)));
  const rank = a => (a.closed ? 0 : a.type === 'closure' ? 1 : 2);
  const alerts = [...found.values()].sort((a, b) => rank(a) - rank(b) || String(b.time || '').localeCompare(String(a.time || ''))).slice(0, 20)
    .map((a, i) => { const { key, ...rest } = a; return { id: i + 1, ...rest }; });
  // interstate closures out of state close the matching corridor cards
  const extras = alerts.filter(a => a.closed && /^I-/.test(a.road) && a.lat != null)
    .map(a => ({ label: a.road + ' closed at ' + (a.loc || a.state), interstate: true, lat: a.lat, lon: a.lon }));
  const hits = {};
  DEST.forEach(d => { hits[d.name] = []; });
  closures.forEach(c => DEST.forEach(d => { if (nearCorridor(c, d, 25)) hits[d.name].push({ label: c.label, interstate: c.interstate }); }));
  closedPasses.forEach(c => DEST.forEach(d => { if (nearCorridor(c, d, 30)) hits[d.name].push({ label: c.label, interstate: false }); }));
  extras.forEach(c => DEST.forEach(d => { if (nearCorridor(c, d, 25)) hits[d.name].push({ label: c.label, interstate: true }); }));
  return {
    hits, ok: { event: events !== null, passes: passes !== null, alerts: alertsRaw !== null, messagesigns: signs !== null },
    closures: [...closures, ...closedPasses].map(c => ({ ...c, lat: r3(c.lat), lon: r3(c.lon) })),
    alerts
  };
}

// ---------- compose cards (same rules as index.html paintWx) ----------
function buildCards(forecasts, alerts, winterHits, udotHits, eta) {
  const built = CARD_PLACES.map(p => {
    const j = forecasts[p.name];
    if (!j) return { p, j: null };
    const rw = ROUTE_WIND[p.name];
    const spd = Math.round(rw ? Math.max(rw.spd || 0, rw.daySpd || 0, j.w || 0) : (j.w || 0));
    const gst = Math.round(rw ? Math.max(rw.gst || 0, rw.dayGst || 0, j.g || 0) : (j.g || 0));
    return { p, j, rw, spd, gst, official: alerts[p.name] || '', via: null };
  });
  const byName = {};
  built.forEach(b => { byName[b.p.name] = b; });
  CORRIDORS.forEach(names => {
    for (let i = 1; i < names.length; i++) {
      const near = byName[names[i - 1]], far = byName[names[i]];
      if (!near || !far || !near.j || !far.j) continue;
      const nearRed = near.spd > 45;
      const nearYellow = !nearRed && (near.spd > 35 || near.gst >= 45 || near.official);
      if (nearRed) {
        far.spd = Math.max(far.spd, near.spd);
        far.gst = Math.max(far.gst, near.gst);
        far.via = near.p.name;
      } else if (nearYellow) {
        far.spd = Math.max(far.spd, near.spd);
        far.gst = Math.max(far.gst, near.gst);
        if (near.official && !far.official) far.official = near.official;
        far.via = near.p.name;
      }
    }
  });
  return built.map(b => {
    const p = b.p;
    if (!b.j) return { name: p.name, ok: false };
    const nws = !!b.official;
    const windHigh = b.spd > 45;
    const windCaution = !windHigh && (b.spd > 35 || b.gst >= 45 || nws);
    const udot = udotHits[p.name] || [];
    const interstateClosed = udot.some(h => h.interstate);
    const winterEvent = winterHits[p.name] || (b.official && WINTER_RE.test(b.official) ? b.official : null) || null;
    const noLcv = windHigh || interstateClosed || !!winterEvent;
    let status = 'none', label = 'Clear';
    if (noLcv) { status = 'red'; label = interstateClosed ? 'Interstate Closed' : (winterEvent ? winterEvent : 'Winds 45+ No LCV'); }
    else if (windCaution) { status = 'yellow'; label = 'Caution'; }
    else if (udot.length) label = 'UDOT: ' + (udot[0].label || udot[0]);
    const card = { name: p.name, ok: true, t: b.j.t, s: b.j.s, w: b.j.w, g: b.j.g, dir: b.j.dir, days: b.j.days,
      alert: alerts[p.name] || null, spd: b.spd, gst: b.gst, status, label };
    if (eta[p.name]) card.eta = eta[p.name];
    return card;
  });
}

// ---------- main ----------
const prev = (() => { try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { return null; } })();
const prevFresh = prev && prev.generatedMs && (Date.now() - prev.generatedMs) < 3 * 3600 * 1000 ? prev : null;

const [udotRes, fcRows, windRes] = await Promise.all([
  loadUdot(),
  pool(CARD_PLACES, 4, async p => ({ name: p.name, j: await nwsForecast(p), alert: await nwsAlert(p) })),
  loadRouteWinds(prevFresh)
]);
const winterRes = await loadWinterHits();

const forecasts = {}, alertsByName = {};
for (const r of fcRows) {
  let j = r.j;
  if (!j && prevFresh) { const old = (prevFresh.cards || []).find(c => c.name === r.name && c.ok); if (old) { j = { t: old.t, s: old.s, w: old.w, g: old.g, dir: old.dir, days: old.days }; problems.push('forecast ' + r.name + ': reused previous'); } }
  if (!j) problems.push('forecast ' + r.name + ': failed');
  forecasts[r.name] = j;
  alertsByName[r.name] = r.alert;
}

const etaByName = {};
const driveRows = await pool(DEST, 3, async d => ({ d, raw: await osrmDrive(d) }));
for (const { d, raw } of driveRows) {
  let base = raw;
  if (!base) {
    const old = prevFresh && prevFresh.drive && prevFresh.drive[d.name];
    problems.push('osrm ' + d.name + ': ' + (old ? 'reused previous' : 'used fallback time'));
    base = old ? { duration: old.baseDuration, distance: old.baseDistance, closed: !!old.baseClosed } : { duration: d.fallback.duration, distance: d.fallback.distance, closed: false };
  }
  const r = applyLiveTime(d, base);
  etaByName[d.name] = { duration: r.duration, returnDur: r.returnDur, distance: r.distance, closed: r.closed, delayed: r.delayed, note: r.note, via: d.via };
  etaByName[d.name].baseDistance = base.distance; etaByName[d.name].baseDuration = base.duration; etaByName[d.name].baseClosed = !!base.closed;
}
// previous OSRM base figures are kept in a compact side map so a failed OSRM call can reuse them
const drive = {};
for (const d of DEST) { const e = etaByName[d.name]; drive[d.name] = { baseDuration: e.baseDuration, baseDistance: e.baseDistance, baseClosed: e.baseClosed }; delete e.baseDistance; delete e.baseDuration; delete e.baseClosed; }

const cards = buildCards(forecasts, alertsByName, winterRes.hits, udotRes.hits, etaByName);
const routePts = {};
Object.keys(ROUTE_PTS).forEach(k => { routePts[k] = ROUTE_PTS[k].map(c => [Math.round(c[0] * 1000) / 1000, Math.round(c[1] * 1000) / 1000]); });
const routeWind = {};
Object.keys(ROUTE_WIND).forEach(k => {
  const w = ROUTE_WIND[k];
  routeWind[k] = w ? Object.fromEntries(Object.entries(w).map(([a, b]) => [a, r3(b)])) : null;
});

const data = {
  version: 1,
  generated: new Date().toISOString(),
  generatedMs: Date.now(),
  cards,
  eta: DEST.map(d => ({ name: d.name, ...etaByName[d.name] })),
  routeWind, routePts, drive,
  winterHits: winterRes.hits,
  winterAlerts: winterRes.alerts,
  udotHits: udotRes.hits,
  closures: udotRes.closures,
  alerts: udotRes.alerts,
  sources: { relay: udotRes.ok, problems }
};

const strip = d => JSON.stringify({ ...d, generated: 0, generatedMs: 0 });
if (prev && strip(prev) === strip(data) && (Date.now() - prev.generatedMs) < HEARTBEAT_MS) {
  log('No change and previous data is fresh; keeping existing', OUT);
} else {
  fs.writeFileSync(OUT, JSON.stringify(data));
  log('Wrote', OUT, fs.statSync(OUT).size, 'bytes');
}
const red = cards.filter(c => c.status === 'red').map(c => c.name + ' (' + c.label + ')');
const yel = cards.filter(c => c.status === 'yellow').map(c => c.name);
log('Cards ok:', cards.filter(c => c.ok).length + '/' + cards.length, '| red:', red.join('; ') || 'none', '| yellow:', yel.join(', ') || 'none');
log('Closures:', udotRes.closures.length, '| out-of-state alerts:', udotRes.alerts.length, '| relay ok:', JSON.stringify(udotRes.ok));
if (problems.length) log('Problems:\n - ' + problems.join('\n - '));
const okCards = cards.filter(c => c.ok).length;
if (okCards < 7) { console.error('Too few cards built; not publishing'); fs.existsSync(OUT) && prev && fs.writeFileSync(OUT, JSON.stringify(prev)); process.exit(1); }
