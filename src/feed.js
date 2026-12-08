// Finstagram feed engine.
// Reads interests.json, pulls every feed, normalises items into "posts",
// scores them, and picks a fixed number (40 by default) with a healthy
// spread across topics and sources. No infinite scroll, ever.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Parser from 'rss-parser';
import { enrichImages } from './images.js';
import { scrapers, youtubeFeedUrl, youtubeId, youtubeChannelId } from './scrapers.js';

const USER_AGENT = 'Finstagram/0.1 (+personal feed reader; RSS)';
const FEED_TIMEOUT_MS = 15000;
const FEED_CONCURRENCY = 12;   // feeds fetched at once, so a build doesn't open 130 connections together
const RETRY_DELAY_MS = 1500;
const MAX_ITEMS_PER_FEED = 40;   // kept per feed, counted after include/exclude/mute filters
const MAX_SCAN_PER_FEED = 300;   // raw entries looked at per feed
const SUMMARY_MAX = 320;
// How far an official post (straight from the company, "official": true) is lifted, in days of freshness.
const OFFICIAL_BONUS = 1.5;

const parser = new Parser({
  timeout: FEED_TIMEOUT_MS,
  customFields: {
    item: [
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ['media:group', 'mediaGroup'],
      ['content:encoded', 'contentEncoded'],
      ['itunes:image', 'itunesImage'],
      ['itunes:duration', 'itunesDuration'],
      ['dc:creator', 'dcCreator'],
    ],
  },
});

export async function loadInterests(file = path.resolve('interests.json')) {
  const raw = await fs.readFile(file, 'utf8');
  const cfg = JSON.parse(raw);
  if (!Array.isArray(cfg.topics) || cfg.topics.length === 0) {
    throw new Error(`${file}: "topics" must be a non-empty array`);
  }
  cfg.postCount = Number(cfg.postCount) || 40;
  cfg.maxAgeDays = Number(cfg.maxAgeDays) || 21;
  cfg.mute = Array.isArray(cfg.mute) ? cfg.mute.filter(Boolean) : [];
  cfg.unmute = Array.isArray(cfg.unmute) ? cfg.unmute.filter(Boolean) : [];
  cfg.topics.forEach(normaliseTopic);
  const ids = new Set(cfg.topics.map((t) => t.id));
  // Two topics with one id would silently share quotas and counts: refuse, naming them.
  const allIds = [...cfg.topics, ...(Array.isArray(cfg.wildcards?.topics) ? cfg.wildcards.topics : [])].map((t) => t?.id);
  const dupes = [...new Set(allIds.filter((id, i) => id && allIds.indexOf(id) !== i))];
  if (dupes.length) throw new Error(`${file}: topic ids must be unique across topics and wildcards; repeated: ${dupes.join(', ')}`);
  cfg.wildcards = {
    slots: Number(cfg.wildcards?.slots) > 0 ? Number(cfg.wildcards.slots) : 1,
    topics: (Array.isArray(cfg.wildcards?.topics) ? cfg.wildcards.topics : []).map((t) => {
      normaliseTopic(t);
      const between = Array.isArray(t.between) ? t.between : [];
      const unknown = between.filter((id) => !ids.has(id));
      if (unknown.length) throw new Error(`${file}: wildcard "${t.id}" sits between topics that don't exist: ${unknown.join(', ')}`);
      t.between = between;
      t.why = t.why || '';
      return t;
    }),
  };
  cfg.cards = (Array.isArray(cfg.cards) ? cfg.cards : []).filter((c) => c && c.id && /^https?:\/\//i.test(c.url || '')).map((c) => ({
    id: c.id,
    name: c.name || c.id,
    emoji: c.emoji || '✨',
    gradient: Array.isArray(c.gradient) && c.gradient.length === 2 ? c.gradient : ['#405de6', '#e1306c'],
    url: c.url,
    // A picture for the card: a path inside public/ (cards/xerra.svg) or an http(s) URL.
    image: typeof c.image === 'string' && (/^https?:\/\//i.test(c.image) || /^[\w./-]+\.(svg|png|jpe?g|webp|gif)$/i.test(c.image)) && !c.image.includes('..') ? c.image : null,
    cta: c.cta || 'Open',
    messages: (Array.isArray(c.messages) ? c.messages : []).filter((m) => m && m.title),
  }));
  return cfg;
}

