// Finstagram feed engine.
// Reads interests.json, pulls every feed, normalises items into "posts",
// scores them, and picks a fixed number (40 by default) with a healthy
// spread across topics and sources. No infinite scroll, ever.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Parser from 'rss-parser';
import { enrichImages } from './images.js';
import { scrapers, youtubeFeedUrl, youtubeId } from './scrapers.js';

const USER_AGENT = 'Finstagram/0.1 (+personal feed reader; RSS)';
const FEED_TIMEOUT_MS = 15000;
const MAX_ITEMS_PER_FEED = 40;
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
  // Share of the feed that is video (1/3 = 13 of 40), when there are enough videos to go round.
  cfg.videoShare = cfg.videoShare === undefined ? 1 / 3 : Math.min(1, Math.max(0, Number(cfg.videoShare) || 0));
  cfg.mute = Array.isArray(cfg.mute) ? cfg.mute.filter(Boolean) : [];
  cfg.unmute = Array.isArray(cfg.unmute) ? cfg.unmute.filter(Boolean) : [];
  cfg.adverts = Array.isArray(cfg.adverts) ? cfg.adverts.filter(Boolean) : [];
  cfg.topics.forEach(normaliseTopic);
  const ids = new Set(cfg.topics.map((t) => t.id));
  cfg.wildcards = {
    slots: Number(cfg.wildcards?.slots) > 0 ? Number(cfg.wildcards.slots) : 1,
    topics: (Array.isArray(cfg.wildcards?.topics) ? cfg.wildcards.topics : []).map((t) => {
      normaliseTopic(t);
      t.between = (Array.isArray(t.between) ? t.between : []).filter((id) => ids.has(id));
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

// One network request per unique URL, even if two topics share a feed.
// A feed with a "format" is an HTML page read by one of the scrapers in scrapers.js.
function makeFeedFetcher(log) {
  const inflight = new Map();
  return ({ url, format }) => {
    const key = format ? `${format} ${url}` : url;
    if (!inflight.has(key)) {
      inflight.set(
        key,
        fetchText(url)
          .then((body) => (format ? scrapers[format](body, url, { fetchText, parseFeed }) : parseFeed(body)))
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

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

// rss-parser sometimes yields { _: 'text', $: {attrs} } objects or arrays instead of strings.
function asText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(asText).filter(Boolean).join(', ');
  if (typeof v === 'object') return asText(v._ ?? v.name ?? v['#'] ?? '');
  return String(v);
}

export function stripHtml(html = '') {
  return asText(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h\d|tr|blockquote|section|figcaption)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, e) => ENTITIES[e.toLowerCase()] ?? m)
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

function titleKey(title = '') {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80);
}

/* ---------- images ---------- */

const BAD_IMAGE = /(feedburner\.com\/~|\/pixel|1x1|spacer|gravatar|emoji|\.svg(\?|$)|doubleclick|stat\.|\/track|blank\.gif|feeds\.wordpress\.com\/.*\/i\/)/i;
const IMG_TAG = /<img[^>]+src\s*=\s*["']([^"']+)["'][^>]*>/i;

function firstImageFromHtml(html = '') {
  const m = String(html).match(IMG_TAG);
  if (!m) return null;
  const tag = m[0];
  const w = tag.match(/width\s*=\s*["']?(\d+)/i);
  const h = tag.match(/height\s*=\s*["']?(\d+)/i);
  if ((w && Number(w[1]) < 100) || (h && Number(h[1]) < 100)) return null;
  return m[1];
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
  for (const m of item.mediaThumbnail || []) {
    const a = m?.$ || m || {};
    if (a.url) candidates.push(a.url);
  }
  if (item.itunesImage?.$?.href) candidates.push(item.itunesImage.$.href);
  if (typeof item.itunesImage === 'string') candidates.push(item.itunesImage);
  const fromHtml = firstImageFromHtml(item.contentEncoded) || firstImageFromHtml(item.content) || firstImageFromHtml(item.summary);
  if (fromHtml) candidates.push(fromHtml);
  return candidates.find((u) => /^https?:\/\//i.test(u) && !BAD_IMAGE.test(u)) || null;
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
    const tail = k.length <= 4 && /[\p{L}\p{N}]$/u.test(k) ? '(?:s|es)?(?![\\p{L}\\p{N}])' : '';
    // Only a keyword that starts with a letter or digit needs a word start ("% off" follows a number).
    const head = /^[\p{L}\p{N}]/u.test(k) ? '(?<![\\p{L}\\p{N}])' : '';
    matchers.set(k, new RegExp(`${head}${escaped}${tail}`, 'iu'));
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

function normaliseItem(item, feedDef, topic, parsed, now, mute = [], unmute = [], adverts = []) {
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
  const audio = item.enclosure?.url && /^audio\//i.test(item.enclosure.type || '') ? item.enclosure.url : null;
  const haystack = `${title} ${summary}`;
  if (Array.isArray(feedDef.include) && feedDef.include.length && !hasKeyword(haystack, feedDef.include)) return null;
  if (Array.isArray(feedDef.exclude) && feedDef.exclude.length && hasKeyword(haystack, feedDef.exclude)) return null;
  // Adverts: sponsored posts and deal roundups, judged on the headline and the feed's own categories
  // (a real article that mentions a sale in passing stays).
  const categories = (Array.isArray(item.categories) ? item.categories : []).map(asText).join(' · ');
  if (adverts.length && hasKeyword(`${title} · ${categories}`, adverts)) return null;
  // Muted subjects are dropped unless they turn up as part of something you do follow (the unmute list).
  if (mute.length && hasKeyword(haystack, mute) && !hasKeyword(haystack, unmute)) return null;

  const ageHours = publishedAt ? Math.max(0, (now - Date.parse(publishedAt)) / 36e5) : 24 * 30;
  const boostHits = countKeywords(haystack, topic.boost);
  const official = feedDef.official === true;
  const score = -ageHours / 24 + Math.min(boostHits, 3) * 1.25 + (official ? OFFICIAL_BONUS : 0);

  return {
    id: createHash('sha1').update(canonicalUrl(link, { keepHash: /^#./.test(new URL(link).hash) && Boolean(feedDef.format) })).digest('hex').slice(0, 12),
    topic: topic.id,
    source: sourceName(feedDef, parsed),
    sourceUrl: parsed?.link || feedDef.url,
    title,
    summary,
    url: link,
    // YouTube's media:content is the player, not a picture: use the video's thumbnail.
    image: video ? `https://i.ytimg.com/vi/${video}/hqdefault.jpg` : pickImage(item),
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

// Each topic's lane: `videos` of its best videos and the rest articles, by score.
// If it runs short of articles, more videos fill the gap rather than leave it empty.
function pickMix(sorted, n, videos) {
  const vids = roundRobinBySource(sorted.filter((p) => p.video), videos);
  const reads = roundRobinBySource(sorted.filter((p) => !p.video), n - vids.length);
  let out = [...vids, ...reads];
  if (out.length < n) {
    const taken = new Set(out);
    out = [...out, ...roundRobinBySource(sorted.filter((p) => !taken.has(p)), n - out.length)];
  }
  return out.sort((a, b) => b.score - a.score);
}

// How many videos each topic gets so the whole feed is `videoShare` video (1/3 = 13 of 40):
// shared out in proportion to each topic's slots, largest remainders first, and moved
// to other topics when one hasn't got enough videos.
export function allocateVideos(topics, quota, total, videoShare) {
  const want = Math.round(total * videoShare);
  const avail = new Map(topics.map((t) => [t.id, Math.min(quota.get(t.id) || 0, t.items.filter((p) => p.video).length)]));
  const give = new Map(topics.map((t) => [t.id, 0]));
  const ideal = topics.map((t) => ({ id: t.id, x: (quota.get(t.id) || 0) * videoShare }));
  let left = want;
  for (const { id, x } of ideal) {
    const n = Math.min(Math.floor(x), avail.get(id), left);
    give.set(id, n);
    left -= n;
  }
  // Remainders, then any topic with videos to spare, until the budget is spent.
  const order = [...ideal].sort((a, b) => (b.x - Math.floor(b.x)) - (a.x - Math.floor(a.x)));
  let progress = true;
  while (left > 0 && progress) {
    progress = false;
    for (const { id } of order) {
      if (left > 0 && give.get(id) < avail.get(id)) { give.set(id, give.get(id) + 1); left--; progress = true; }
    }
  }
  return give;
}

export function selectPosts(topicBuckets, postCount, { videoShare = null } = {}) {
  const quota = allocateQuotas(topicBuckets, postCount);
  const active = topicBuckets.filter((t) => quota.get(t.id) > 0);
  const total = active.reduce((n, t) => n + quota.get(t.id), 0);
  const videos = videoShare === null ? null : allocateVideos(active, quota, total, videoShare);
  const lanes = active.map((t) => {
    const sorted = [...t.items].sort((a, b) => b.score - a.score);
    const items = videos ? pickMix(sorted, quota.get(t.id), videos.get(t.id)) : roundRobinBySource(sorted, quota.get(t.id));
    return { id: t.id, weight: items.length, items };
  });
  return interleave(lanes).slice(0, postCount);
}

/* ---------- main entry ---------- */

// exclude: ids of posts already served (see history.js). They are left out until a
// topic's feeds have nothing unseen, then used to fill the gap, flagged repeat: true.
export async function buildFeed({ interestsFile, log = console.error, images = true, now = Date.now(), random = Math.random, exclude = new Set(), postCount: postCountOverride } = {}) {
  const cfg = await loadInterests(interestsFile);
  if (postCountOverride > 0) cfg.postCount = Number(postCountOverride);
  const fetchFeed = makeFeedFetcher(log);
  const cutoff = now - cfg.maxAgeDays * 864e5;
  const seenUrl = new Set();
  const seenTitle = new Set();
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
        if (!r.ok) { sources.failed.push({ topic: topic.id, url: f.url, error: r.error }); continue; }
        sources.ok.push({ topic: topic.id, url: f.url, name: sourceName(f, r.parsed), items: r.parsed.items?.length || 0 });
        for (const raw of (r.parsed.items || []).slice(0, MAX_ITEMS_PER_FEED)) {
          let post;
          try { post = normaliseItem(raw, f, topic, r.parsed, now, cfg.mute, cfg.unmute, cfg.adverts); } catch { continue; }
          if (!post) continue;
          if (post.publishedAt && Date.parse(post.publishedAt) < cutoff) continue;
          items.push(post);
        }
      }
      return { id: topic.id, weight: topic.weight, items };
    }),
  );

  // Cross-topic dedupe, first topic wins (topic order in interests.json is priority order).
  for (const b of buckets) {
    b.items = b.items.filter((p) => {
      const u = p.id; // hash of the canonical URL
      const t = titleKey(p.title);
      if (seenUrl.has(u) || seenTitle.has(t)) return false;
      seenUrl.add(u);
      seenTitle.add(t);
      return true;
    });
  }

  // Unseen posts first; previously served ones only fill whatever is left.
  const asRepeat = (p) => ({ ...p, repeat: true });
  const unseen = buckets.map((b) => ({ ...b, items: b.items.filter((p) => !exclude.has(p.id)) }));
  const seen = buckets.map((b) => ({ ...b, items: b.items.filter((p) => exclude.has(p.id)) }));
  const notWild = (b) => b.id !== wild?.id;
  const pickOpts = { videoShare: cfg.videoShare };
  let posts = selectPosts(unseen.filter(notWild), cfg.postCount, pickOpts);
  if (posts.length < cfg.postCount) {
    posts.push(...selectPosts(seen.filter(notWild), cfg.postCount - posts.length, pickOpts).map(asRepeat));
  }
  const postCount = posts.length;
  const repeats = posts.filter((p) => p.repeat).length;
  const wildBucket = wild && (unseen.find((b) => b.id === wild.id)?.items.length
    ? unseen.find((b) => b.id === wild.id)
    : { ...seen.find((b) => b.id === wild.id), items: (seen.find((b) => b.id === wild.id)?.items || []).map(asRepeat) });

  // Extras ride along on top of the 40: a wildcard post or two, and a card per configured app.
  // They land past the first couple of posts, never at the very top.
  const slot = () => Math.min(posts.length, 2 + Math.floor(random() * Math.max(1, Math.min(posts.length - 1, 10))));
  if (wildBucket?.items.length) {
    const between = wild.between.map((id) => cfg.topics.find((t) => t.id === id).name);
    const extras = roundRobinBySource([...wildBucket.items].sort((a, b) => b.score - a.score), cfg.wildcards.slots);
    for (const p of extras) posts.splice(slot(), 0, { ...p, wildcard: { between, why: wild.why } });
  }
  for (const card of cfg.cards) {
    const msg = card.messages.length ? pick(card.messages, random) : { title: card.name, text: '' };
    posts.splice(slot(), 0, {
      id: `card-${card.id}`, kind: 'card', topic: null, source: card.name, title: msg.title, summary: msg.text || '',
      url: card.url, emoji: card.emoji, gradient: card.gradient, cta: card.cta, image: null, author: null, audio: null, publishedAt: null, score: 0,
    });
  }

  if (images) posts = await enrichImages(posts, { log });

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
