# japow.ahtang.com

**Hokkaido Powder Conditions**: one page for choosing between Niseko United, Rusutsu and Kiroro on a ski day, and for the drive there.

- Pick a ski day (today through 9 days out). Each resort card shows fresh snow at the summit from JMA's model, summit gusts during lift hours (wind-hold risk), weather, JMA warnings in effect, measured snow at the nearest AMeDAS station, and the resort's own report: snow depth at the top and base, new snow, and every lift with its status (running, slowed, on hold, closed).
- A 10-day grid compares the resorts day by day: weather, fresh snow, summit gust and base temperatures.
- Roads from Sapporo, New Chitose Airport, Lake Toya or Niseko: closures and restrictions on the route (in English, Chinese or Japanese, from MLIT), weather at the passes, road weather stations (air and road temperature), a map, and every MLIT road camera on the route with its last three frames. The map also shows the other ski areas around Sapporo and Niseko.
- English and Simplified Chinese; Preferences for the theme and each unit (metric by default).

Static page with no build step, served by GitHub Pages, plus a small Cloudflare Worker in `worker/` (japow-api.ahtang.com) for MLIT's road data and Rusutsu's lift status. A scheduled health check (`healthcheck.mjs`) reports to Sentry. See `AGENTS.md` for the sources and how each is read.

## Run locally

```sh
node dev.mjs          # http://localhost:8787/
```

`node tools/routes.mjs` regenerates `routes.json` (route shapes from OSRM). Run it only when a route changes.
