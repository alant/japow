// japow-api: the small backend for japow.ahtang.com. It reads the sources a browser can't (no CORS for our origin)
// and serves them as JSON:
//
//   GET /v1/road   Hokkaido road closures (通行規制), road cameras and road weather stations around Sapporo, CTS,
//                  Lake Toya, Niseko, Rusutsu and Kiroro, from MLIT's 道路情報提供システム (road-info-prvs.mlit.go.jp)
//   GET /v1/resorts lift status for the resorts yukiyama doesn't cover: Rusutsu, from rusutsu.com
//   GET /v1/forecast Open-Meteo's forecast for the page's points, cached 30 minutes, so visitors share one fetch
//                  instead of each spending its own network's free quota (10,000 calls a day per IP; the page's
//                  request counts as about 20). Only the page's own request is accepted (see forecastUrl()).
//
// MLIT's JSON sends CORS only to www.jartic-ri2maps.org, and lives under a folder that changes every 5 minutes
// (`backup/<yyyymmddhhmmss>/<key>/`), named in a script tag of every page; so the Worker reads a page first to learn
// the current folder. The old Hokkaido site (info-road.hdb.hkd.mlit.go.jp) only redirects there now, and it rejects
// requests from outside Japan; road-info-prvs doesn't (checked from the US and from a Japan server, Dec 2026).
//
// Answers are cached per Cloudflare data center (Cache API) for 5 minutes: MLIT updates every 5-10 minutes and has
// no quota. Closure details (road name, section, cause, detour) come from one HTML page per closure and language,
// cached for 30 minutes. A per-IP rate limit turns away anything hammering the Worker. Only the site's origins get
// CORS headers.

const ORIGINS = [/^https:\/\/japow\.ahtang\.com$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];
const UA = 'japow.ahtang.com (+https://japow.ahtang.com; conditions page)';
// Bump SHAPE when the answer's JSON shape changes, so cached answers from the old code are dropped at once.
const SHAPE = 4;
const TTL = { road: 300, resorts: 300, forecast: 1800 };  // seconds
const ttlOf = (kind, status) => status === 200 ? TTL[kind] : 60;

// ---------- MLIT road information ----------
const MLIT = 'https://www.road-info-prvs.mlit.go.jp/roadinfo';
const HOKKAIDO = '81';  // MLIT's 整備局 code for the Hokkaido Regional Development Bureau
// First-level JIS mesh squares (40' latitude x 1° longitude) covering Lake Toya to Sapporo and CTS.
const MESHES = ['6340', '6341', '6440', '6441'];
// What the page covers: Lake Toya (42.5) to Ishikari/Otaru (43.25), Shakotan side of Niseko (140.45) to CTS (141.8).
const BOX = { s: 42.45, n: 43.25, w: 140.45, e: 141.8 };
const inBox = (lat, lon) => lat >= BOX.s && lat <= BOX.n && lon >= BOX.w && lon <= BOX.e;
// Details are one page per closure and language; capped so a stormy day stays inside the Worker's subrequest limit
// (50 on the free plan: 1 folder lookup + 4 meshes + 4 camera/weather lists + 3 per closure).
const MAX_DETAILS = 12;
const LANGS = { ja: 'pc', en: 'pcen', zh: 'pccn' };

async function get(url, as = 'json') {
  // Upstream calls time out so a slow MLIT doesn't hold every visitor.
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) { res.body?.cancel(); throw new Error(`MLIT: HTTP ${res.status} from ${url.replace(MLIT, 'road-info-prvs.mlit.go.jp/roadinfo')}`); }
  return as === 'json' ? res.json() : res.text();
}

