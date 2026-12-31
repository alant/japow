// Writes zh/index.html, the Chinese page at /zh/, from index.html and i18n-zh.js. Not used by the site itself.
//
// The two pages run the same script; the path is what tells it to show Chinese (URL_LANG in index.html). This copy
// exists so search engines get a Chinese page of its own: lang, <title>, descriptions, canonical and og:url are
// Chinese / point at /zh/ in the HTML itself, and the static data-t text is translated already (each keeps its
// English in data-en, which applyStatic() reads, so switching to EN still works).
//
// Usage: node tools/zh-page.mjs           write zh/index.html
//        node tools/zh-page.mjs --check   exit 1 if zh/index.html isn't what index.html and i18n-zh.js make
// dev.mjs rewrites it whenever index.html or i18n-zh.js changes; CI runs --check (.github/workflows/zh-page.yml).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const SITE = 'https://japow.ahtang.com/';
export const OUT = join(ROOT, 'zh', 'index.html');

const decode = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
const escText = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = s => escText(s).replace(/"/g, '&quot;');

export function zhPage(html, ZH) {
  const zh = key => {
    if (ZH[key] == null) throw new Error(`i18n-zh.js has no Chinese for ${JSON.stringify(key)} (zh/index.html's <head> needs it)`);
    return ZH[key];
  };
  const once = (find, fn) => {
    let n = 0;
    html = html.replace(find, (...m) => { n++; return fn(...m); });
    if (n !== 1) throw new Error(`index.html: expected one ${find}, found ${n}`);
  };
  const meta = attr => once(new RegExp(`(<meta ${attr} content=")([^"]*)(">)`, 'g'), (_, a, v, b) => a + escAttr(zh(decode(v))) + b);

  // <head>
  once(/<html lang="en">/g, () => '<html lang="zh-CN">');
  once(/<meta charset="utf-8">\n/g, m => `${m}<!-- Made from /index.html by tools/zh-page.mjs; don't edit: change index.html or i18n-zh.js. -->\n`);
  once(/<title>([^<]*)<\/title>/g, (_, v) => `<title>${escText(zh(decode(v)))}</title>`);
  meta('name="description"');
  meta('property="og:title"');
  meta('property="og:description"');
  meta('property="og:image:alt"');
  once(`<link rel="canonical" href="${SITE}">`, () => `<link rel="canonical" href="${SITE}zh/">`);
  once(`<meta property="og:url" content="${SITE}">`, () => `<meta property="og:url" content="${SITE}zh/">`);
  once('<meta property="og:locale" content="en_US">\n<meta property="og:locale:alternate" content="zh_CN">',
    () => '<meta property="og:locale" content="zh_CN">\n<meta property="og:locale:alternate" content="en_US">');
  // JSON-LD: the WebApplication is this page (its url, description and language); the WebSite is the same for both.
  // Edited as text so it keeps index.html's layout; parsed afterwards to make sure it's still JSON.
  once(/(<script type="application\/ld\+json">\n)([\s\S]*?)(\n<\/script>)/g, (_, a, json, b) => {
    const { description } = JSON.parse(json)['@graph'].find(n => n['@type'] === 'WebApplication');
    const edit = (from, to) => {
      if (json.split(from).length !== 2) throw new Error(`index.html JSON-LD: expected one ${from}`);
      json = json.replace(from, to);
    };
    edit(`"url": "${SITE}",\n      "isPartOf"`, `"url": "${SITE}zh/",\n      "isPartOf"`);
    edit(`"description": ${JSON.stringify(description)},\n      "inLanguage": "en",`,
      `"description": ${JSON.stringify(zh(description))},\n      "inLanguage": "zh-CN",`);
    JSON.parse(json);
    return a + json + b;
  });

  // Static text marked data-t, outside scripts. A string i18n-zh.js doesn't have stays as it is (applyStatic()
  // translates it in the browser, or shows the English as on /).
  const scripts = [...html.matchAll(/<script\b[\s\S]*?<\/script>/g)].map(m => [m.index, m.index + m[0].length]);
  const inScript = i => scripts.some(([a, b]) => i >= a && i < b);
  html = html.replace(/<(\w+)\b([^>]*\sdata-t\b[^>]*)>([\s\S]*?)<\/\1>/g, (m, tag, attrs, inner, i) => {
    if (inScript(i)) return m;
    if (new RegExp(`<${tag}\\b`).test(inner)) throw new Error(`index.html: a data-t <${tag}> holds another <${tag}>; tools/zh-page.mjs can't read that`);
    const key = inner.trim().replace(/\s+/g, ' ');
    return ZH[key] == null ? m : `<${tag}${attrs} data-en="${escAttr(key)}">${ZH[key]}</${tag}>`;
  });
  return html;
}

export function build() {
  const sandbox = { window: {} };
  runInNewContext(readFileSync(join(ROOT, 'i18n-zh.js'), 'utf8'), sandbox);
  return zhPage(readFileSync(join(ROOT, 'index.html'), 'utf8'), sandbox.window.ZH);
}

export function write() {
  mkdirSync(join(ROOT, 'zh'), { recursive: true });
  const html = build();
  let old = null;
  try { old = readFileSync(OUT, 'utf8'); } catch {}
  if (html !== old) writeFileSync(OUT, html);
  return html !== old;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--check')) {
    let old = null;
    try { old = readFileSync(OUT, 'utf8'); } catch {}
    if (build() !== old) {
      console.error('zh/index.html is out of date with index.html / i18n-zh.js: run `node tools/zh-page.mjs` and commit it.');
      process.exit(1);
    }
    console.log('zh/index.html is up to date');
  } else console.log(write() ? 'wrote zh/index.html' : 'zh/index.html unchanged');
}
