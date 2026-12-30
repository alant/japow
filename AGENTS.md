# Agent Notes: japow.ahtang.com

**Hokkaido Powder Conditions** is for skiers in Hokkaido choosing between Niseko United (Grand Hirafu, Hanazono, Niseko Village, Annupuri), Rusutsu and Kiroro on a given day, and for the drive from Sapporo, New Chitose Airport (CTS), Lake Toya or Niseko. It's the Japan sibling of epic.ahtang.com (`../epic`), built the same way: a static page (`index.html`, `i18n-zh.js`, `routes.json`) with no build step, served by GitHub Pages, plus a small Cloudflare Worker, `japow-api` in `worker/`, for the sources a browser can't read. Other regions (Tohoku, Nagano/Niigata) may come later, as new entries in `RESORTS`, `STARTS` and `tools/routes.mjs`, and a wider `BOX`/`MESHES` in the Worker.

## Rules

- **Never commit or push without the user's explicit permission.** A push to `main` is a deploy (GitHub Pages, and the Worker when `worker/` changed).
- Keep the footer credits: Open-Meteo (CC BY 4.0 requires it), JMA, yukiyama, MLIT, OpenStreetMap (map tiles, and OSRM route shapes).
- The page stays static. Anything a browser can't fetch (no CORS for our origin) goes through the `japow-api` Worker. The user's `jp` server (`ssh jp`, in Japan) is the fallback for a source that blocks requests from outside Japan or from Cloudflare.

## Deploy and infrastructure

- Repo `alant/japow`. Pages serves the `main` branch root. `CNAME` holds `japow.ahtang.com`, `.nojekyll` turns off Jekyll. DNS on Cloudflare (zone ahtang.com): CNAME `japow` → `alant.github.io`, DNS only (grey cloud), like epic.
- Worker `japow-api`: custom domain `japow-api.ahtang.com` (wrangler created the record) and `japow-api.whatup.workers.dev`. `.github/workflows/deploy-worker.yml` deploys it on a push to `main` that changes `worker/`; it needs the repo secrets `CLOUDFLARE_API_TOKEN` (its own token, "japow worker deploy": Workers Scripts: Edit on the account, Workers Routes: Edit on the ahtang.com zone) and `CLOUDFLARE_ACCOUNT_ID`. From a branch: `(cd worker && npx wrangler deploy)` with wrangler's OAuth login.
- Sentry project `hao-iv/japow` (team `hao`); `report(kind, message, level)` sends each data-source failure once per page load, one issue per source (`fingerprint: ['data-source', kind]`). Kinds: `open-meteo`, `amedas`, `jma-warnings`, `yukiyama`, `routes`, `japow-api-road`. Bots send nothing.
- `.github/workflows/pr-agent.yml`: PR-Agent review (Gemini), the same setup as epic, with japow's rules; needs the repo secret `GEMINI_API_KEY`.
- Google tag: container `GTM-T8BRDPNG`. Feedback: epic's Tally form `RWL4L4`, with a hidden field `site` = `japow` (plus `day` and `route`).

## Local development

`node dev.mjs` (port 8787) serves the page with live reload. `?localapi` makes the page use a local Worker on port 8790 (`cd worker && npx wrangler dev --port 8790`). `localStorage` key `japow.prefs` holds the language override, units, start point and route. The URL carries `?day=&route=` (and `from=` is read too). Everything is shown in Japan time (`TZ = 'Asia/Tokyo'`).

## Language

Same as epic: `t('English text', vars)` looks the string up in `i18n-zh.js` (`window.ZH`) and falls back to English; static markup marked `data-t` uses its English inner HTML as the key. Every new string needs its Chinese added. Place names: `pname()` shows the English name with the Japanese after it (to match signs and Japanese-only sources), and in Chinese the Chinese name (二世谷, 留寿都, 喜乐乐, 洞爷湖) with the Japanese only where it's written differently. Camera and road-weather station names stay Japanese (MLIT has no romaji for them; the English version adds MLIT's English address). A full Japanese version is planned; keep strings in `t()` so it's another dictionary.

## Data sources

