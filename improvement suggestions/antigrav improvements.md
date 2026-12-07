# Improvement Suggestions for Finstagram

A prioritized review of bugs, feed/reader reliability issues, UX/PWA polish, and testing gaps observed across the Finstagram codebase.

---

## 1. Concrete Bugs to Fix First

### 1.1 Podcast `more` button crash & unreachable audio player
* **Where:** [`public/app.js`](../public/app.js#L340-L343), [`public/app.js`](../public/app.js#L691-L696)
* **Issue:**
  * In the `expand` click handler, `el.remove()` is called **before** `el.closest('.post-body')`. Once `el` is detached from the DOM, `closest()` returns `null`, throwing a `TypeError` for any post with `p.audio`.
  * In `renderPost()`, `<audio>` only renders when `expanded` is true, while the `more` button only renders when `p.summary.length > 110`. Podcasts with short or empty summaries never display a toggle, making the audio player unreachable.
* **Fix:** Capture `const body = el.closest('.post-body')` before removing `el`, and render an explicit listen/audio toggle (or render `<audio controls preload="none">` directly) whenever `p.audio` is present regardless of summary length.

### 1.2 Cross-topic deduplication starves shared feeds and wildcards
* **Where:** [`src/feed.js`](../src/feed.js#L409-L442), [`interests.json`](../interests.json#L1895-L1938)
* **Issue:** `buildFeed()` appends the selected wildcard after `cfg.topics` and deduplicates across **all candidate items** in priority order before selection quotas run:
  * `wild-heritage-menswear` uses only feeds that already appear unfiltered in `menswear-tailored` (`permanentstyle.com`, `dieworkwear.com`, `putthison.com`), so 100% of its items are claimed by `menswear-tailored` and removed before selection—meaning `wild-heritage-menswear` always produces 0 posts.
  * `wild-silk-road` (sharing `historytoday.com` unfiltered and `worldhistory.org` with `history`) and `wild-slow-living` (sharing `zenhabits.net` unfiltered with `productivity`) suffer the same starvation.
  * Likewise, `ai` pulls `https://deepmind.google/blog/rss.xml` unfiltered ahead of `big-problems` ([`interests.json`](../interests.json#L368-L382)), so `ai`'s 40-item candidate bucket removes DeepMind math/AlphaProof posts from `big-problems` even when `ai` does not select them for its own slots.
* **Fix:** Deduplicate against **already-selected** posts during selection rather than across entire candidate buckets upfront, or prioritize narrow/filtered topics and the wildcard ahead of broad unfiltered pools.

### 1.3 Non-Latin post titles collapse to `""` during deduplication
* **Where:** [`src/feed.js`](../src/feed.js#L198-L200), [`src/feed.js`](../src/feed.js#L436-L439)
* **Issue:** `titleKey()` uses `.replace(/[^a-z0-9]+/g, ' ')`. Any title written purely in non-ASCII characters (such as Chinese characters in `china` or `wild-hanzi`) reduces to `""`, causing every subsequent non-ASCII-titled item to match `seenTitle.has("")` and get dropped as a duplicate.
* **Fix:** Replace non-letter/number sequences with Unicode-aware classes: `/[^\p{L}\p{N}]+/gu`.

### 1.4 Liked posts vanish after a refresh while IDs leak in `localStorage`
* **Where:** [`public/app.js`](../public/app.js#L40), [`public/app.js`](../public/app.js#L375-L378), [`public/app.js`](../public/app.js#L434-L437)
* **Issue:** Unlike `state.saved` (which persists full post snapshots), `state.likes` stores only post IDs in `finsta.likes`, and `renderCollection('liked')` filters `state.feed.posts`. Because each refresh replaces all 40 posts, liked posts disappear from the Liked tab on the next refresh while orphaned IDs stay in `localStorage` indefinitely.
* **Fix:** Persist lightweight post objects for liked posts just like `saved` (or unify saved/liked post storage and prune stale IDs).

### 1.5 Saved posts fail in Reader view after rotation or static rebuilds
* **Where:** [`server.js`](../server.js#L91-L98), [`src/article.js`](../src/article.js#L76), [`public/app.js`](../public/app.js#L601-L611)
* **Issue:**
  * On static builds, `prefetchArticles()` calls `fs.rm(dir, { recursive: true, force: true })` every build, wiping `public/articles/<id>.json` for previously saved posts so opening them from Saved fails.
  * On the live server, `allowedArticleUrl()` falls back to matching `hostOf(s.url)` against feed URLs (`cached.sources.ok`) after a saved post rotates out of `cached.posts`. Feeds whose RSS host differs from their article host (`rss.arxiv.org` vs `arxiv.org`, `feeds.feedburner.com`, `3quarksdaily.com`, etc.) return `404 Not a post in this feed`.
* **Fix:** Cache the extracted article JSON client-side (Cache API or IndexedDB) when a user bookmarks a post, and allow previously served post URLs (e.g. via `history.json` or stored article host allowlist) on the server.

### 1.6 Other UI & Server Bugs
* **Active Search icon fills solid:** [`public/style.css`](../public/style.css#L459-L460) defines `.tab.active.no-fill svg`, but [`public/index.html`](../public/index.html#L33) does not add `no-fill` to the Search tab, filling the magnifying glass circle solid when selected.
* **Broken-image fallback strips video play button & badges:** The global `error` listener in [`public/app.js`](../public/app.js#L737-L745) replaces `.post-media`'s `innerHTML` with `renderCard(...) + big-heart`, wiping out `.play` and `.badge` (`▶ Video`, `🎧 Podcast`, `🎲 Wildcard`, `↺ Seen before`).
* **Double-tap timer cross-talk:** [`onMediaClick()`](../public/app.js#L646-L656) only clears `tapTimer` when `lastTapId === p.id`. Tapping two different posts within 260ms leaves the first timer running and opens the wrong post.
* **Empty rebuild overwrites healthy disk cache:** [`rebuild()`](../server.js#L42) checks `feed.posts.length || !cached`, which is truthy even when `postCount === 0` and only a practice card (`kind: 'card'`) is present. Check `feed.postCount > 0 || !cached` (matching [`scripts/build.js`](../scripts/build.js#L23)).
* **Silent fallback from live API to static `feed.json`:** [`loadFeed()`](../public/app.js#L115-L136) iterates `['api/feed', 'feed.json']`. If `/api/feed` fails transiently while an older `public/feed.json` exists on disk, `state.feedSource` silently flips to `'static'`. Adding an `AbortController` would also prevent concurrent refresh calls from racing.
* **Invalid `timeAgo()` output & unsafe image/audio URL checks:**
  * [`timeAgo()`](../public/app.js#L69-L77) returns `'NaNw'` if `Date.parse(iso)` is `NaN`.
  * [`extractOgImage()`](../src/images.js#L43) and `audio` extraction in [`normaliseItem()`](../src/feed.js#L284) do not enforce `/^https?:\/\//i`.

---

## 2. Feed Engine, Scraping & Reader Reliability

### 2.1 Separate "built" from "actually seen" in history tracking
* **Where:** [`server.js`](../server.js#L46), [`server.js`](../server.js#L58-L61), [`src/history.js`](../src/history.js#L23-L35), [`.github/workflows/pages.yml`](../.github/workflows/pages.yml#L6-L7)
* **Issue:** Every 30-minute background rebuild on the server (and every 2-hour cron build on GitHub Pages) records all 40 posts in `.cache/history.json` immediately upon build—even if the user only read 5 posts or never opened the app during that cycle.
* **Suggestion:** Record posts as seen when explicitly refreshed or actually viewed in the client (e.g., via a lightweight `/api/seen` beacon), and sort `repeat: true` backfill items by **oldest served timestamp** so the most recently shown items don't immediately reappear when a feed runs dry.

### 2.2 Conditional HTTP (`ETag` / `Last-Modified`) & YouTube `@handle` caching
* **Where:** [`src/feed.js`](../src/feed.js#L93-L106), [`src/scrapers.js`](../src/scrapers.js#L88-L93)
* **Issue:** Every build unconditionally re-downloads ~100+ feeds plus ~14 full YouTube channel HTML pages just to extract `UC...` channel IDs, taking 15–30 seconds and risking rate limits.
* **Suggestion:** Cache `handle → channelId` mappings and feed `ETag` / `Last-Modified` + parsed payloads in `.cache/` to skip unchanged feeds.

### 2.3 Flag zero-item scraper regressions & surface exact broken feeds
* **Where:** [`src/feed.js`](../src/feed.js#L419), [`src/scrapers.js`](../src/scrapers.js#L17-L60), [`public/app.js`](../public/app.js#L418-L421)
* **Issue:** If `anthropic-news` or `claude-release-notes` breaks due to upstream HTML changes and returns `0` items with HTTP 200, `sources.ok` still marks it green. Also, in `#me` → `Sources`, failed sources only display `host(s.url) — error`, making multiple feeds on the same host (such as `hackaday.com`) indistinguishable.
* **Suggestion:** Flag `items === 0` feeds (especially custom `format` scrapers) with a warning badge, and display `s.name` (and topic or path) for failed feeds.

### 2.4 Improve HTML image, OG image, entity, and Reader extraction
* **Multi-image scan in RSS entries:** [`firstImageFromHtml()`](../src/feed.js#L207-L215) only checks the *first* `<img>` tag (`match` instead of `matchAll`), giving up if the first tag is a tiny icon or matches `BAD_IMAGE`.
* **OG image parsing & early stream stop:** [`extractOgImage()`](../src/images.js#L32-L44) does not decode HTML entities (e.g. `&amp;` in signed CDN URLs) or handle unquoted attributes, and [`readHead()`](../src/images.js#L12-L30) keeps reading up to 200KB even after `</head>` is received.
* **HTML entities & code point bounds:** [`stripHtml()`](../src/feed.js#L143-L165) decodes only 13 named entities (leaving `&eacute;`, `&ccedil;`, `&ntilde;`, etc. raw in Romance-language/Catalan/philosophy posts) and calls `String.fromCodePoint()` without guarding `<= 0x10FFFF`.
* **Lazy-loaded images in Reader mode:** [`extractArticle()`](../src/article.js#L42-L62) passes raw `<img>` tags straight to Readability; promoting `data-src` / `data-lazy-src` onto `src` beforehand prevents broken images on sites that put placeholder blanks in `src`.

---

## 3. UX, PWA & Architecture Enhancements

### 3.1 Preserve Home scroll position and playing media across tabs
* **Where:** [`public/app.js`](../public/app.js#L718-L726)
* **Suggestion:** Every tab switch calls `render()` and `window.scrollTo({ top: 0 })`, losing your place in the 40 posts, collapsing expanded summaries, and destroying active YouTube `<iframe>` players. Saving scroll offsets per view (or keeping `#home` mounted while hidden when `generatedAt` hasn't changed) makes switching to Search or Saved seamless.

### 3.2 Catch-up progress & desktop keyboard/accessibility polish
* **Where:** [`public/app.js`](../public/app.js#L568-L626), [`public/index.html`](../public/index.html#L8)
* **Suggestions:**
  * Show subtle catch-up progress (e.g., `12 / 40` read indicator or "Jump to where you left off" persisted per `generatedAt`).
  * In the Reader modal (`#reader`), trap Tab focus, set `inert` / `aria-hidden="true"` on `#app`, and restore focus to the triggering element on close.
  * Add optional keyboard shortcuts on desktop (`j`/`k` between posts, `/` for Search).
  * Update `apple-mobile-web-app-status-bar-style` or dark-mode status bar presentation in [`public/index.html`](../public/index.html#L8) and consider self-hosting or graceful fallback for the `Grand Hotel` font for offline launches.

### 3.3 True offline PWA support & LAN-safe update checks
* **Where:** [`public/app.js`](../public/app.js#L210-L232), [`scripts/build.js`](../scripts/build.js#L20)
* **Suggestions:**
  * Add a lightweight Service Worker (cache-first for app shell assets, network-first with cache fallback for `feed.json` and `articles/*.json`) plus a `localStorage` fallback of the last good feed so the Home Screen PWA works offline.
  * Currently `runningAppVersion()` only hashes `app.js` (missing `style.css` or `index.html` edits) and silently skips via `crypto.subtle` on plain HTTP LAN URLs (`http://<mac>.local:3040`). Hashing `(app.js + style.css + index.html)` at build time and checking an embedded version string works over both HTTPS and plain HTTP LAN.

### 3.4 Lightweight in-app feed & topic controls
* **Where:** [`public/app.js`](../public/app.js#L397-L424)
* **Suggestion:** Allow client-side "Mute this source" / temporary topic hiding in `#me` (and optionally a local API endpoint on the Node server to toggle or reweight topics in `interests.json` without manual JSON edits).

---

## 4. Testing Gaps

`test/*.test.js` covers [`src/feed.js`](../src/feed.js), [`src/article.js`](../src/article.js), [`src/scrapers.js`](../src/scrapers.js), [`src/images.js`](../src/images.js), and [`src/history.js`](../src/history.js) cleanly against a mock HTTP server, but currently lacks coverage for:
1. [`server.js`](../server.js) (`/api/feed`, `/api/article` `allowedArticleUrl` host rules, `/api/health`, and cache preservation when feeds fail).
2. Client logic in [`public/app.js`](../public/app.js) (`sanitizeArticle()` XSS allowlist, `nextBuild()` cron parsing, `renderPost()` / `expand` DOM interactions, and saved/liked persistence).
