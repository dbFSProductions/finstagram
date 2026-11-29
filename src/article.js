// Reader view: fetches an article page and reduces it to its readable body
// with Mozilla's Readability, so a post can be read in-app without the
// source site's cookie wall, ad slots and navigation chrome.

import fs from 'node:fs/promises';
import path from 'node:path';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';

const PAGE_TIMEOUT_MS = 12000;
const MAX_BYTES = 3 * 1024 * 1024;
const MIN_TEXT_LENGTH = 400;
// A browser-like UA: several publishers serve a stub (or a 403) to anything that isn't one.
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';

async function readPage(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'accept-language': 'en' },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!/html/i.test(res.headers.get('content-type') || '')) throw new Error('not an HTML page');
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < MAX_BYTES) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  return { html: Buffer.concat(chunks).toString('utf8'), finalUrl: res.url || url };
}

// Readability's own "unlikely candidate" list knows gdpr/banner/popup but not
// cookie/consent, and a consent wall that sits next to the article often
// survives as a sibling paragraph. Drop those containers up front.
const CONSENT_RE = /cookie|consent|gdpr/i;

// Ad slots, sponsor boxes, affiliate price widgets ("hawk" is the one on Guitar World,
// MusicRadar and Tom's Hardware), newsletter pitches and recommendation strips. Matched as
// whole class/id words, so "masthead" or "header" never count as "ad".
const AD_WORDS = new Set(['ad', 'ads', 'adv', 'advert', 'adverts', 'advertisement', 'advertising', 'adslot', 'adunit', 'adsense', 'dfp', 'gpt',
  'sponsor', 'sponsored', 'sponsorship', 'promo', 'promoted', 'affiliate', 'commerce', 'hawk', 'skimlinks', 'outbrain', 'taboola', 'revcontent',
  'newsletter', 'subscribe', 'paywall', 'recirc', 'recommended', 'related']);
// Paragraphs that are only a label or a sales line.
const AD_TEXT_RE = /^(advertisement|advertising|sponsored( content)?|ad|story continues below( advertisement)?|continue reading below|scroll to continue( with content)?|article continues below|(view|check|see) (the )?(deal|price)s?( at .*)?|shop now.*|buy (it )?now.*)$/i;

function isAdContainer(el) {
  const words = `${el.getAttribute('id') || ''} ${el.getAttribute('class') || ''} ${el.getAttribute('data-component') || ''}`.toLowerCase().split(/[^a-z0-9]+/);
  if (!words.some((w) => AD_WORDS.has(w))) return false;
  // Never throw away the article itself: a container holding the story is not an ad, whatever it's called.
  return !el.querySelector('article') && el.querySelectorAll('p').length < 4;
}

export function extractArticle(html, url) {
  const { document } = parseHTML(html);
  for (const el of document.querySelectorAll('[id], [class]')) {
    if (el === document.body || el === document.documentElement || !el.isConnected) continue;
    const ident = `${el.getAttribute('id') || ''} ${el.getAttribute('class') || ''}`;
    if (CONSENT_RE.test(ident) || isAdContainer(el)) el.remove();
  }
  for (const el of document.querySelectorAll('p, div, span, aside, figure')) {
    if (el.isConnected && !el.querySelector('img, p') && AD_TEXT_RE.test(el.textContent.replace(/\s+/g, ' ').trim())) el.remove();
  }
  for (const el of document.querySelectorAll('a[href*="amzn.to"], a[href*="amazon.com/dp"], a[href*="go.skimresources"], a[href*="howl.me"], a[href*="avantlink"]')) {
    // An affiliate "buy" button on its own line goes; a link inside a sentence stays.
    const p = el.closest('p, div, li');
    if (p && p.textContent.trim() === el.textContent.trim()) p.remove();
  }
  let parsed;
  try { parsed = new Readability(document).parse(); } catch { return null; }
  if (!parsed?.content || (parsed.length || 0) < MIN_TEXT_LENGTH) return null;
  return {
    url,
    title: parsed.title || null,
    byline: parsed.byline || null,
    siteName: parsed.siteName || null,
    publishedTime: parsed.publishedTime || null,
    excerpt: parsed.excerpt || null,
    length: parsed.length,
    lang: parsed.lang || null,
    content: parsed.content,
  };
}

export async function fetchArticle(url) {
  const { html, finalUrl } = await readPage(url);
  const article = extractArticle(html, finalUrl);
  if (!article) throw new Error('no readable article found');
  return article;
}

// Static builds have no server to extract on demand, so capture every post's
// article at build time as <dir>/<post id>.json. Best effort: a page that
// can't be read is skipped and the app falls back to the original link.
//
// With a `store` (a folder kept between builds), articles captured by earlier
// builds are kept for `keepDays` and published too, so a post the phone still
// shows from an older feed, or one that's saved or liked, still opens.
export async function prefetchArticles(posts, dir, { log = () => {}, concurrency = 6, store = null, keepDays = 30 } = {}) {
  const target = store || dir;
  await fs.mkdir(target, { recursive: true });
  const have = new Set(store ? (await fs.readdir(target)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : []);
  // Videos play in place: no article to capture.
  const todo = posts.filter((p) => !p.kind && !p.video && /^https?:\/\//.test(p.url) && !have.has(p.id));
  if (!store) {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
  }
  log(`Capturing articles for ${todo.length} posts${have.size ? ` (${have.size} kept from earlier builds)` : ''}…`);
  let idx = 0;
  let captured = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
      while (idx < todo.length) {
        const post = todo[idx++];
        try {
          const article = await fetchArticle(post.url);
          await fs.writeFile(path.join(target, `${post.id}.json`), JSON.stringify(article));
          captured++;
        } catch (err) {
          log(`  ✗ ${post.url} — ${err.message}`);
        }
      }
    }),
  );
  log(`  captured ${captured}/${todo.length}`);
  if (store) {
    // Touch the ones still in this feed so they count from now, drop anything older than keepDays, publish the rest.
    const current = new Set(posts.map((p) => p.id));
    const cutoff = Date.now() - keepDays * 864e5;
    const now = new Date();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    let published = 0;
    for (const f of await fs.readdir(store)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(store, f);
      if (current.has(f.slice(0, -5))) await fs.utimes(file, now, now);
      else if ((await fs.stat(file)).mtimeMs < cutoff) { await fs.rm(file, { force: true }); continue; }
      await fs.copyFile(file, path.join(dir, f));
      published++;
    }
    log(`  ${published} articles published (this build and the last ${keepDays} days)`);
  }
  return captured;
}