// The data folder of the moment, from the script tag every page carries, e.g.
// <script src="../backup/20261230085000/FJVrc7KJMc4HjIOh/9Hh7v54O.js">.
async function dataFolder() {
  const html = await get(`${MLIT}/pc/pcTukokisei_${HOKKAIDO}_1.html`, 'text');
  const m = html.match(/backup\/(\d{14})\/([A-Za-z0-9]+)\//);
  if (!m) throw new Error('MLIT: no backup/<time>/<key>/ folder named in pcTukokisei_81_1.html (page layout changed?)');
  return { base: `${MLIT}/backup/${m[1]}/${m[2]}/`, stamp: m[1] };
}
// "20261230085000" (JST) → epoch ms
const stampMs = s => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10) - 9, +s.slice(10, 12), +s.slice(12, 14) || 0);
// "2026-12-30 08:50:00" (JST) → epoch ms
const jstMs = s => s && /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(s) ? stampMs(s.replace(/\D/g, '').padEnd(14, '0')) : null;

// Keep every 3rd-ish point of a closure's line: enough to draw and to match to a route, far less JSON.
function thin(coords, tol = 0.0004) {
  const out = [];
  for (const p of coords) {
    const last = out[out.length - 1];
    if (!last || Math.abs(p[0] - last[1]) > tol || Math.abs(p[1] - last[0]) > tol) out.push([+p[1].toFixed(5), +p[0].toFixed(5)]);
  }
  const end = coords[coords.length - 1];
  if (end && out.length > 1) out[out.length - 1] = [+end[1].toFixed(5), +end[0].toFixed(5)];
  return out;
}

// One closure's details page, in one language: a table of 13 rows in a fixed order (road, direction, from, to,
// length, restriction, reason, start, planned end, status, detour, remarks) under a title like
// "Road closed（Prefectural highways）". Rows are read by position, since each language labels them differently.
const DETAIL_ROWS = ['road', 'direction', 'from', 'to', 'length', 'restriction', 'reason', 'start', 'end', 'status', 'detour', 'remarks'];
const unent = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
const clean = s => unent(s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
function parseDetail(html) {
  const title = html.match(/class="noButtonWidth">([\s\S]*?)<\/div>/);
  const cells = [...html.matchAll(/class="shosaiValueCell">([\s\S]*?)<\/td>/g)].map(m => clean(m[1]));
  if (!cells.length) return null;
  const out = { title: title ? clean(title[1]) : '' };
  DETAIL_ROWS.forEach((k, i) => { const v = cells[i]; if (v && v !== '-') out[k] = v; });
  return out;
}
async function detail(id, lang, ctx) {
  const url = `${MLIT}/${LANGS[lang]}/pcTukokiseiDetail_${id}.html`;
  const key = new Request(`https://japow-api.cache/detail/${lang}/${id}?shape=${SHAPE}`);
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const d = parseDetail(await get(url, 'text'));
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(d), { headers: { 'cache-control': 'public, max-age=1800' } })));
  return d;
}

// 規制内容 (kisei_naiyo_cd): 1 closed, 8 closed (another kind of order), 4 lane closed, 5 one lane alternating,
// 6 chains required, 9 moving work zone. 規制内容詳細 2 under a closure means a seasonal winter closure (冬期通行止),
// the roads that are shut all winter. Same grouping as MLIT's own map (getLayerGroupNumber in Tukokisei.js).
function kindOf(r) {
  const k = +r.kisei_naiyo_cd, d = +r.kisei_naiyo_shosai_cd;
  if (k === 1 && d === 2) return 'winter';
  if (k === 1 || k === 8) return 'closed';
  return { 4: 'lane', 5: 'alternating', 6: 'chains', 9: 'moving' }[k] || 'other';
}