- **Forecast:** Open-Meteo `v1/forecast`, one request for every point: each resort's summit and base (`elevation` set, so the model is downscaled to that height) and the passes in `PASSES`. `models=jma_seamless,best_match`: snow, temperature, weather code and rain from JMA's models (MSM 5 km for the first days, then GSM; they catch Hokkaido's sea-effect snow far better than the global mix: 90 cm vs 34–56 cm over 10 days for Niseko on 2026-12-30), gusts from `best_match` (JMA's models have none). "Other models" on the card is `best_match` snowfall, for comparison. Fresh snow for a ski day is 4pm the day before to 4pm, split at 9am; gusts are judged over lift hours (`LIFT_HOURS`, 9–16); 50 km/h and up is amber, 70 red.
- **Measured snow:** JMA AMeDAS (`jma.go.jp/bosai/amedas/data/point/<id>/<yyyymmdd>_<hh>.json`, 3-hour blocks, CORS `*`): snow depth and `snow24h` hourly, at Kutchan 16217 (Niseko), Kimobetsu 16286 (Rusutsu) and Akaigawa 16126 (Kiroro). Valley towns, like a SNOTEL station. `latest_time.txt` gives the latest observation time.
- **Warnings:** JMA `bosai/warning/data/r8/<office>.json` (CORS `*`). **Not** `warning/data/warning/`, which stopped updating in May 2026 when JMA's new warning system started. Each office file is a list of reports by element; a municipality's kinds with status 発表 or 継続 are in effect. Codes in `WARN` (from the JMA page's own table). Municipalities: Kutchan 0140000 and Niseko 0139500, Rusutsu 0139700, Akaigawa 0140900, all under office 016000 (Sapporo). Lake Toya (0158400) is under 015000 (Muroran).
- **Resort reports and lifts:** yukiyama (`web-api.yukiyama.biz/web-api/latest-weather/backward` and `latest-facility/backward?facilityType=lift`, CORS `*`, gzip). Ski area IDs: Hirafu 390, Hanazono 379, Niseko Village 394, Annupuri 393 (from niseko.ne.jp's lift page scripts), Kiroro 392 (found by scanning IDs; 381 is Sahoro, 404 Bankei, 411 Nakayama Toge, 380 Asarigawa Onsen), Rusutsu 400 (snow numbers only, no lifts). Lift statuses: `OPERATING`, `OPERATION_SLOWED` (running slowly, usually wind), `STANDBY`, `OPERATION_TEMPORARILY_SUSPENDED` (on hold), `SUSPENDED` (closed). Lifts named …（休止） are retired and left out. Rusutsu's lift status isn't read yet: rusutsu.com's lift page has no lifts in its HTML (needs a look at how it loads them).
- **Roads** (`GET /v1/road` on the Worker): MLIT's 道路情報提供システム (`www.road-info-prvs.mlit.go.jp/roadinfo/`), Hokkaido = 整備局 code 81. Its JSON sends CORS only to `www.jartic-ri2maps.org` and lives under `backup/<yyyymmddhhmmss>/<key>/`, a folder that changes every 5 minutes and is named in a `<script src>` on every page, so the Worker reads `pc/pcTukokisei_81_1.html` first. Then:
  - Closures: `TukoKisei/<mesh>.json` for the first-level JIS mesh squares 6340, 6341, 6440, 6441, kept inside `BOX`. `kisei_naiyo_cd` 1/8 closed (`kisei_naiyo_shosai_cd` 2: closed for the winter), 4 lane, 5 alternating, 6 chains, 9 moving; same grouping as MLIT's map (`getLayerGroupNumber` in its `Tukokisei.js`). Each has a `geo_json` line (thinned) and an icon point. Details (road, from, to, length, reason, start, planned end, status, detour, remarks) come from `pc/pcTukokiseiDetail_<id>.html`, and in English and Chinese from `pcen/` and `pccn/`, read by row position, cached 30 minutes, for at most `MAX_DETAILS` (12) closures per refresh (free plan: 50 subrequests).
  - Cameras: `ImageList/81.json` and `81_en.json`. Frames are `img/doro_gazo/pc/<time>/s_<id>.jpeg` (thumbnail) and the same without `s_` (720×480); no Referer check, so the page shows them directly.
  - Road weather: `Kisho/81.json` and `81_en.json` (air and road temperature, snow depth, wind, visibility; `-` is no reading).
  - The old `info-road.hdb.hkd.mlit.go.jp` only redirects here now and rejects requests from outside Japan (checked from this Mac and from `jp`, Dec 2026); road-info-prvs doesn't.
  - The answer is cached per data center for 5 minutes (MLIT updates every 5–10 and has no quota), 60 s after a failure. There's no Refresher Durable Object as in epic: nothing here has a quota to protect.
  - Not covered yet: NEXCO expressway closures (Doo / Sasson expressways; driveplaza.com and JARTIC are linked).
- **On the route:** a camera or road weather station counts when it's within 500 m of the route line; a closure when at least two points of its line are within 150 m (a crossing road touches at one point only); a pass's weather when it's within 2 km. Distance along the route orders them.
- **Routes** (`routes.json`): `node tools/routes.mjs` (OSRM demo server, simplified to ~15 m), from `ROUTES` there. `via` points pin a route to the road people take: the Lake Toya routes go through MLIT's R230 cameras at Narika and Sannohara, or OSRM takes back roads. OSRM's times run long on these roads, so the page shows only distance and links to Google Maps for live traffic.
- **Map:** Leaflet 1.9.4 from cdnjs with SRI, OpenStreetMap tiles (dark mode inverts them). The chosen route is drawn on top of the other routes; closures are colored by kind; camera pins open the camera dialog.

## Not done yet (Dec 2026)

Rusutsu lift status; NEXCO expressway closures; drive times with traffic; share images; tests and a health check (epic has both: `test/harness.mjs`, `healthcheck.mjs`); Japanese version; other regions; other Hokkaido resorts (Teine, Kokusai, Furano, Tomamu: yukiyama may have them).
