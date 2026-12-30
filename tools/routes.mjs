// Regenerates routes.json: the shape of each drive, from the public OSRM demo server, simplified to about 15 m.
// Run it only when a route changes:  node tools/routes.mjs
//
// A route goes from a start point (where people stay or arrive) to a resort, through `via` points that pin it to
// the road people actually take (OSRM would otherwise pick its own fastest way). `roads` are the main roads on it,
// as MLIT names them by number (国道230号 → 230), read from OSRM's step refs.

import { writeFile } from 'node:fs/promises';

const P = {
  sapporo: [43.0687, 141.3508], cts: [42.7868, 141.6830], toya: [42.5658, 140.8219],
  hirafu: [42.8620, 140.6984], rusutsu: [42.7309, 140.9197], kiroro: [43.0636, 140.9989],
  nakayama: [42.8571, 141.0979], kimobetsu: [42.7940, 140.9350], yoichi: [43.1920, 140.7850],
  inaho: [43.0618, 140.6869], kenashi: [43.0930, 140.9952], bifue: [42.7047, 141.1727], akaigawa: [43.0790, 140.8120],
  // R230 north of Lake Toya, at MLIT's Narika and Sannohara cameras: without them OSRM takes back roads.
  narika: [42.6327, 140.8011], sannohara: [42.6947, 140.8399],
};
// id: start-resort[-way]. `name` is what the route tab shows after the start and resort ("via Nakayama Pass").
const ROUTES = [
  { id: 'sapporo-niseko-nakayama', from: 'sapporo', to: 'niseko', via: ['nakayama', 'kimobetsu'], way: 'Nakayama Pass (R230)' },
  { id: 'sapporo-niseko-yoichi', from: 'sapporo', to: 'niseko', via: ['yoichi', 'inaho'], way: 'Otaru, Yoichi (R5)' },
  { id: 'sapporo-rusutsu', from: 'sapporo', to: 'rusutsu', via: ['nakayama'], way: 'Nakayama Pass (R230)' },
  { id: 'sapporo-kiroro', from: 'sapporo', to: 'kiroro', via: ['kenashi'], way: 'Otaru, Kenashi Pass (R393)' },
  { id: 'cts-niseko', from: 'cts', to: 'niseko', via: ['bifue', 'kimobetsu'], way: 'Lake Shikotsu, Bifue Pass (R276)' },
  { id: 'cts-rusutsu', from: 'cts', to: 'rusutsu', via: ['bifue'], way: 'Lake Shikotsu, Bifue Pass (R276)' },
  { id: 'cts-toya', from: 'cts', to: 'toya', via: [], way: 'Lake Shikotsu, Otaki (R276, R453)' },
  { id: 'cts-sapporo', from: 'cts', to: 'sapporo', via: [], way: 'R36' },
  { id: 'toya-rusutsu', from: 'toya', to: 'rusutsu', via: ['narika', 'sannohara'], way: 'R230' },
  { id: 'toya-niseko', from: 'toya', to: 'niseko', via: ['narika', 'sannohara', 'rusutsu', 'kimobetsu'], way: 'Rusutsu, Kimobetsu (R230, R276)' },
  { id: 'toya-kiroro', from: 'toya', to: 'kiroro', via: ['narika', 'sannohara', 'rusutsu', 'kimobetsu', 'akaigawa'], way: 'Rusutsu, Kutchan, Akaigawa (R393)' },
  { id: 'niseko-rusutsu', from: 'niseko', to: 'rusutsu', via: ['kimobetsu'], way: 'Kimobetsu (R276, R230)' },
  { id: 'niseko-kiroro', from: 'niseko', to: 'kiroro', via: ['akaigawa'], way: 'Akaigawa (R393)' },
];
const END = { niseko: 'hirafu', rusutsu: 'rusutsu', kiroro: 'kiroro', toya: 'toya', sapporo: 'sapporo', cts: 'cts' };

// Douglas-Peucker on lat/lon, tolerance in degrees (~15 m).
function simplify(pts, tol = 0.00014) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let max = 0, idx = -1;
    const [y1, x1] = pts[a], [y2, x2] = pts[b], dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1e-12;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * (pts[i][1] - x1) - dx * (pts[i][0] - y1)) / len;
      if (d > max) { max = d; idx = i; }
    }
    if (max > tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

const out = [];
for (const r of ROUTES) {
  const pts = [END[r.from], ...r.via, END[r.to]].map(k => P[k]);
  const url = `https://router.project-osrm.org/route/v1/driving/${pts.map(([la, lo]) => `${lo},${la}`).join(';')}?overview=full&geometries=geojson&steps=true`;
  const res = await fetch(url, { headers: { 'user-agent': 'japow.ahtang.com routes tool' } });
  if (!res.ok) throw new Error(`OSRM ${res.status} for ${r.id}`);
  const j = await res.json();
  const route = j.routes[0];
  const line = simplify(route.geometry.coordinates.map(([lo, la]) => [+la.toFixed(5), +lo.toFixed(5)]));
  // Main roads: national routes (国道) by number, in driving order, from step refs like "国道230号" or "R 230".
  const roads = [];
  for (const leg of route.legs) for (const s of leg.steps) {
    if (s.distance < 2000) continue;
    for (const ref of (s.ref || '').split(/[;,]/)) {
      const n = ref.match(/(\d{1,3})/)?.[1];
      if (n && /国道|^R|^\d+$/.test(ref.trim()) && !roads.includes(+n)) roads.push(+n);
    }
  }
  out.push({ ...r, km: Math.round(route.distance / 100) / 10, minutes: Math.round(route.duration / 60), roads, line });
  console.log(r.id.padEnd(26), `${(route.distance / 1000).toFixed(0)} km`, `${Math.round(route.duration / 60)} min`, `${line.length} pts`, roads.join(','));
  await new Promise(ok => setTimeout(ok, 1100));  // the demo server asks for at most 1 request a second
}
await writeFile(new URL('../routes.json', import.meta.url), JSON.stringify({ generated: new Date().toISOString().slice(0, 10), routes: out }) + '\n');
