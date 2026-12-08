import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { enrichImages, searchImage, salientWords, extractOgImage } from '../src/images.js';
import { buildFeed } from '../src/feed.js';
import { startMockFeeds } from './mock-feeds.js';

// A stand-in for the Wikipedia API (formatversion=2 shape), counting its calls.
async function startMockWiki({ objectPages = false } = {}) {
  const calls = [];
  const page = (title, i, file = `${title.replace(/\W+/g, '_')}.jpg`) => ({
    pageid: 1000 + i, ns: 0, title, index: i + 1, pageimage: file,
    thumbnail: { source: `https://upload.wikimedia.test/thumb/${file}/1080px-${file}`, width: 1080, height: 720 },
  });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push(Object.fromEntries(u.searchParams));
    let pages = [];
    if (u.searchParams.get('generator') === 'search') {
      const q = u.searchParams.get('gsrsearch');
      pages = [
        // A logo-ish diagram first (SVG render), then an off-topic page, then a good one.
        { ...page('Navier–Stokes equations', 0), thumbnail: { source: 'https://upload.wikimedia.test/thumb/a/b/Eq.svg/1080px-Eq.svg.png', width: 1080 } },
        page('Unrelated Village', 1),
        page(q.split(' ').slice(0, 2).map((w) => w[0].toUpperCase() + w.slice(1)).join(' '), 2),
      ];
      if (/nothing/.test(q)) pages = [page('Unrelated Village', 0)];
    } else if (u.searchParams.get('titles')) {
      pages = u.searchParams.get('titles').split('|').map((t, i) => page(t, i));
      pages.push({ pageid: 9, ns: 0, title: 'No Picture Here' });
    }
    if (objectPages) pages = Object.fromEntries(pages.map((p) => [p.pageid, p]));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ batchcomplete: true, query: { pages } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { api: `http://127.0.0.1:${server.address().port}/w/api.php`, calls, close: () => new Promise((r) => server.close(r)) };
}

test('salientWords drops stopwords, numbers and accents', () => {
  assert.deepEqual(salientWords('The 5 best ways to build a Fuzz pedal — Café review'), ['ways', 'build', 'fuzz', 'pedal', 'cafe']);
});

test('extractOgImage handles unquoted attributes and rejects non-http schemes', () => {
  assert.equal(extractOgImage('<meta property=og:image content=https://cdn.test/a.jpg?x=1&amp;y=2>', 'https://s.test/'), 'https://cdn.test/a.jpg?x=1&y=2');
  assert.equal(extractOgImage('<meta property="og:image" content="javascript:alert(1)">', 'https://s.test/'), null);
});

for (const objectPages of [false, true]) {
  test(`searchImage keeps only relevant, non-diagram hits (pages as ${objectPages ? 'object' : 'array'})`, async () => {
    const wiki = await startMockWiki({ objectPages });
    try {
      const hit = await searchImage('Building a fuzz pedal from scratch', { api: wiki.api });
      assert.equal(hit.credit.label, 'Building Fuzz');
      assert.match(hit.image, /^https:\/\/upload\.wikimedia\.test\/.*Building_Fuzz/);
      assert.match(hit.credit.url, /\/wiki\/File:Building_Fuzz\.jpg$/);
      assert.equal(await searchImage('nothing matches here', { api: wiki.api }), null, 'off-topic results are rejected');
      assert.equal(wiki.calls[0].pilicense, 'free', 'only freely licensed pictures');
    } finally {
      await wiki.close();
    }
  });
}