async function closures(base, ctx) {
  const lists = await Promise.allSettled(MESHES.map(m => get(`${base}TukoKisei/${m}.json`)));
  const failed = lists.filter(l => l.status === 'rejected');
  if (failed.length === lists.length) throw failed[0].reason;
  const seen = new Set(), out = [];
  for (const l of lists) for (const r of l.value || []) {
    const id = r.same_tukokisei_info_id;
    if (!id || seen.has(id)) continue;  // a closure that crosses a mesh line is in both
    seen.add(id);
    const pt = r.iconData?.point?.map(Number);  // [lon, lat]
    if (!pt || !inBox(pt[1], pt[0])) continue;
    let line = [];
    try { line = (JSON.parse(r.geo_json).geometry?.coordinates || []).map(c => thin(c)); } catch { /* no line: the icon still shows */ }
    out.push({
      id, kind: kindOf(r), underway: r.kisei_jishi_jyokyo === '1', start: jstMs(r.kisei_kaishi_nichiji),
      lat: pt[1], lon: pt[0], line,
    });
  }
  // Details for the ones that matter most first: closures in effect now, newest first; seasonal winter closures last.
  const rank = c => (c.kind === 'winter' ? 2 : 0) + (c.underway ? 0 : 1);
  out.sort((a, b) => rank(a) - rank(b) || (b.start ?? 0) - (a.start ?? 0));
  await Promise.all(out.slice(0, MAX_DETAILS).map(async c => {
    const got = await Promise.allSettled(Object.keys(LANGS).map(lang => detail(c.id, lang, ctx)));
    c.detail = {};
    Object.keys(LANGS).forEach((lang, i) => { if (got[i].value) c.detail[lang] = got[i].value; });
  }));
  return { closures: out, meshErrors: failed.map(f => f.reason.message) };
}

// Road cameras: ImageList/81.json (Japanese) and 81_en.json, grouped by route ("30230&国道230号": [{R_30230: {...}}]).
// Each camera lists its last three frames, newest first, as thumbnails ("20261230085000/s_811820012B.jpeg"); the
// full 720x480 frame is the same path without "s_". Images are served without a Referer check (Dec 2026).
async function cameras(base) {
  const [ja, en] = await Promise.all([get(`${base}ImageList/${HOKKAIDO}.json`), get(`${base}ImageList/${HOKKAIDO}_en.json`).catch(() => ({}))]);
  const flat = list => Object.values(list).flat().map(o => Object.values(o)[0]).filter(Boolean);
  const enById = new Map(flat(en).map(c => [c.doro_gazo_joho_kanri_id, c]));
  const out = [];
  for (const c of flat(ja)) {
    const [lon, lat] = (c.gis_point || []).map(Number);
    if (!inBox(lat, lon)) continue;
    const e = enById.get(c.doro_gazo_joho_kanri_id) || {};
    out.push({
      id: c.doro_gazo_joho_kanri_id, lat, lon, kp: c.kyorihyo ? +c.kyorihyo : null,
      name: { ja: c.image_name || c.kansoku_chiten_mei, en: e.shozaichi_en || null },
      road: { ja: c.teikyo_rosen_mei, en: e.teikyo_rosen_mei_en || null }, routeNo: c.kokudo_no || null,
      frames: (c.fileList || []).filter(f => f.file && f.kiki_jotai_cd === 1).map(f => ({
        t: jstMs(f.get_datetime), thumb: `${MLIT}/img/doro_gazo/pc/${f.file}`, full: `${MLIT}/img/doro_gazo/pc/${f.file.replace('/s_', '/')}`,
      })),
    });
  }
  return out;
}