function normaliseTopic(t) {
  if (!t.id || !t.name) throw new Error(`Every topic needs an id and a name: ${JSON.stringify(t)}`);
  t.weight = Number(t.weight) > 0 ? Number(t.weight) : 1;
  t.emoji = t.emoji || '✨';
  t.gradient = Array.isArray(t.gradient) && t.gradient.length === 2 ? t.gradient : ['#405de6', '#e1306c'];
  t.boost = Array.isArray(t.boost) ? t.boost : [];
  t.imageQueries = Array.isArray(t.imageQueries) ? t.imageQueries.filter((q) => typeof q === 'string' && q.trim()) : [];
  t.feeds = (t.feeds || []).map((f) => (typeof f === 'string' ? { url: f } : f)).filter(Boolean).map(youtubeFeed).filter((f) => f.url);
  for (const f of t.feeds) {
    if (f.format && !scrapers[f.format]) throw new Error(`Unknown feed format "${f.format}" for ${f.url}. Known: ${Object.keys(scrapers).join(', ')}`);
  }
}

// { "youtube": "@handle" } or { "youtube": "UC…channel id" } → that channel's video feed.
// A handle is looked up on its channel page at build time, so nobody has to dig out channel ids.
function youtubeFeed(f) {
  if (!f.youtube) return f;
  const handle = String(f.youtube).trim();
  if (/^UC[\w-]{22}$/.test(handle)) return { ...f, url: youtubeFeedUrl(handle) };
  return { ...f, url: `https://www.youtube.com/${handle.startsWith('@') ? handle : `@${handle}`}`, format: 'youtube' };
}

const pick = (arr, random) => arr[Math.min(arr.length - 1, Math.floor(random() * arr.length))];

/* ---------- fetching ---------- */

async function fetchText(url, { timeoutMs = FEED_TIMEOUT_MS } = {}) {
  const res = await fetch(url, {
    headers: {
      'user-agent': USER_AGENT,
      accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      // Skips YouTube's cookie-consent page, which would otherwise stand in for a channel page.
      ...(/(^|\.)youtube\.com$/i.test(new URL(url).hostname) ? { cookie: 'CONSENT=YES+1; SOCS=CAI' } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// Some feeds ship bare "&" in text, which is invalid XML. Retry once with them escaped.
async function parseFeed(xml) {
  try {
    return await parser.parseString(xml);
  } catch (err) {
    const fixed = xml.replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
    if (fixed === xml) throw err;
    return parser.parseString(fixed);
  }
}

// A tiny semaphore: at most n tasks run at once.
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

// One retry, after a pause, for the failures that are usually passing: a timeout, a dropped connection, a 5xx.
async function fetchWithRetry(url, opts) {
  try {
    return await fetchText(url, opts);
  } catch (err) {
    const transient = /HTTP 5\d\d|timeout|aborted|fetch failed|ECONNRESET|socket/i.test(`${err.name} ${err.message} ${err.cause?.code || ''}`);
    if (!transient) throw err;
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    return fetchText(url, opts);
  }
}

// One network request per unique URL, even if two topics share a feed.
// A feed with a "format" is an HTML page read by one of the scrapers in scrapers.js.
// channels: a Map of YouTube @handle page URL → channel id, remembered between
// builds so the channel page (a heavy one) is only read the first time.
function makeFeedFetcher(log, channels = new Map()) {
  const inflight = new Map();
  const limit = limiter(FEED_CONCURRENCY);
  const get = (u) => limit(() => fetchWithRetry(u));
  const youtube = async (url) => {
    let id = channels.get(url);
    if (!id) {
      id = youtubeChannelId(await get(url));
      if (!id) throw new Error('no channel id on that page (check the @handle)');
      channels.set(url, id);
    }
    const feed = await parseFeed(await get(new URL(`/feeds/videos.xml?channel_id=${id}`, url).toString()));
    return { ...feed, link: feed.link || url };
  };
  return ({ url, format }) => {
    const key = format ? `${format} ${url}` : url;
    if (!inflight.has(key)) {
      inflight.set(
        key,
        (format === 'youtube' ? youtube(url) : get(url)
          .then((body) => (format ? scrapers[format](body, url, { fetchText: get, parseFeed }) : parseFeed(body))))
          .then((parsed) => ({ ok: true, parsed }))
          .catch((err) => {
            log(`  ✗ ${url} — ${err.message}`);
            return { ok: false, error: err.message };
          }),
      );
    }
    return inflight.get(key);
  };
}

/* ---------- text helpers ---------- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', sbquo: '‚', bdquo: '„', laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›', bull: '•', middot: '·', euro: '€', trade: '™', oelig: 'œ', OElig: 'Œ', scaron: 'š', Scaron: 'Š', thinsp: ' ', ensp: ' ', emsp: ' ', zwj: '', zwnj: '' };
// The Latin-1 names (&eacute; &ccedil; &ntilde; …), code points 161–255 in order:
// Catalan, Spanish, French and Italian posts are full of them.
'iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
  .split(' ').forEach((name, i) => { ENTITIES[name] ??= String.fromCodePoint(161 + i); });

// rss-parser sometimes yields { _: 'text', $: {attrs} } objects or arrays instead of strings.
function asText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(asText).filter(Boolean).join(', ');
  if (typeof v === 'object') return asText(v._ ?? v.name ?? v['#'] ?? '');
  return String(v);
}

const codePoint = (n, raw) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw);

export function stripHtml(html = '') {
  return asText(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h\d|tr|blockquote|section|figcaption)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (m, n) => codePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => codePoint(parseInt(n, 16), m))
    .replace(/&([a-z][a-z0-9]*);/gi, (m, e) => ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSummary(text, title) {
  let s = stripHtml(text);
  // arXiv RSS: "arXiv:2409.01234v1 Announce Type: new  Abstract: ..."
  s = s.replace(/^arXiv:\S+\s+Announce Type:\s*\S+\s*/i, '').replace(/^Abstract:\s*/i, '');
  // Feeds that repeat the title as the first sentence of the description.
  if (title && s.toLowerCase().startsWith(title.toLowerCase())) s = s.slice(title.length).replace(/^[\s:.\-–—]+/, '');
  s = s.replace(/\s*(Read more|Continue reading|The post .* appeared first on .*)\.?$/i, '').trim();
  if (s.length > SUMMARY_MAX) {
    s = s.slice(0, SUMMARY_MAX);
    s = s.slice(0, Math.max(s.lastIndexOf(' '), SUMMARY_MAX - 40)) + '…';
  }
  return s;
}

// keepHash: for pages where each #anchor is its own post (release notes).
export function canonicalUrl(url = '', { keepHash = false } = {}) {
  try {
    const u = new URL(url);
    if (!keepHash) u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_|ref$|source$)/i.test(k)) u.searchParams.delete(k);
    }
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    let s = u.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return url;
  }
}

