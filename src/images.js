// Makes sure every post has a picture. In order:
//   1. the feed's own image (picked in feed.js)
//   2. the article's Open Graph / Twitter card image
//   3. a Wikipedia search on the post's title, kept only if the article it
//      finds shares a real word with the title
//   4. the topic's own picture pool (imageQueries in interests.json): lead
//      images of hand-picked Wikipedia articles, rotated so neighbours differ
// Posts that already have a picture from 1 or 2 also get one from 4 as
// imageFallback, which the app swaps in if the original won't load (many sites
// block hotlinking). Wikipedia lookups are remembered in a cache file so the
// half-hourly rebuilds don't repeat them. Everything is best effort: a lookup
// that fails or times out just leaves the next option to fill in.

import fs from 'node:fs/promises';
import path from 'node:path';

const PAGE_TIMEOUT_MS = 8000;
const WIKI_TIMEOUT_MS = 6000;
const MAX_BYTES = 200 * 1024;
const CONCURRENCY = 6;
const THUMB_PX = 1080;
const CACHE_DAYS = 14;
// arXiv abstract pages carry only a generic logo as og:image.
const SKIP_HOSTS = /(^|\.)arxiv\.org$/i;
// Wikimedia asks API clients to say how to reach them: set WIKI_CONTACT (an email or URL) to add it.
const UA = `Finstagram/0.1 (personal feed reader${process.env.WIKI_CONTACT ? `; ${process.env.WIKI_CONTACT}` : ''})`;
export const WIKI_API = 'https://en.wikipedia.org/w/api.php';

const META_RE = /<meta\s+[^>]*?(?:property|name)\s*=\s*["']?(og:image(?::secure_url)?|twitter:image(?::src)?)["']?[^>]*>/gi;
const CONTENT_RE = /content\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const GENERIC_OG = /(\/|_|-)(logo|default|placeholder|share-default|fallback)[^/]*\.(png|jpe?g|svg|webp)(\?|$)/i;

async function readHead(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; Finstagram/0.1; +personal feed reader)', accept: 'text/html,*/*;q=0.5' },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok || !/html/i.test(res.headers.get('content-type') || '')) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let html = '';
  let total = 0;
  while (total < MAX_BYTES) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    html += decoder.decode(value, { stream: true });
    if (/<\/head>|<body[\s>]/i.test(html)) break; // the meta tags are all in <head>
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  return { html, finalUrl: res.url || url };
}

export function extractOgImage(html, baseUrl) {
  // Prefer og:image over twitter:image; first match of each wins.
  const found = {};
  for (const m of html.matchAll(META_RE)) {
    const key = m[1].toLowerCase().startsWith('og:') ? 'og' : 'tw';
    if (found[key]) continue;
    const c = m[0].match(CONTENT_RE);
    if (c) found[key] = c[1] || c[2] || c[3];
  }
  const raw = found.og || found.tw;
  if (!raw) return null;
  try {
    const u = new URL(raw.trim().replace(/&amp;/g, '&'), baseUrl);
    return /^https?:$/.test(u.protocol) ? u.toString() : null;
  } catch { return null; }
}

/* ---------- Wikipedia ---------- */

const STOP = new Set(('a an and are as at be but by can do does for from has have how i if in into is it its just like more most my new no not now of on or our out over so than that the their them then there these they this to up us was we what when where which who why will with you your about after again all also any back been before being both could did down even every first get got here him his her just made make many may me might much must never off once only other own same say says she should since some still such take through too under until very way well were while would yet ' +
  'week weekly today daily update updates news review reviews guide part video episode podcast issue edition announcing introducing using use via vs how-to best top').split(' '));

const fold = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');

export function salientWords(title = '') {
  return [...new Set(
    fold(title)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w && !STOP.has(w) && (w.length >= 3 || /\p{Script=Han}/u.test(w)) && !/^\d+$/.test(w)),
  )];
}

// For comparing a hit with a title: every word counts, short ones too (Pi, AI, the S in S.H.I.E.L.D.); plurals fold.
function matchTokens(text) {
  return new Set(fold(text).split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !STOP.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)));
}

