import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scrapers } from '../src/scrapers.js';
import { buildFeed } from '../src/feed.js';

// Trimmed copies of the markup the real pages use. Sample content only.
const row = (href, title, desc, cat, date) => `<li data-listing-row="x"><div><a href="${href}"><span><h3 class="font-medium">${title}</h3></span></a></div>
<div><a tabindex="-1" href="${href}"><p>${desc}</p></a></div>${cat ? `<div><a href="/news/${cat.toLowerCase()}">${cat}</a></div>` : ''}<div><time>${date}</time></div></li>`;
const day = (d) => new Date(Date.now() - d * 864e5);
const short = (d) => day(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const long = (d) => day(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const slugDate = (d) => long(d).toLowerCase().replace(/,/g, '').replace(/ /g, '-');

const NEWS = `<ul>
${row('/claude-sample-9', 'Introducing Claude Sample 9', 'Our newest sample model.', 'Announcements', short(1))}
${row('/news/sample-offering', 'Sample Co prices initial public offering', 'Today Sample Co priced its initial public offering.', '', short(2))}
${row('/news/sample-office', 'Sample Co opens an office', 'A new office.', 'Announcements', short(3))}
</ul>`;

const NOTES = `<h2>Release notes</h2>
<h3 id="${slugDate(1)}">${long(1)}</h3>
<ul><li id="sample-model">We’ve launched Claude Sample 9 (<code>claude-sample-9</code>), built for samples. It is <a href="/x">great</a><span id="h1">Preview with links to the API reference available</span>.</li>
<li>A follow-on line with no anchor.</li>
<li id="sample-fix">A fix is live for an undercount in a sample endpoint.</li></ul>
<h3 id="${slugDate(4)}">${long(4)}</h3>
<ul><li id="sample-beta">We’ve launched sample webhooks in beta.</li></ul>`;

test('anthropic-news reads title, link, date, description and category', () => {
  const feed = scrapers['anthropic-news'](NEWS, 'https://www.anthropic.test/news');
  assert.equal(feed.items.length, 3);
  const [a, b] = feed.items;
  assert.equal(a.title, 'Introducing Claude Sample 9');
  assert.equal(a.link, 'https://www.anthropic.test/claude-sample-9');
  assert.equal(a.contentSnippet, 'Our newest sample model.');
  assert.deepEqual(a.categories, ['Announcements']);
  assert.equal(a.isoDate.slice(0, 10), day(1).toISOString().slice(0, 10));
  assert.deepEqual(b.categories, []);
});

test('claude-release-notes makes one post per anchored line, linked to that line', () => {
  const feed = scrapers['claude-release-notes'](NOTES, 'https://docs.claude.test/en/release-notes/overview');
  assert.deepEqual(feed.items.map((i) => i.link.split('#')[1]), ['sample-model', 'sample-fix', 'sample-beta']);
  assert.equal(feed.items[0].title, 'We’ve launched Claude Sample 9 (claude-sample-9), built for samples.');
  assert.ok(!feed.items[0].contentSnippet.includes('Preview with links'), 'hover-card text removed');
  assert.equal(feed.items[2].isoDate.slice(0, 10), day(4).toISOString().slice(0, 10));
});

test('official scraped feeds flow through include/exclude, keep their anchors and are tagged official', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url.startsWith('/news') ? NEWS : NOTES);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'finsta-'));
  const interestsFile = path.join(dir, 'interests.json');
  await fs.writeFile(interestsFile, JSON.stringify({
    topics: [{ id: 'ai', name: 'AI', feeds: [
      { url: `${base}/news`, name: 'Sample Co', format: 'anthropic-news', official: true, include: ['Introducing', 'launch', 'Claude'], exclude: ['public offering'] },
      { url: `${base}/notes`, name: 'Release notes', format: 'claude-release-notes', official: true, include: ['launched'] },
    ] }],
  }));
  try {
    const feed = await buildFeed({ interestsFile, images: false, log: () => {}, postCount: 10 });
    const titles = feed.posts.map((p) => p.title).sort();
    assert.deepEqual(titles, ['Introducing Claude Sample 9', 'We’ve launched Claude Sample 9 (claude-sample-9), built for samples.', 'We’ve launched sample webhooks in beta.']);
    assert.ok(feed.posts.every((p) => p.official === true));
    assert.equal(new Set(feed.posts.map((p) => p.id)).size, feed.posts.length, 'anchors give distinct ids');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('an unknown format is a clear config error', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'finsta-'));
  const interestsFile = path.join(dir, 'interests.json');
  await fs.writeFile(interestsFile, JSON.stringify({ topics: [{ id: 'ai', name: 'AI', feeds: [{ url: 'https://x.test/', format: 'nope' }] }] }));
  await assert.rejects(buildFeed({ interestsFile, images: false, log: () => {} }), /Unknown feed format "nope"/);
});
