// Readers for official pages that publish news but no RSS feed.
// Each returns the same shape rss-parser does ({ title, link, items: [{ title, link, isoDate, contentSnippet, categories }] }),
// so the rest of the engine treats them like any other feed. A feed opts in with "format": "<name>" in interests.json.
import { parseHTML } from 'linkedom';

const text = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();
const abs = (href, base) => { try { return new URL(href, base).toString(); } catch { return null; } };
// "Nov 20, 2026" or "November 20, 2026", read as a UTC date so the build machine's time zone doesn't matter.
const utcDate = (s) => { const t = Date.parse(`${s} 12:00 UTC`); return Number.isNaN(t) ? null : new Date(t).toISOString(); };
const firstSentence = (s, max = 160) => {
  const m = s.match(/^(.{20,}?[.!?])(\s|$)/);
  const out = m ? m[1] : s;
  return out.length > max ? `${out.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : out;
};

// anthropic.com/news: a list of rows, each with a title (h3), a one-line description, a category link and a date.
function anthropicNews(html, url) {
  const { document } = parseHTML(html);
  const items = [];
  for (const row of document.querySelectorAll('[data-listing-row]')) {
    const h3 = row.querySelector('h3');
    const titleLink = h3?.closest('a');
    const title = text(h3);
    const link = titleLink && abs(titleLink.getAttribute('href'), url);
    if (!title || !link) continue;
    // The category is the short link that isn't the title or the description.
    const category = [...row.querySelectorAll('a[href^="/news/"]')].filter((a) => !a.querySelector('h3, p')).map(text).find(Boolean);
    items.push({
      title,
      link,
      isoDate: utcDate(text(row.querySelector('time'))),
      contentSnippet: text(row.querySelector('p')),
      categories: category ? [category] : [],
    });
  }
  return { title: 'Anthropic', link: url, items };
}

// docs.claude.com release notes: an h3 per date, then a list. Every announcement that has its own
// anchor (li[id]) becomes one post, linked straight to that line of the page.
function claudeReleaseNotes(html, url) {
  const { document } = parseHTML(html);
  const items = [];
  for (const h3 of document.querySelectorAll('h3[id]')) {
    const isoDate = utcDate(text(h3));
    if (!isoDate) continue;
    let el = h3.nextElementSibling;
    while (el && el.tagName !== 'H3' && el.tagName !== 'H2') {
      for (const li of el.matches?.('ul, ol') ? el.querySelectorAll(':scope > li[id]') : []) {
        // Drop the hover-card helper text the docs site puts inside API reference links.
        for (const s of li.querySelectorAll('span[id]')) s.remove();
        const body = text(li);
        if (!body) continue;
        items.push({ title: firstSentence(body), link: `${url.replace(/#.*$/, '')}#${li.id}`, isoDate, contentSnippet: body });
      }
      el = el.nextElementSibling;
    }
  }
  return { title: 'Claude Platform release notes', link: url, items };
}

export const youtubeFeedUrl = (channelId) => `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;

// The video id in any YouTube link (watch, youtu.be, embed, shorts, live), or null.
export function youtubeId(link = '') {
  try {
    const u = new URL(link);
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    if (host === 'youtu.be') return /^[\w-]{11}$/.test(u.pathname.slice(1)) ? u.pathname.slice(1) : null;
    if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
    const id = u.searchParams.get('v') || u.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]{11})/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// The channel id on a youtube.com/@handle page. The canonical link and the page's metadata
// both carry it; anything else on the page (recommended channels) is ignored.
export function youtubeChannelId(html) {
  const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)
    || html.match(/<meta itemprop="(?:identifier|channelId)" content="(UC[\w-]{22})"/)
    || html.match(/"externalId":"(UC[\w-]{22})"/);
  return m ? m[1] : null;
}

// youtube.com/@handle → the channel's own video feed (Atom), parsed like any other feed.
async function youtubeChannel(html, url, { fetchText, parseFeed }) {
  const id = youtubeChannelId(html);
  if (!id) throw new Error('no channel id on that page (check the @handle)');
  const feed = await parseFeed(await fetchText(new URL(`/feeds/videos.xml?channel_id=${id}`, url).toString()));
  return { ...feed, link: feed.link || url };
}

export const scrapers = {
  'anthropic-news': anthropicNews,
  'claude-release-notes': claudeReleaseNotes,
  youtube: youtubeChannel,
};