// The few words most likely to name the subject: names (capitalised mid-title) first, then the longest.
export function searchTerms(title = '') {
  const caps = new Set(title.split(/\s+/).slice(1).filter((w) => /^\p{Lu}/u.test(w)).flatMap(salientWords));
  const words = salientWords(title);
  const ranked = [...words].sort((a, b) => (caps.has(b) - caps.has(a)) || (b.length - a.length));
  const keep = new Set(ranked.slice(0, 4));
  return words.filter((w) => keep.has(w));
}

// A hit is only trusted when every word of its title is in the post's title,
// and it isn't one sense of an ambiguous name ("Lean (proof assistant)"):
// a missed picture costs little (the topic pool steps in), a wrong one is visible.
export function relevantHit(postTitle, pageTitle) {
  if (!pageTitle || /\(.*\)/.test(pageTitle)) return 0;
  const want = matchTokens(postTitle);
  const have = [...matchTokens(pageTitle)];
  if (!have.length || !have.every((w) => want.has(w))) return 0;
  return have.length;
}

// Lead images that are diagrams, maps, flags and logos (Wikipedia renders SVGs to PNG thumbnails) make poor post pictures.
const usableThumb = (t) => t?.source && /^https:\/\//.test(t.source) && !/\.svg\//i.test(t.source) && (t.width || THUMB_PX) >= 320;

function asPages(json) {
  const pages = json?.query?.pages;
  if (Array.isArray(pages)) return pages;
  return pages && typeof pages === 'object' ? Object.values(pages) : [];
}

async function wikiQuery(api, params) {
  const u = new URL(api);
  for (const [k, v] of Object.entries({
    action: 'query', format: 'json', formatversion: '2', prop: 'pageimages', piprop: 'thumbnail|name',
    pithumbsize: String(THUMB_PX), pilicense: 'free', redirects: '1', ...params,
  })) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(WIKI_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Wikipedia: HTTP ${res.status}`);
  return asPages(await res.json());
}

function fromPage(page, api) {
  if (!usableThumb(page?.thumbnail)) return null;
  const site = new URL(api).origin;
  return {
    image: page.thumbnail.source,
    credit: {
      label: page.title,
      url: page.pageimage ? `${site}/wiki/File:${encodeURIComponent(page.pageimage)}` : `${site}/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`,
    },
  };
}

// The best search hit that is actually about something in the title.
export async function searchImage(title, { api = WIKI_API } = {}) {
  const terms = searchTerms(title);
  if (!terms.length) return null;
  const pages = await wikiQuery(api, { generator: 'search', gsrsearch: terms.join(' '), gsrlimit: '8', gsrnamespace: '0' });
  const ranked = pages
    .map((page) => ({ page, score: relevantHit(title, page.title), hit: fromPage(page, api) }))
    .filter((r) => r.score && r.hit)
    .sort((x, y) => (y.score - x.score) || ((x.page.index ?? 99) - (y.page.index ?? 99)));
  return ranked[0]?.hit || null;
}

// Lead images for a list of article titles (one request per 20 titles).
export async function poolImages(titles, { api = WIKI_API } = {}) {
  const out = [];
  for (let i = 0; i < titles.length; i += 20) {
    const pages = await wikiQuery(api, { titles: titles.slice(i, i + 20).join('|') });
    for (const p of pages) { const hit = fromPage(p, api); if (hit) out.push(hit); }
  }
  return out;
}

/* ---------- cache ---------- */

async function loadCache(file) {
  if (!file) return { posts: {}, pools: {} };
  try {
    const c = JSON.parse(await fs.readFile(file, 'utf8'));
    return { posts: c.posts || {}, pools: c.pools || {} };
  } catch { return { posts: {}, pools: {} }; }
}

async function saveCache(file, cache, now) {
  if (!file) return;
  const fresh = (e) => e && now - Date.parse(e.at) < CACHE_DAYS * 864e5;
  const prune = (o) => Object.fromEntries(Object.entries(o).filter(([, e]) => fresh(e)));
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.tmp`, JSON.stringify({ posts: prune(cache.posts), pools: prune(cache.pools) }));
    await fs.rename(`${file}.tmp`, file);
  } catch { /* a cache is a nicety */ }
}

/* ---------- main ---------- */