// Road weather stations (道路気象): Kisho/81.json and 81_en.json, grouped by area. "-" means no reading.
const num = v => v == null || v === '-' || v === '' ? null : +v;
async function weather(base) {
  const [ja, en] = await Promise.all([get(`${base}Kisho/${HOKKAIDO}.json`), get(`${base}Kisho/${HOKKAIDO}_en.json`).catch(() => ({}))]);
  const enById = new Map(Object.values(en).flat().map(s => [s.sensor_id, s]));
  const out = [];
  for (const s of Object.values(ja).flat()) {
    let lon, lat;
    try { [lon, lat] = JSON.parse(s.gis_point).coordinates; } catch { continue; }
    if (!inBox(lat, lon)) continue;
    const e = enById.get(s.sensor_id) || {};
    out.push({
      id: s.sensor_id, lat, lon, t: jstMs(s.date_time), routeNo: s.kokudo_no || null,
      name: { ja: s.pc_hyoji_meisho || s.kansoku_ichi_meisho_kanji_mojiretsu, en: e.kansoku_ichi_meisho_kanji_mojiretsu_en || null },
      road: { ja: s.rosen_meisho, en: e.rosen_meisho_en || null },
      temp: num(s.temperature), roadTemp: num(s.road_temperature), snowDepth: num(s.snow_amount), snowfall: num(s.snowfall_amount),
      wind: num(s.average_wind_speed), gust: num(s.instantaneous_wind_speed), dir: e.calculation_16_wind_directions_en && e.calculation_16_wind_directions_en !== '-' ? e.calculation_16_wind_directions_en : null,
      surface: { ja: s.road_surface_condition !== '-' ? s.road_surface_condition : null, en: e.road_surface_condition_en !== '-' ? e.road_surface_condition_en : null },
      visibility: num(s.calculation_visibility),
    });
  }
  return out;
}

async function road(ctx) {
  const { base, stamp } = await dataFolder();
  const [cl, cams, wx] = await Promise.allSettled([closures(base, ctx), cameras(base), weather(base)]);
  const errors = [cl.reason?.message, cl.value?.meshErrors?.join('; ') || null, cams.reason?.message, wx.reason?.message].filter(Boolean);
  const body = {
    asOf: stampMs(stamp), closures: cl.value?.closures ?? null, cameras: cams.value ?? null, weather: wx.value ?? null, errors,
  };
  return { status: body.closures || body.cameras || body.weather ? 200 : 502, body };
}