// A post's id: a short hash of its canonical URL.
export function postId(url, { keepHash = false } = {}) {
  return createHash('sha1').update(canonicalUrl(url, { keepHash })).digest('hex').slice(0, 12);
}

// Unicode-aware, so a title in Chinese doesn't collapse to "" and collide with every other one.
export function titleKey(title = '') {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 80);
}

/* ---------- images ---------- */

const BAD_IMAGE = /(feedburner\.com\/~|\/pixel|1x1|spacer|gravatar|emoji|\.svg(\?|$)|doubleclick|stat\.|\/track|blank\.gif|feeds\.wordpress\.com\/.*\/i\/)/i;
const IMG_TAGS = /<img\b[^>]*>/gi;
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, '&') : null;
};

// The first real picture in an item's HTML: skips icons, tracking pixels and
// lazy-load placeholders (reading data-src / srcset for the real one).
export function firstImageFromHtml(html = '') {
  for (const [tag] of String(html).matchAll(IMG_TAGS)) {
    const w = Number(attr(tag, 'width'));
    const h = Number(attr(tag, 'height'));
    if ((w && w < 100) || (h && h < 100)) continue;
    let src = attr(tag, 'src') || '';
    if (!src || /^data:/i.test(src) || /blank\.gif|placeholder|spacer|lazy[-_]?load/i.test(src)) {
      const set = attr(tag, 'data-srcset') || attr(tag, 'srcset');
      src = attr(tag, 'data-src') || attr(tag, 'data-lazy-src') || (set ? set.split(',').map((c) => c.trim().split(/\s+/)[0]).pop() : '') || '';
    }
    if (/^https?:\/\//i.test(src) && !BAD_IMAGE.test(src)) return src;
  }
  return null;
}

function pickImage(item) {
  const candidates = [];
  const enc = item.enclosure;
  if (enc?.url && (/^image\//i.test(enc.type || '') || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(enc.url))) candidates.push(enc.url);
  const groupMedia = item.mediaGroup?.['media:content'];
  const media = [...(item.mediaContent || []), ...(Array.isArray(groupMedia) ? groupMedia : groupMedia ? [groupMedia] : [])];
  for (const m of media) {
    const a = m?.$ || m || {};
    if (a.url && (!a.medium || a.medium === 'image') && !/^video|^audio/i.test(a.type || '')) candidates.push(a.url);
  }
  const thumbs = [];
  for (const m of item.mediaThumbnail || []) {
    const a = m?.$ || m || {};
    if (a.url) thumbs.push({ url: a.url, width: Number(a.width) || 0 });
  }
  // Largest thumbnail first; a small one is only a stopgap (see weak below).
  thumbs.sort((x, y) => y.width - x.width);
  candidates.push(...thumbs.map((t) => t.url));
  if (item.itunesImage?.$?.href) candidates.push(item.itunesImage.$.href);
  if (typeof item.itunesImage === 'string') candidates.push(item.itunesImage);
  const fromHtml = firstImageFromHtml(item.contentEncoded) || firstImageFromHtml(item.content) || firstImageFromHtml(item.summary);
  if (fromHtml) candidates.push(fromHtml);
  const url = candidates.find((u) => /^https?:\/\//i.test(u) && !BAD_IMAGE.test(u)) || null;
  // A feed whose only picture is a small thumbnail: the article's own Open Graph image is usually far better.
  const thumb = thumbs.find((t) => t.url === url);
  return { url, weak: Boolean(thumb && thumb.width && thumb.width < 400) };
}

/* ---------- normalisation ---------- */

function sourceName(feedDef, parsed) {
  return feedDef.name || parsed?.title || safeHost(feedDef.url);
}

function safeHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

// A keyword matches at the start of a word, so a stem like "philosoph" still finds
// "philosophy" but "rest" no longer fires on "interest". Short keywords (four letters
// or fewer: AI, DSP, Han, Chan, amp) must be the whole word, give or take a plural.
const matchers = new Map();
export function keywordMatcher(keyword) {
  const k = String(keyword).trim();
  if (!matchers.has(k)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tail = k.length <= 4 ? '(?:s|es)?(?![\\p{L}\\p{N}])' : '';
    matchers.set(k, new RegExp(`(?<![\\p{L}\\p{N}])${escaped}${tail}`, 'iu'));
  }
  return matchers.get(k);
}

function hasKeyword(text, keywords) {
  return keywords.some((k) => keywordMatcher(k).test(text));
}

function countKeywords(text, keywords) {
  let n = 0;
  for (const k of keywords) if (keywordMatcher(k).test(text)) n++;
  return n;
}

function normaliseItem(item, feedDef, topic, parsed, now, mute = [], unmute = []) {
  const title = stripHtml(item.title || '').slice(0, 200);
  const link = asText(item.link || item.guid).trim();
  if (!title || !/^https?:\/\//i.test(link)) return null;
  if (/youtube\.com\/shorts\//i.test(link)) return null; // Shorts: not what this feed is for
  const video = youtubeId(link);
  const body = item.contentEncoded || item.content || item.summary || item.contentSnippet || asText(item.mediaGroup?.['media:description']) || '';
  const summary = cleanSummary(body, title);
  const dateStr = item.isoDate || item.pubDate || item.published || item.updated;
  const published = dateStr ? new Date(dateStr) : null;
  const publishedAt = published && !Number.isNaN(published.getTime()) ? published.toISOString() : null;
  const author = stripHtml(item.creator || item.dcCreator || item.author || '').slice(0, 120) || null;
  const audio = item.enclosure?.url && /^audio\//i.test(item.enclosure.type || '') && /^https?:\/\//i.test(item.enclosure.url) ? item.enclosure.url : null;
  const haystack = `${title} ${summary}`;
  if (Array.isArray(feedDef.include) && feedDef.include.length && !hasKeyword(haystack, feedDef.include)) return null;
  if (Array.isArray(feedDef.exclude) && feedDef.exclude.length && hasKeyword(haystack, feedDef.exclude)) return null;
  // Muted subjects are dropped unless they turn up as part of something you do follow (the unmute list).
  if (mute.length && hasKeyword(haystack, mute) && !hasKeyword(haystack, unmute)) return null;

  const ageHours = publishedAt ? Math.max(0, (now - Date.parse(publishedAt)) / 36e5) : 24 * 30;
  const boostHits = countKeywords(haystack, topic.boost);
  const official = feedDef.official === true;
  const score = -ageHours / 24 + Math.min(boostHits, 3) * 1.25 + (official ? OFFICIAL_BONUS : 0);

  return {
    id: postId(link, { keepHash: /^#./.test(new URL(link).hash) && Boolean(feedDef.format) }),
    topic: topic.id,
    source: sourceName(feedDef, parsed),
    sourceUrl: parsed?.link || feedDef.url,
    title,
    summary,
    url: link,
    // YouTube's media:content is the player, not a picture: use the video's thumbnail.
    ...(video ? { image: `https://i.ytimg.com/vi/${video}/hqdefault.jpg` } : (({ url, weak }) => ({ image: url, ...(weak ? { imageWeak: true } : {}) }))(pickImage(item))),
    ...(video ? { video: { youtube: video } } : {}),
    author,
    audio,
    publishedAt,
    ...(official ? { official: true } : {}),
    score: Number(score.toFixed(3)),
  };
}

/* ---------- selection ---------- */

function roundRobinBySource(items, n) {
  const groups = new Map();
  for (const it of items) {
    if (!groups.has(it.source)) groups.set(it.source, []);
    groups.get(it.source).push(it);
  }
  // Sources ordered by their best item, so a strong source leads.
  const lanes = [...groups.values()].sort((a, b) => b[0].score - a[0].score);
  const out = [];
  let i = 0;
  while (out.length < n && lanes.some((l) => l.length)) {
    const lane = lanes[i % lanes.length];
    if (lane.length) out.push(lane.shift());
    i++;
  }
  return out;
}

export function allocateQuotas(topics, postCount) {
  const active = topics.filter((t) => t.items.length > 0);
  const quota = new Map(active.map((t) => [t.id, 0]));
  let remaining = postCount;
  // Repeatedly hand out slots in proportion to weight, capped by supply.
  while (remaining > 0) {
    const open = active.filter((t) => quota.get(t.id) < t.items.length);
    if (!open.length) break;
    const totalW = open.reduce((s, t) => s + t.weight, 0);
    const shares = open.map((t) => {
      const ideal = (t.weight / totalW) * remaining;
      const cap = t.items.length - quota.get(t.id);
      return { t, want: Math.min(cap, Math.floor(ideal)), frac: ideal - Math.floor(ideal), cap };
    });
    let given = 0;
    for (const s of shares) { quota.set(s.t.id, quota.get(s.t.id) + s.want); given += s.want; }
    if (given === 0) {
      // Everyone's ideal rounded to zero: hand single slots to the largest fractions.
      for (const s of shares.sort((a, b) => b.frac - a.frac)) {
        if (remaining - given <= 0) break;
        if (s.cap > s.want) { quota.set(s.t.id, quota.get(s.t.id) + 1); given++; }
      }
      if (given === 0) break;
    }
    remaining -= given;
  }
  return quota;
}

// Smooth weighted round-robin (the nginx algorithm): topics take turns in
// proportion to how many posts they were allotted, so neighbours differ.
function interleave(lanes) {
  const state = lanes.filter((l) => l.items.length).map((l) => ({ ...l, credit: 0 }));
  const total = state.reduce((s, l) => s + l.weight, 0);
  const out = [];
  while (state.some((l) => l.items.length)) {
    let best = null;
    for (const l of state) {
      if (!l.items.length) continue;
      l.credit += l.weight;
      if (!best || l.credit > best.credit) best = l;
    }
    best.credit -= total;
    out.push(best.items.shift());
  }
  return out;
}

export function selectPosts(topicBuckets, postCount) {
  const quota = allocateQuotas(topicBuckets, postCount);
  const lanes = topicBuckets
    .filter((t) => quota.get(t.id) > 0)
    .map((t) => {
      const items = roundRobinBySource([...t.items].sort((a, b) => b.score - a.score), quota.get(t.id));
      return { id: t.id, weight: items.length, items };
    });
  return interleave(lanes).slice(0, postCount);
}

// The keys two posts are judged the same story by: URL hash, and title when it has one.
function dedupeKeys(p) {
  const t = titleKey(p.title);
  return t ? [`u:${p.id}`, `t:${t}`] : [`u:${p.id}`];
}

// selectPosts, but never picking a story already in `taken` (which it updates).
// Topics claim posts in priority order; a topic that loses posts to an earlier
// one has its shortfall handed out again on the next pass.
export function selectDistinct(topicBuckets, postCount, taken = new Set()) {
  const free = (p) => !dedupeKeys(p).some((k) => taken.has(k));
  const chosen = new Map(topicBuckets.map((b) => [b.id, []]));
  let total = 0;
  for (let pass = 0; pass < 6 && total < postCount; pass++) {
    const avail = topicBuckets.map((b) => ({ ...b, items: b.items.filter(free) }));
    const quota = allocateQuotas(avail, postCount - total);
    let gained = 0;
    for (const b of avail) {
      const want = quota.get(b.id) || 0;
      if (!want) continue;
      const ranked = [...b.items].filter(free).sort((x, y) => y.score - x.score);
      // Unseen posts first; a topic's repeats only fill what its unseen posts can't.
      const fresh = roundRobinBySource(ranked.filter((p) => !p.repeat), want);
      const picks = fresh.length < want ? [...fresh, ...roundRobinBySource(ranked.filter((p) => p.repeat), want - fresh.length)] : fresh;
      for (const p of picks) {
        if (!free(p)) continue;
        dedupeKeys(p).forEach((k) => taken.add(k));
        chosen.get(b.id).push(p);
        gained++;
      }
    }
    total += gained;
    if (!gained) break;
  }
  const lanes = topicBuckets
    .map((b) => ({ id: b.id, items: chosen.get(b.id).sort((x, y) => (x.repeat ? 1 : 0) - (y.repeat ? 1 : 0) || y.score - x.score) }))
    .map((l) => ({ ...l, items: roundRobinBySource(l.items, l.items.length), weight: l.items.length }));
  return interleave(lanes).slice(0, postCount);
}

/* ---------- main entry ---------- */

// exclude: ids of posts already served (see history.js). They are left out until a
// topic's feeds have nothing unseen, then used to fill the gap, flagged repeat: true.
// images: false skips every picture lookup; { wiki: false } keeps the Open Graph
// step but skips Wikipedia. imageCacheFile remembers Wikipedia lookups between builds.
// channelCacheFile remembers which channel each YouTube @handle is.
export async function buildFeed({ interestsFile, log = console.error, images = true, imageCacheFile = null, channelCacheFile = null, wikiApi, now = Date.now(), random = Math.random, exclude = new Set(), postCount: postCountOverride } = {}) {
  const cfg = await loadInterests(interestsFile);
  if (postCountOverride > 0) cfg.postCount = Number(postCountOverride);
  let channels = new Map();
  if (channelCacheFile) {
    try { channels = new Map(Object.entries(JSON.parse(await fs.readFile(channelCacheFile, 'utf8')))); } catch { /* first run */ }
  }
  const knownChannels = channels.size;
  const fetchFeed = makeFeedFetcher(log, channels);
  const cutoff = now - cfg.maxAgeDays * 864e5;
  const sources = { ok: [], failed: [] };

  // One wildcard interest per build, drawn from the intersections in interests.json.
  const wild = cfg.wildcards.topics.length ? pick(cfg.wildcards.topics, random) : null;
  const topics = wild ? [...cfg.topics, wild] : cfg.topics;

  log(`Pulling ${topics.reduce((n, t) => n + t.feeds.length, 0)} feeds across ${cfg.topics.length} topics${wild ? ` (wildcard: ${wild.name})` : ''}…`);

  const buckets = await Promise.all(
    topics.map(async (topic) => {
      const results = await Promise.all(topic.feeds.map(async (f) => ({ f, r: await fetchFeed(f) })));
      const items = [];
      for (const { f, r } of results) {
        if (!r.ok) { sources.failed.push({ topic: topic.id, url: f.url, name: f.name || safeHost(f.url), error: r.error }); continue; }
        const count = r.parsed.items?.length || 0;
        // A page reader that suddenly finds nothing usually means the site changed its layout.
        sources.ok.push({ topic: topic.id, url: f.url, name: sourceName(f, r.parsed), items: count, ...(count === 0 ? { warning: f.format ? 'page read, but no posts found: the site may have changed' : 'feed is empty' } : {}) });
        // Filters first, then the cap: a narrowed broad feed keeps its 40 best matches, not its 40 newest items.
        let kept = 0;
        for (const raw of (r.parsed.items || []).slice(0, MAX_SCAN_PER_FEED)) {
          if (kept >= MAX_ITEMS_PER_FEED) break;
          let post;
          try { post = normaliseItem(raw, f, topic, r.parsed, now, cfg.mute, cfg.unmute); } catch { continue; }
          if (!post) continue;
          if (post.publishedAt && Date.parse(post.publishedAt) < cutoff) continue;
          items.push(post);
          kept++;
        }
      }
      return { id: topic.id, weight: topic.weight, items };
    }),
  );

  if (channelCacheFile && channels.size !== knownChannels) {
    try {
      await fs.mkdir(path.dirname(channelCacheFile), { recursive: true });
      await fs.writeFile(channelCacheFile, JSON.stringify(Object.fromEntries(channels), null, 1));
    } catch { /* a cache is a nicety */ }
  }

  // Within a topic, the same story from two of its feeds counts once.
  for (const b of buckets) {
    const seen = new Set();
    b.items = b.items.filter((p) => {
      const keys = dedupeKeys(p);
      if (keys.some((k) => seen.has(k))) return false;
      keys.forEach((k) => seen.add(k));
      return true;
    });
  }

  // Across topics, duplicates are settled as posts are picked, not up front: a broad
  // topic that merely *carries* a story no longer hides it from a narrower topic or
  // the wildcard that would actually show it.
  // Posts served before are flagged as repeats. Slots are shared out over each
  // topic's whole supply, and a topic fills its own slots with posts you haven't
  // seen first, falling back to its own repeats only when it runs dry, so a quiet
  // topic keeps its share instead of a busy one taking every slot.
  const taken = new Set();
  const marked = buckets.map((b) => ({ ...b, items: b.items.map((p) => (exclude.has(p.id) ? { ...p, repeat: true } : p)) }));
  const notWild = (b) => b.id !== wild?.id;
  let posts = selectDistinct(marked.filter(notWild), cfg.postCount, taken);
  const postCount = posts.length;
  const repeats = posts.filter((p) => p.repeat).length;
  const wildPicks = wild ? selectDistinct(marked.filter((b) => b.id === wild.id), cfg.wildcards.slots, taken) : [];

  // Extras ride along on top of the 40: a wildcard post or two, and a card per configured app.
  // They land past the first couple of posts, never at the very top.
  const slot = () => Math.min(posts.length, 2 + Math.floor(random() * Math.max(1, Math.min(posts.length - 1, 10))));
  if (wildPicks.length) {
    const between = wild.between.map((id) => cfg.topics.find((t) => t.id === id).name);
    for (const p of wildPicks) posts.splice(slot(), 0, { ...p, wildcard: { between, why: wild.why } });
  }
  for (const card of cfg.cards) {
    const msg = card.messages.length ? pick(card.messages, random) : { title: card.name, text: '' };
    posts.splice(slot(), 0, {
      id: `card-${card.id}`, kind: 'card', topic: null, source: card.name, title: msg.title, summary: msg.text || '',
      url: card.url, emoji: card.emoji, gradient: card.gradient, cta: card.cta, image: card.image, author: null, audio: null, publishedAt: null, score: 0,
    });
  }

  if (images) posts = await enrichImages(posts, { log, topics, cacheFile: imageCacheFile, now, ...(wikiApi ? { wikiApi } : {}), ...(images === true ? {} : images) });
  for (const p of posts) delete p.imageWeak;

  const counts = Object.fromEntries(buckets.map((b) => [b.id, posts.filter((p) => p.topic === b.id).length]));
  const topicSummary = (t) => ({ id: t.id, name: t.name, emoji: t.emoji, gradient: t.gradient, count: counts[t.id] || 0, available: buckets.find((b) => b.id === t.id)?.items.length || 0 });
  const feed = {
    generatedAt: new Date(now).toISOString(),
    postCount,
    fresh: postCount - repeats,
    repeats,
    target: cfg.postCount,
    topics: [...cfg.topics.map(topicSummary), ...(wild ? [{ ...topicSummary(wild), wildcard: true, between: wild.between, why: wild.why }] : [])],
    posts,
    sources,
  };
  log(`Built ${postCount}/${cfg.postCount} posts (${postCount - repeats} new, ${repeats} seen before, +${posts.length - postCount} extras) · ${sources.ok.length} feeds ok, ${sources.failed.length} failed`);
  return feed;
}
