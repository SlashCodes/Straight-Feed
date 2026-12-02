// Fetches the RSS feeds in feeds.json and writes public/news.json for the static page.
import { readFile, writeFile, mkdir } from 'node:fs/promises';

// Identify the reader honestly so outlets can see who is fetching and contact or block us.
const UA = 'Mozilla/5.0 (compatible; ReelHeadlines/1.0; +https://reelheadlines.com)';
const PER_TOPIC = 30;        // stories kept per topic
const OG_LOOKUPS = 60;       // max article pages fetched to find a missing photo
const cfg = JSON.parse(await readFile(new URL('./feeds.json', import.meta.url)));
const localCfg = JSON.parse(await readFile(new URL('./local-feeds.json', import.meta.url)));
const LOCAL_PER_STATE = 24, LOCAL_MAX_AGE_DAYS = 10;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–', hellip: '…' };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
  return NAMED[e.toLowerCase()] ?? m;
});
const uncdata = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
const tag = (b, name) => { const m = b.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i')); return m ? uncdata(m[1]).trim() : ''; };
const text = html => decode(decode(html).replace(/<(script|style|figcaption)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (el, name) => { const m = el.match(new RegExp(`\\s${name}=["']([^"']+)["']`, 'i')); return m ? decode(m[1]) : ''; };
const httpsUrl = u => { u = (u || '').trim().replace(/^http:\/\//i, 'https://'); return /^https:\/\/[^\s"'<>]+$/.test(u) ? u : ''; };
const goodImg = u => u && !/pixel|tracking|feedburner|gravatar|\.svg(\?|$)|1x1/i.test(u) ? u : '';

function clip(s, n = 190) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n); const i = cut.lastIndexOf(' ');
  return cut.slice(0, i > 80 ? i : n).replace(/[\s,;:.\-–—]+$/, '') + '…';
}

function findImage(b, html) {
  const cands = [];
  for (const el of b.match(/<media:thumbnail[^>]*>/gi) || []) cands.push(attr(el, 'url'));
  for (const el of b.match(/<media:content[^>]*>/gi) || []) if (!/medium=["'](video|audio)|type=["'](video|audio)/i.test(el)) cands.push(attr(el, 'url'));
  for (const el of b.match(/<enclosure[^>]*>/gi) || []) if (/type=["']image\//i.test(el)) cands.push(attr(el, 'url'));
  for (const el of html.match(/<img[^>]*>/gi) || []) if (!/width=["']1["']/i.test(el)) cands.push(attr(el, 'src'));
  for (const c of cands) { const u = goodImg(httpsUrl(c)); if (u) return u.replace(/(ichef\.bbci\.co\.uk\/ace\/standard\/)\d+\//, '$1800/'); }
  return '';
}

function parse(xml, feed) {
  const out = [];
  for (const b of xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) || []) {
    let link = tag(b, 'link');
    if (!link) { const links = b.match(/<link[^>]*>/gi) || []; const alt = links.find(l => /rel=["']alternate["']/i.test(l)) || links.find(l => !/rel=/i.test(l)) || links[0]; link = alt ? attr(alt, 'href') : ''; }
    link = httpsUrl(decode(link));
    const title = text(tag(b, 'title'));
    if (!link || !title) continue;
    const rawDesc = tag(b, 'description') || tag(b, 'summary');
    const rawBody = tag(b, 'content:encoded') || tag(b, 'content');
    const html = decode(rawDesc + ' ' + rawBody);
    let desc = text(rawDesc) || text(rawBody);
    desc = desc.replace(/\s*(The post .* appeared first on .*|Read more\W*|Continue reading\W*|\[…\]|\[\.\.\.\])\s*$/i, '').trim();
    if (desc.toLowerCase() === title.toLowerCase() || /\{beacon\}|^Presented by /i.test(desc)) desc = '';
    const ts = Date.parse(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')) || 0;
    out.push({ t: title, l: link, s: feed.source, d: clip(desc), i: findImage(b, html), ts });
  }
  return out;
}

async function get(url, ms = 15000, maxBytes = 3e6) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html, */*' }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const reader = res.body.getReader(); const chunks = []; let n = 0;
  while (n < maxBytes) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); n += value.length; }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString('utf8');
}

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) { const it = items[i++]; await fn(it); } }));
}

const STOP = new Set('about after again against also amid among says said with from that this what when where which while will would could should have has had been being were their there they them than then into over under more most some such only just your here news live update updates watch video first year years week day days new how why who are was his her its for the and but not you our out off can may one two'.split(' '));
const tokens = t => new Set(t.toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(w => w.length > 2 && !STOP.has(w)));

function arrange(items) {
  // Group different outlets' takes on the same story, the way a news aggregator clusters coverage.
  // Words that show up in many headlines of a topic ("kansas", "trump") say little about which story it is.
  const freq = new Map();
  for (const it of items) for (const w of tokens(it.t)) freq.set(w, (freq.get(w) || 0) + 1);
  const common = Math.max(4, items.length * 0.06);
  const clusters = [];
  for (const it of items) {
    const tk = new Set([...tokens(it.t)].filter(w => freq.get(w) <= common));
    let home = null;
    for (const c of clusters) {
      if (c.sources.has(it.s)) continue;
      let shared = 0; for (const w of tk) if (c.tk.has(w)) shared++;
      if (shared >= 3 && shared / Math.min(tk.size, c.tk.size) >= 0.5) { home = c; break; }
    }
    if (home) { home.items.push(it); home.sources.add(it.s); }
    else clusters.push({ tk, items: [it], sources: new Set([it.s]) });
  }
  const multi = clusters.filter(c => c.items.length > 1).sort((a, b) => b.items.length - a.items.length || b.items[0].ts - a.items[0].ts);
  // Singles: rotate through outlets so no one source fills the page.
  const bySource = new Map();
  for (const c of clusters) if (c.items.length === 1) { const it = c.items[0]; if (!bySource.has(it.s)) bySource.set(it.s, []); bySource.get(it.s).push(it); }
  const singles = [];
  for (let r = 0; singles.length < items.length; r++) {
    const round = [...bySource.values()].map(a => a[r]).filter(Boolean).sort((a, b) => b.ts - a.ts);
    if (!round.length) break; singles.push(...round);
  }
  const stories = multi.map(c => {
    const lead = c.items.find(x => x.i) || c.items[0];
    return { ...lead, rel: c.items.filter(x => x !== lead).slice(0, 4).map(({ t, l, s, ts }) => ({ t, l, s, ts })) };
  });
  // Lead with shared stories, but mix singles in after the first few.
  return [...stories.slice(0, 3), ...singles.slice(0, 2), ...stories.slice(3), ...singles.slice(2)];
}

const now = Date.now();
const byTopic = new Map(cfg.topics.map(t => [t.id, []]));
const failed = [];
await pool(cfg.feeds, 8, async feed => {
  try {
    const items = parse(await get(feed.url), feed);
    if (!items.length) throw new Error('no items');
    byTopic.get(feed.topic).push(...items);
  } catch (e) { failed.push(`${feed.source} (${feed.topic}): ${e.message}`); }
});

function freshest(items, maxAgeDays) {
  const seen = new Set(); const fresh = [];
  for (const it of items.sort((a, b) => b.ts - a.ts)) {
    const key = it.t.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (seen.has(it.l) || seen.has(key)) continue;
    if (it.ts && (now - it.ts > maxAgeDays * 864e5 || it.ts - now > 36e5)) continue;
    seen.add(it.l); seen.add(key); fresh.push(it);
  }
  return fresh;
}
const topics = cfg.topics.map(t => ({ id: t.id, title: t.title, stories: arrange(freshest(byTopic.get(t.id), t.maxAgeDays)).slice(0, PER_TOPIC) }));

// Local news: one file per state, loaded by the page for the reader's saved location.
// The site refreshes every few minutes, but local outlets are only re-read every LOCAL_REFRESH_MIN minutes:
// in between, the state files already published on the live site are carried forward unchanged.
const SITE = process.env.SITE_URL || 'https://reelheadlines.com', LOCAL_REFRESH_MIN = 28;
let carried = null;
if (process.env.FULL !== '1') {
  try {
    const probe = JSON.parse(await get(`${SITE}/local/KS.json`, 8000));
    if (now - probe.generated < LOCAL_REFRESH_MIN * 60e3) {
      const got = new Map();
      await pool(Object.keys(localCfg), 10, async st => { got.set(st, await get(`${SITE}/local/${st}.json`, 8000)); });
      for (const txt of got.values()) JSON.parse(txt);
      carried = got;
    }
  } catch (e) { carried = null; }
}
const localJobs = carried ? [] : Object.entries(localCfg).flatMap(([state, list]) => list.map(([source, url]) => ({ state, source, url })));
const byState = new Map(Object.keys(localCfg).map(s => [s, []]));
const fetched = new Map();   // some outlets serve two states; fetch each feed once
await pool(localJobs, 10, async job => {
  try {
    if (!fetched.has(job.url)) fetched.set(job.url, get(job.url).then(xml => parse(xml, job)));
    const items = await fetched.get(job.url);
    if (!items.length) throw new Error('no items');
    byState.get(job.state).push(...items.map(x => ({ ...x })));
  } catch (e) { failed.push(`${job.source} (local ${job.state}): ${e.message}`); }
});
const locals = [...byState].map(([state, items]) => ({ state, stories: arrange(freshest(items, LOCAL_MAX_AGE_DAYS)).slice(0, LOCAL_PER_STATE) }));

// Photos: when a feed gives none, read the article's own share image.
const need = [...topics.flatMap(t => t.stories.slice(0, 12)).filter(s => !s.i).slice(0, OG_LOOKUPS), ...locals.flatMap(l => l.stories.slice(0, 5)).filter(s => !s.i).slice(0, 120)];
await pool(need, 8, async s => {
  try {
    const head = await get(s.l, 8000, 250000);
    const m = head.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::secure_url)?["'][^>]*>/i);
    const u = m && goodImg(httpsUrl(attr(m[0], 'content')));
    if (u) s.i = u;
  } catch {}
});

const total = topics.reduce((n, t) => n + t.stories.length, 0);
const nFeeds = cfg.feeds.length + localJobs.length;
console.log(`${total} stories, ${nFeeds - failed.length}/${nFeeds} feeds ok`);
for (const t of topics) console.log(`  ${t.id}: ${t.stories.length} stories, ${t.stories.filter(s => s.i).length} with photo, ${t.stories.filter(s => s.rel?.length).length} multi-source`);
console.log(carried ? '  local: carried forward from the live site' : '  local: ' + locals.map(l => `${l.state} ${l.stories.length}`).join(', '));
if (failed.length) console.log('Failed feeds:\n  ' + failed.join('\n  '));
if (total < 20) { console.error('Too few stories; keeping the previous build.'); process.exit(1); }
await writeFile(new URL('./public/news.json', import.meta.url), JSON.stringify({ generated: now, topics }));
await mkdir(new URL('./public/local/', import.meta.url), { recursive: true });
if (carried) for (const [st, txt] of carried) await writeFile(new URL(`./public/local/${st}.json`, import.meta.url), txt);
else for (const l of locals) await writeFile(new URL(`./public/local/${l.state}.json`, import.meta.url), JSON.stringify({ generated: now, state: l.state, stories: l.stories }));

// NOAA buoy readings (public data) for the government-weather mode: waves and water temperature near the coast.
try {
  const txt = await get('https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt', 20000);
  const f = v => v === 'MM' || v === undefined || !isFinite(+v) ? null : +v;
  const buoys = [];
  for (const line of txt.split('\n')) {
    if (!line || line[0] === '#') continue;
    const c = line.trim().split(/\s+/);
    const when = Date.UTC(+c[3], +c[4] - 1, +c[5], +c[6], +c[7]);
    if (!(now - when < 6 * 36e5)) continue;
    const row = [c[0], f(c[1]), f(c[2]), f(c[11]), f(c[12]), f(c[14]), f(c[18])];   // id, lat, lon, wave m, period s, wave dir, water C
    if (row[1] != null && row[2] != null && (row[3] != null || row[6] != null)) buoys.push(row);
  }
  if (buoys.length > 50) { await writeFile(new URL('./public/buoys.json', import.meta.url), JSON.stringify(buoys)); console.log(`  buoys: ${buoys.length}`); }
} catch (e) { console.log('Buoy readings unavailable: ' + e.message); }