// ---------- resort lift status ----------
// Rusutsu: rusutsu.com's lift page loads assets/partial/ajax/trail-and-lift/get-front.php (no CORS), a list of lifts
// with a key, the Japanese name, a status in Japanese and the hours ("sh":"9","sm":"0" … ; 0:00-0:00 means it isn't
// running this season or today). Statuses as rusutsu.com's own output-lift.js reads them: 運転中 running, 減速運転
// slowed, 運行待ち waiting to start, 待機調査中 on hold (being checked), anything else (運休/本日営業終了…) closed.
// They're mapped to yukiyama's status names, so the page treats every resort's lifts the same way.
const RUSUTSU_STATUS = { '運転中': 'OPERATING', '減速運転': 'OPERATION_SLOWED', '運行待ち': 'STANDBY', '待機調査中': 'OPERATION_TEMPORARILY_SUSPENDED' };
async function rusutsu() {
  const url = 'https://rusutsu.com/assets/partial/ajax/trail-and-lift/get-front.php';
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) { res.body?.cancel(); throw new Error(`Rusutsu: HTTP ${res.status} from ${url}`); }
  let d;
  try { d = JSON.parse(await res.text()); } catch { throw new Error(`Rusutsu: ${url} is not JSON (page layout changed?)`); }
  if (!Array.isArray(d.lift)) throw new Error(`Rusutsu: no "lift" list in ${url}`);
  const hm = (h, m) => `${+h}:${String(+m).padStart(2, '0')}`;
  // Trails by mountain (west, east, isola; the parks and other groups are left out): オープン open, 一部規制あり
  // open with part of it restricted, クローズ closed.
  const trails = {};
  for (const g of ['west', 'east', 'isola']) {
    const list = d.trail?.[g] || [];
    trails[g] = { open: list.filter(x => x.stat !== 'クローズ').length, total: list.length };
  }
  return {
    at: +d.other?.update ? +d.other.update * 1000 : null,
    trails,
    lifts: d.lift.map(l => {
      // Missing or non-numeric hours count as none, like 0:00-0:00 (NaN === NaN is false, and hm() would write "NaN:NaN").
      const none = ![l.sh, l.sm, l.eh, l.em].every(v => v != null && v !== '' && Number.isFinite(+v)) || (+l.sh === +l.eh && +l.sm === +l.em);
      return { key: l.k, name: l.nm, raw: l.stat, status: RUSUTSU_STATUS[l.stat] || 'SUSPENDED',
        start_time: none ? null : hm(l.sh, l.sm), end_time: none ? null : hm(l.eh, l.em), remark: l.remark || null };
    }),
  };
}
// Rusutsu's snow report (the English page, rusutsu.com/en/snow-and-weather-report/), one block per mountain:
// "West Mt. -11℃ Snow Accumulation 50cm 24-hour Snowfall 11cm Snow Quality Powder Snow Ski Resort Conditions Some Runs
// Open Total Snowfall 141cm", then East Mt. and Mt. Isola, under "Update Date : 30/12/2026(Wed.) 7:35" (Japan time).
const RUSUTSU_SPOTS = { 'West Mt.': 'west', 'East Mt.': 'east', 'Mt. Isola': 'isola' };
async function rusutsuReport() {
  const url = 'https://rusutsu.com/en/snow-and-weather-report/';
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) { res.body?.cancel(); throw new Error(`Rusutsu report: HTTP ${res.status} from ${url}`); }
  // Tags become spaces (each value is in its own <dd>, so stripping them alone would run "Accumulation50cm" together).
  const text = clean((await res.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' '));
  const spots = [];
  for (const m of text.matchAll(/(West Mt\.|East Mt\.|Mt\. Isola) (-?\d+(?:\.\d+)?)℃ Snow Accumulation (\d+)cm 24-hour Snowfall \+?(\d+)cm Snow Quality (.+?) Ski Resort Conditions (.+?) Total Snowfall (\d+)cm/g))
    spots.push({ k: RUSUTSU_SPOTS[m[1]], temp: +m[2], depth: +m[3], new24: +m[4], quality: m[5], conditions: m[6], season: +m[7] });
  if (!spots.length) throw new Error(`Rusutsu report: no "West Mt. … Snow Accumulation …" blocks in ${url} (page layout changed?)`);
  const u = text.match(/Update Date : (\d\d)\/(\d\d)\/(\d{4})\([^)]*\) (\d{1,2}):(\d\d)/);
  return { at: u ? Date.UTC(+u[3], +u[2] - 1, +u[1], +u[4] - 9, +u[5]) : null, spots };
}
async function resorts() {
  const [r, rep] = await Promise.allSettled([rusutsu(), rusutsuReport()]);
  const body = { rusutsu: r.value ? { ...r.value, report: rep.value ?? null } : null, errors: [r.reason?.message, rep.reason?.message].filter(Boolean) };
  return { status: body.rusutsu ? 200 : 502, body };
}

// ---------- forecast ----------
// The page's Open-Meteo request, passed through only if it's the page's kind of request, so the Worker can't be used
// as an open proxy that spends its quota: up to 12 points inside the Hokkaido box, only the variables and models the
// page asks for, Japan time, at most 10 days ahead and 1 back. The cache key is the checked query, so every visitor
// with the same page (the same points) shares one answer per data center for 30 minutes.
const OM_HOURLY = new Set(['snowfall', 'temperature_2m', 'weather_code', 'precipitation', 'rain', 'wind_gusts_10m']);
const OM_MODELS = new Set(['jma_seamless', 'best_match']);
function forecastUrl(q) {
  // An empty segment ("elevation=", a trailing comma) is NaN, not 0; past_days 0–1 and forecast_days 1–10, whole days.
  const nums = k => (q.get(k) || '').split(',').map(v => v.trim() === '' ? NaN : Number(v));
  const lat = nums('latitude'), lon = nums('longitude'), elev = nums('elevation');
  const hourly = (q.get('hourly') || '').split(','), models = (q.get('models') || '').split(',');
  const past = q.get('past_days') ? Number(q.get('past_days')) : 0, days = q.get('forecast_days') ? Number(q.get('forecast_days')) : 7;
  const ok = lat.length >= 1 && lat.length <= 12 && lon.length === lat.length && elev.length === lat.length
    && lat.every((v, i) => inBox(v, lon[i])) && elev.every(v => Number.isFinite(v) && v >= 0 && v < 2500)
    && hourly.every(v => OM_HOURLY.has(v)) && models.every(v => OM_MODELS.has(v)) && q.get('timezone') === 'Asia/Tokyo'
    && Number.isInteger(past) && past >= 0 && past <= 1 && Number.isInteger(days) && days >= 1 && days <= 10;
  if (!ok) return null;
  const p = new URLSearchParams({ latitude: lat.join(','), longitude: lon.join(','), elevation: elev.join(','), hourly: hourly.join(','),
    models: models.join(','), timezone: 'Asia/Tokyo', past_days: String(past), forecast_days: String(days) });
  return `https://api.open-meteo.com/v1/forecast?${p}`;
}
async function forecast(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { return { status: 502, body: { error: `Open-Meteo: HTTP ${res.status}, not JSON` } }; }
  // Open-Meteo's own error ({ error: true, reason }) is passed on with its status, so the page can say why (a 429 makes
  // the page fall back to calling Open-Meteo itself, from the visitor's own IP).
  if (!res.ok) return { status: res.status, body: { error: `Open-Meteo: HTTP ${res.status}${body.reason ? ` (${body.reason})` : ''}`, reason: body.reason } };
  return { status: 200, body: Array.isArray(body) ? body : [body] };
}

