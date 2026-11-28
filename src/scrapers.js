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

export const scrapers = {
  'anthropic-news': anthropicNews,
  'claude-release-notes': claudeReleaseNotes,
};
