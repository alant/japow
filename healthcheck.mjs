// Scheduled health check (run by .github/workflows/healthcheck.yml), like epic's.
// Checks that the live site is up and that every data source the page depends on (Open-Meteo, JMA AMeDAS and
// warnings, yukiyama, the japow-api Worker and the MLIT and rusutsu.com data it reads) still answers the way the page
// expects, then reports the result to a Sentry cron monitor. Sentry alerts when a check fails, and also when
// check-ins stop arriving (e.g. GitHub disabled the scheduled workflow).
//
// Usage: node healthcheck.mjs [site-url]   (JAPOW_API=http://localhost:8790 to check a local Worker)

const SITE = process.argv[2] || 'https://japow.ahtang.com/';
// Public DSN parts of the hao-iv/japow Sentry project (same DSN the page uses).
const CRONS = 'https://o4512544618708992.ingest.us.sentry.io/api/4512687683600384/cron/japow-healthcheck/e835d047be639a406e9cec71ece542b1/';
const SCHEDULE = '41 */3 * * *';  // keep in sync with the workflow's cron
const UA = { 'user-agent': 'japow.ahtang.com healthcheck (github.com/alant/japow)' };
// The Worker's workers.dev address, not japow-api.ahtang.com: Bot Fight Mode on the ahtang.com zone challenges
// GitHub's Azure runners (as it does for epic-api). Same Worker, same cache.
const API = process.env.JAPOW_API || 'https://japow-api.whatup.workers.dev';  // JAPOW_API: a local `wrangler dev`

async function get(url, what, timeout = 30000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeout) }).catch(err => {
    // Node's bare "fetch failed" hides the real cause (DNS, TLS, timeout).
    throw new Error(`${what}: ${err.cause?.message || err.message} for ${url}`);
  });
  if (!r.ok) {
    const h = r.headers, body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    const edge = [h.get('cf-mitigated') && `cf-mitigated: ${h.get('cf-mitigated')}`, h.get('cf-ray') && `cf-ray: ${h.get('cf-ray')}`].filter(Boolean).join(', ');
    throw new Error(`${what}: HTTP ${r.status} from ${url}${edge ? ` (${edge})` : ''}${body ? ` — ${body}` : ''}`);
  }
  return r;
}
const json = async (url, what, timeout) => (await get(url, what, timeout)).json();
// "YYYYMMDD_HH" of the 3-hour AMeDAS block that holds a time, in Japan time.
const block = ms => { const d = new Date(ms + 9 * 3600e3); return `${d.toISOString().slice(0, 10).replace(/-/g, '')}_${String(Math.floor(d.getUTCHours() / 3) * 3).padStart(2, '0')}`; };