// ---------- plumbing ----------
function cors(req) {
  const o = req.headers.get('origin');
  return o && ORIGINS.some(r => r.test(o)) ? { 'access-control-allow-origin': o, vary: 'origin' } : {};
}
// Browsers get no-store (the ahtang.com zone's Browser Cache TTL would otherwise stretch a short max-age to hours,
// as it did on epic-api); the Worker's own cache caps upstream use.
const json = (body, status, req, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(req), ...extra },
});

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors(req), 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
    if (req.method !== 'GET') return json({ error: 'GET only' }, 405, req);
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain' } });
    const kind = { '/v1/road': 'road', '/v1/resorts': 'resorts', '/v1/forecast': 'forecast' }[url.pathname];
    if (!kind) return json({ error: 'not found', endpoints: ['/v1/road', '/v1/resorts', '/v1/forecast'] }, 404, req);
    const omUrl = kind === 'forecast' ? forecastUrl(url.searchParams) : null;
    if (kind === 'forecast' && !omUrl) return json({ error: "forecast: not the page's request (points outside Hokkaido, or other variables)" }, 400, req);

    if (env.RATE_LIMITER) {
      const ip = req.headers.get('cf-connecting-ip') || 'unknown';
      const { success } = await env.RATE_LIMITER.limit({ key: ip });
      if (!success) return json({ error: 'Too many requests; try again in a minute.' }, 429, req);
    }

    // This data center's cache, keyed by path and SHAPE only, so every visitor here shares one answer.
    const cache = caches.default, key = new Request(`https://japow-api.cache/${kind}?shape=${SHAPE}${omUrl ? `&q=${encodeURIComponent(new URL(omUrl).search)}` : ''}`);
    const hit = await cache.match(key);
    // Stored with status 200 and the real one in x-status: the Cache API won't store a 4xx/5xx, and a failure (an
    // Open-Meteo 429, say) should be cached for 60 s too, so visitors don't all retry it at once.
    if (hit) return json(await hit.json(), +hit.headers.get('x-status') || hit.status, req, { 'x-cache': 'hit' });

    let status, body;
    try {
      ({ status, body } = kind === 'road' ? await road(ctx) : kind === 'resorts' ? await resorts() : await forecast(omUrl));
      for (const e of body.errors || (body.error ? [body.error] : [])) console.error(e);
    } catch (err) {
      console.error(err.stack || err.message);
      status = 502; body = { error: err.message };
    }
    if (!Array.isArray(body)) body.fetched = Date.now();
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(body), {
      status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${ttlOf(kind, status)}`, 'x-status': String(status) },
    })));
    return json(body, status, req, { 'x-cache': 'miss' });
  },
};