function hashNum(s) {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

async function pool(map, n, worker) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, map.length) }, async () => {
    while (i < map.length) {
      const item = map[i++];
      try { await worker(item); } catch { /* best effort */ }
    }
  }));
}

// topics: [{ id, imageQueries }]. wiki: false turns off the Wikipedia steps (3 and 4).
export async function enrichImages(posts, { log = () => {}, topics = [], cacheFile = null, wiki = true, wikiApi = process.env.WIKI_API || WIKI_API, now = Date.now() } = {}) {
  const real = posts.filter((p) => !p.kind && /^https?:\/\//.test(p.url));

  // 2. Open Graph.
  const og = real.filter((p) => (!p.image || p.imageWeak) && !SKIP_HOSTS.test(safeHost(p.url)));
  if (og.length) {
    log(`Looking up preview images for ${og.length} posts…`);
    let found = 0;
    await pool(og, CONCURRENCY, async (post) => {
      const page = await readHead(post.url);
      const img = page && extractOgImage(page.html, page.finalUrl);
      if (img && !GENERIC_OG.test(img) && img !== post.image) {
        // A small feed thumbnail is kept as the backup for the bigger picture.
        if (post.image) post.imageFallback = { image: post.image };
        post.image = img;
        found++;
      }
    });
    for (const p of og) delete p.imageWeak;
    log(`  found ${found}/${og.length}`);
  }
  if (!wiki) return posts;

  const cache = await loadCache(cacheFile);
  const stamp = new Date(now).toISOString();
  const fresh = (e) => e && now - Date.parse(e.at) < CACHE_DAYS * 864e5;

  // 3. Wikipedia search on the title.
  const bare = real.filter((p) => !p.image);
  if (bare.length) {
    let found = 0;
    await pool(bare, 4, async (post) => {
      let hit = fresh(cache.posts[post.id]) ? cache.posts[post.id].hit : undefined;
      if (hit === undefined) {
        hit = await searchImage(post.title, { api: wikiApi });
        cache.posts[post.id] = { at: stamp, hit };
      }
      if (hit) { post.image = hit.image; post.imageCredit = hit.credit; found++; }
    });
    log(`  Wikipedia pictures for ${found}/${bare.length} posts without one`);
  }

  // 4. Topic pools: fill what is still bare, and give everything a fallback.
  const byTopic = new Map(topics.filter((t) => t.imageQueries?.length).map((t) => [t.id, t.imageQueries]));
  const pools = new Map();
  await pool([...new Set(real.map((p) => p.topic))].filter((id) => byTopic.has(id)), 3, async (id) => {
    const key = byTopic.get(id).join('|');
    let images = fresh(cache.pools[id]) && cache.pools[id].key === key ? cache.pools[id].images : null;
    if (!images) {
      images = await poolImages(byTopic.get(id), { api: wikiApi });
      if (images.length) cache.pools[id] = { at: stamp, key, images };
    }
    if (images.length) pools.set(id, images);
    // Pages led by a map, diagram or logo are dropped, so a pool can be thinner than its list.
    else log(`  ! no usable pictures for topic "${id}": check its imageQueries are Wikipedia article titles with a photo`);
  });
  const used = new Set(posts.map((p) => p.image).filter(Boolean));
  let filled = 0;
  for (const post of real) {
    const images = pools.get(post.topic);
    if (!images || post.video) continue;
    const start = hashNum(post.id) % images.length;
    // Rotate from a per-post starting point, preferring a picture not used yet in this feed.
    let pickIdx = start;
    for (let k = 0; k < images.length; k++) {
      const c = images[(start + k) % images.length];
      if (!used.has(c.image) && c.image !== post.image) { pickIdx = (start + k) % images.length; break; }
    }
    const choice = images[pickIdx];
    if (!post.image) {
      post.image = choice.image;
      post.imageCredit = choice.credit;
      used.add(choice.image);
      filled++;
    } else if (choice.image !== post.image && !post.imageFallback) {
      post.imageFallback = { image: choice.image, credit: choice.credit };
    }
  }
  if (filled) log(`  topic pictures for ${filled} more`);
  await saveCache(cacheFile, cache, now);
  return posts;
}

function safeHost(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}