async function checks() {
  const html = await (await get(SITE, 'site')).text();
  if (!html.includes('Hokkaido Powder Conditions')) throw new Error(`site: ${SITE} doesn't look like the Hokkaido page`);
  const zh = await (await get(new URL('zh/', SITE), 'site /zh/')).text();
  if (!zh.includes('<html lang="zh-CN">')) throw new Error(`site: ${new URL('zh/', SITE)} isn't the Chinese page (zh/index.html, tools/zh-page.mjs)`);
  const { routes } = await json(new URL('routes.json', SITE), 'routes.json');
  if (!routes?.length || !routes.every(r => r.line?.length > 10)) throw new Error('routes.json: empty or broken');

  // Same models as the page (two points instead of ten): snow from JMA, gusts from best_match.
  const wx = await json('https://api.open-meteo.com/v1/forecast?latitude=42.8735,42.862&longitude=140.664,140.6984&elevation=1200,320' +
    '&hourly=snowfall,temperature_2m,weather_code,precipitation,rain,wind_gusts_10m&models=jma_seamless,best_match&timezone=Asia/Tokyo&past_days=1&forecast_days=10', 'open-meteo');
  if (!Array.isArray(wx) || !wx[0].hourly?.snowfall_jma_seamless?.some(v => v != null) || !wx[0].hourly?.wind_gusts_10m_best_match?.some(v => v != null))
    throw new Error('open-meteo: no JMA snowfall or best_match gusts');

  // The base map: OpenFreeMap's style (the page falls back to OSM raster tiles without it, but labels go Japanese-only).
  const style = await json('https://tiles.openfreemap.org/styles/liberty', 'openfreemap style');
  if (!style.layers?.some(l => JSON.stringify(l.layout?.['text-field'] || '').includes('name:latin'))) throw new Error('openfreemap: liberty style has no name:latin labels');

  // AMeDAS: Kutchan (Niseko) must have a snow-depth reading from the last 6 hours.
  // The raw text goes in the message when it isn't a time (new Date(NaN).toISOString() would throw instead).
  const latestRaw = (await (await get('https://www.jma.go.jp/bosai/amedas/data/latest_time.txt', 'amedas latest')).text()).trim();
  const latest = Date.parse(latestRaw);
  if (!Number.isFinite(latest) || Date.now() - latest > 3 * 3600e3) throw new Error(`amedas: latest_time.txt is stale or not a time (${Number.isFinite(latest) ? new Date(latest).toISOString() : latestRaw.slice(0, 80)})`);
  let depth = null;
  for (const ms of [latest, latest - 3 * 3600e3]) {
    const j = await json(`https://www.jma.go.jp/bosai/amedas/data/point/16217/${block(ms)}.json`, 'amedas kutchan').catch(() => null);
    const k = j && Object.keys(j).sort().reverse().find(k => j[k].snow?.[0] != null);
    if (k) { depth = j[k].snow[0]; break; }
  }
  if (depth == null) throw new Error('amedas: no snow depth at Kutchan (16217) in the last 6 hours');

  // JMA warnings: the r8 feed for the Sapporo office, with Kutchan in it.
  const warn = await json('https://www.jma.go.jp/bosai/warning/data/r8/016000.json', 'jma warnings');
  if (!Array.isArray(warn) || !warn.some(r => r.warning?.class20Items?.some(i => i.areaCode === '0140000'))) throw new Error('jma warnings: r8/016000.json has no Kutchan (0140000) items');

  // yukiyama: Grand Hirafu's lifts and report.
  const lifts = await json('https://web-api.yukiyama.biz/web-api/latest-facility/backward?facilityType=lift&lang=en&skiareaId=390', 'yukiyama lifts');
  if (!(lifts.results?.length >= 5) || !lifts.results.every(l => l.status)) throw new Error(`yukiyama: Hirafu (390) lifts missing (${lifts.results?.length ?? 0})`);
  const rep = await json('https://web-api.yukiyama.biz/web-api/latest-weather/backward?lang=en&skiareaId=390', 'yukiyama report');
  if (!rep.results?.some(w => w.snow_accumulation != null)) throw new Error('yukiyama: Hirafu (390) report has no snow depth');

  // The Worker: MLIT closures, cameras and road weather; Rusutsu's lifts.
  const road = await json(`${API}/v1/road`, 'japow-api /v1/road', 60000);
  if (!Array.isArray(road.closures) || !(road.cameras?.length >= 10) || !(road.weather?.length >= 10))
    throw new Error(`japow-api /v1/road: missing data (${(road.errors || []).join('; ') || `closures ${road.closures?.length}, cameras ${road.cameras?.length}, weather ${road.weather?.length}`})`);
  // A missing or non-numeric asOf fails too (Date.now() - undefined is NaN, which no comparison catches).
  if (!Number.isFinite(road.asOf) || Date.now() - road.asOf > 2 * 3600e3) throw new Error(`japow-api /v1/road: MLIT data is from ${Number.isFinite(road.asOf) ? new Date(road.asOf).toISOString() : `an unknown time (asOf: ${road.asOf})`}`);
  const rs = await json(`${API}/v1/resorts`, 'japow-api /v1/resorts');
  if (!(rs.rusutsu?.lifts?.length >= 10)) throw new Error(`japow-api /v1/resorts: no Rusutsu lifts (${(rs.errors || []).join('; ') || 'no errors listed'})`);
  const cam = road.cameras.find(c => c.frames?.length);
  const img = await get(cam.frames[0].full, 'MLIT camera image');
  if (!(img.headers.get('content-type') || '').startsWith('image/')) throw new Error('MLIT camera image: not an image');
  return `ok, ${routes.length} routes, ${road.cameras.length} cameras, ${road.closures.length} closures, Kutchan ${depth} cm, ${rs.rusutsu.lifts.length} Rusutsu lifts`;
}

async function checkIn(status) {
  if (process.env.SENTRY_CHECKIN !== '1') return;
  const res = await fetch(CRONS, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      status,
      monitor_config: {
        schedule: { type: 'crontab', value: SCHEDULE },
        timezone: 'UTC',
        // GitHub runs scheduled workflows late, and now and then skips one, so a single late, skipped or failed run
        // shouldn't alert. 4 in a row (~12h) is a real outage.
        checkin_margin: 90,
        max_runtime: 10,
        failure_issue_threshold: 4,
        recovery_threshold: 1,
      },
    }),
    signal: AbortSignal.timeout(30000),
  });
  // A rejected check-in records nothing (and a rejected first one never creates the monitor), so fail the job.
  if (!res.ok) throw new Error(`Sentry check-in (${status}): HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

try {
  console.log(await checks());
  await checkIn('ok');
} catch (err) {
  console.error(err.message);
  await checkIn('error');
  process.exit(1);
}