test('enrichImages gives every post a picture, a fallback for the rest, and caches lookups', async () => {
  const wiki = await startMockWiki();
  const cacheFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'finsta-img-')), 'images.json');
  const mk = () => [
    { id: 'p1', topic: 'guitar', title: 'Building a fuzz pedal from scratch', url: 'https://arxiv.org/abs/1' },
    { id: 'p2', topic: 'guitar', title: 'nothing matches here', url: 'https://arxiv.org/abs/2' },
    { id: 'p3', topic: 'guitar', title: 'Has its own picture', url: 'https://arxiv.org/abs/3', image: 'https://site.test/own.jpg' },
    { id: 'v1', topic: 'guitar', title: 'A video', url: 'https://arxiv.org/abs/4', image: 'https://i.ytimg.com/vi/x/hqdefault.jpg', video: { youtube: 'x' } },
    { id: 'card-x', kind: 'card', title: 'Practice', url: 'https://example.test/' },
  ];
  const topics = [{ id: 'guitar', imageQueries: ['Effects unit', 'Fuzzbox', 'Guitar amplifier'] }];
  try {
    const posts = await enrichImages(mk(), { topics, cacheFile, wikiApi: wiki.api });
    const [p1, p2, p3, v1, card] = posts;
    assert.match(p1.image, /Building_Fuzz/, 'title search wins when it is relevant');
    assert.match(p2.image, /Effects_unit|Fuzzbox|Guitar_amplifier/, 'topic pool fills the rest');
    assert.ok(p2.imageCredit?.url, 'with a credit');
    assert.equal(p3.image, 'https://site.test/own.jpg', 'an own picture is kept');
    assert.match(p3.imageFallback.image, /Effects_unit|Fuzzbox|Guitar_amplifier/, 'and backed up');
    assert.notEqual(p3.imageFallback.image, p2.image, 'pool pictures rotate rather than repeat');
    assert.equal(v1.imageFallback, undefined, 'videos keep their thumbnail');
    assert.equal(card.image, undefined, 'cards are left alone');

    const before = wiki.calls.length;
    const again = await enrichImages(mk(), { topics, cacheFile, wikiApi: wiki.api });
    assert.equal(wiki.calls.length, before, 'second build is served from the cache');
    assert.equal(again[0].image, p1.image);
  } finally {
    await wiki.close();
  }
});

test('enrichImages fails soft when Wikipedia is unreachable', async () => {
  const posts = [{ id: 'p1', topic: 'guitar', title: 'Fuzz pedal', url: 'https://arxiv.org/abs/1' }];
  await enrichImages(posts, { topics: [{ id: 'guitar', imageQueries: ['Fuzzbox'] }], wikiApi: 'http://127.0.0.1:9/w/api.php' });
  assert.equal(posts[0].image, undefined);
});

test('every post in a mock build ends up with a picture', async () => {
  const mock = await startMockFeeds();
  const wiki = await startMockWiki();
  try {
    const feed = await buildFeed({ interestsFile: mock.interestsFile, log: () => {}, random: () => 0.42, wikiApi: wiki.api });
    const bare = feed.posts.filter((p) => !p.kind && !p.image);
    assert.deepEqual(bare.map((p) => p.title), [], 'posts without a picture');
  } finally {
    await wiki.close();
    await mock.close();
  }
});

test('relevantHit rejects look-alike pages and prefers the fuller match', async () => {
  const { relevantHit, searchTerms } = await import('../src/images.js');
  assert.equal(relevantHit('Building a better solder fume extractor', 'Better Call Saul'), 0);
  assert.equal(relevantHit('Self-Verifying Reasoning Agents via Latent Program Synthesis', 'Agents of S.H.I.E.L.D.'), 0);
  assert.equal(relevantHit('Formalising an Erdős problem in Lean', 'Lean (proof assistant)'), 0, 'ambiguous senses are skipped');
  assert.ok(relevantHit('Self-Verifying Reasoning Agents via Latent Program Synthesis', 'Program synthesis') > 0);
  assert.ok(relevantHit('Running a coding agent on a Raspberry Pi 5', 'Raspberry Pi') > relevantHit('Running a coding agent on a Raspberry Pi 5', 'Raspberry'));
  assert.ok(relevantHit('Three new fuzz pedals', 'Fuzz pedal') > 0, 'plurals fold');
  const terms = searchTerms('What an AI-assisted proof would mean for the Navier–Stokes problem');
  assert.equal(terms.length, 4, 'a short query');
  assert.ok(terms.includes('navier') && terms.includes('stokes'), 'names come first');
});

test('a small feed thumbnail is upgraded to the Open Graph picture and kept as the fallback', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><head><meta property="og:image" content="/big.jpg"></head><body>…</body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const posts = [{ id: 'w', topic: 't', title: 'x', url: `${base}/story`, image: `${base}/thumb-150.jpg`, imageWeak: true }];
    await enrichImages(posts, { wiki: false });
    assert.equal(posts[0].image, `${base}/big.jpg`);
    assert.equal(posts[0].imageFallback.image, `${base}/thumb-150.jpg`);
    assert.equal(posts[0].imageWeak, undefined);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
