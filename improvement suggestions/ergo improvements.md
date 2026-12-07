# Ergo improvement suggestions

A prioritized review of Finstagram, based on a read-through of the feed engine, server, static build, front end, tests, and CI. The app has a clear identity and a tidy codebase; `npm test` passes all 17 tests. The suggestions below are ordered roughly by value.

---

## 1. Fixes worth making first

### 1.1 Keep liked posts after a refresh

* **Where:** [`public/app.js`](../public/app.js#L40-L44), [`public/app.js`](../public/app.js#L375-L383)
* **Issue:** `state.likes` stores only post IDs, and `renderCollection('liked')` filters the current feed. Every refresh replaces the 40 posts, so liked posts disappear from the Liked tab while their orphaned IDs remain in `localStorage` forever.
* **Fix:** Persist lightweight post snapshots for likes, the same way `state.saved` does, or unify liked/saved storage and prune stale entries.

### 1.2 Stop deleting reader copies of saved posts on static builds

* **Where:** [`src/article.js`](../src/article.js#L74-L96), [`scripts/build.js`](../scripts/build.js#L24)
* **Issue:** `prefetchArticles()` starts with `fs.rm(dir, { recursive: true, force: true })` and recaptures only the current feed. On a static host, a post saved from an earlier build loses its in-app reader copy and falls back to “This article was not captured in the last build.” Every two-hour build also refetches all 40 articles, most of which are new work that could have been avoided.
* **Fix:** Keep article JSON for a grace period (for example 7–14 days), fetch only IDs that are not already captured, and clean up by age rather than wiping the directory. This preserves saved reading and makes builds faster and gentler on publishers.

### 1.3 Fingerprint every front-end asset for PWA updates

* **Where:** [`scripts/build.js`](../scripts/build.js#L19-L20), [`public/app.js`](../public/app.js#L220-L232)
* **Issue:** `feed.appVersion` hashes only `app.js`. A CSS- or HTML-only change therefore never triggers `updateAppIfStale()`, even though that function is written to refetch `style.css` and the page as well.
* **Fix:** Hash `app.js`, `style.css`, and `index.html` together into `appVersion`.

### 1.4 Make feed pulling resilient and cheaper

* **Where:** [`src/feed.js`](../src/feed.js#L93-L139), [`src/feed.js`](../src/feed.js#L413-L416)
* **Issue:** Every build fires 130+ requests at once. There is no retry for a transient timeout or 5xx, no conditional GET, and no memory of a feed that worked yesterday. One bad cycle can leave a topic short, and unchanged feeds are downloaded in full every time.
* **Fix:**
  * Add a modest concurrency limit so a build does not open every connection at once.
  * Retry transient failures once with a little backoff.
  * Cache `ETag` / `Last-Modified` and the last parsed payload per feed in `.cache/`, skipping unchanged feeds.
  * Keep a last-good item set per feed and use it, clearly marked stale if needed, when a fetch fails.
  * Cache YouTube `handle → channelId` resolutions instead of refetching channel pages every build.

---

## 2. Product improvements that fit the finite-feed idea

### 2.1 Add read state and catch-up progress

Mark a post read when it is opened, dim it slightly, and show a quiet `12 / 40 read` indicator or a “jump to where you left off” link. Persist this per `generatedAt`. This reinforces the promise that the feed can be finished instead of adding another engagement loop.

### 2.2 Add lightweight controls without editing JSON

The feed becomes self-tuning if a reader can say “mute this source,” “less like this,” or adjust a topic’s weight from the Interests tab. Start with client-side hiding/muting in `localStorage`; optionally add a small server endpoint that writes changes back to `interests.json`.

### 2.3 Make the installed app work offline

* **Where:** [`public/manifest.webmanifest`](../public/manifest.webmanifest), [`public/app.js`](../public/app.js)
* **Issue:** The manifest is present, but there is no service worker, so the home-screen app has no real offline mode.
* **Fix:** Cache the app shell cache-first, and `feed.json` / `articles/*.json` network-first with a cache fallback. Keep the last good feed in `localStorage` as a simple fallback. Saved posts should remain readable on a plane or a bad connection.

### 2.4 Add export and import

Support OPML for the feed list and a JSON export for likes, saved posts, read state, and settings. That gives people a backup and a way to move between phone and desktop without introducing accounts or a sync service.

### 2.5 Desktop and accessibility polish

* Add optional keyboard shortcuts: `j`/`k` between posts, `o` to open, `l` to like, `b` to save, `/` for search.
* Trap focus inside the reader dialog, mark the app behind it inert, and restore focus to the triggering post on close.
* Preserve Home scroll position and playing media when switching tabs; currently `go()` scrolls to the top and re-rendering destroys active YouTube players.

---

## 3. Engineering and hardening

### 3.1 Validate `interests.json` more thoroughly

* **Where:** [`src/feed.js`](../src/feed.js#L35-L78)
* **Suggestion:** Check duplicate topic IDs, malformed feed entries, invalid weights, and wildcard `between` references. Duplicate IDs in particular would silently collide in quota maps and dedupe logic. A JSON Schema would also give editor autocomplete and inline documentation.

### 3.2 Broaden tests and run them in CI

The existing suite covers the feed engine, scrapers, images, article extraction, and history well. It does not cover:

* `server.js`: `/api/feed`, `/api/article` allowlisting, `/api/health`, and cache preservation when a rebuild fails.
* `public/app.js`: `sanitizeArticle()`, `nextBuild()`, rendering, expand/audio interactions, and liked/saved persistence.

Splitting the 751-line `public/app.js` into native ES modules would make the client logic testable without adding a build step. The Pages workflow should also run `npm test` on pull requests, not only build and deploy.

### 3.3 Take the easy security wins

* `npm audit` currently reports a high-severity `body-parser` issue and a moderate `qs` issue, both transitive through Express. Run `npm audit fix` and consider an audit step in CI.
* Add basic response headers in [`server.js`](../server.js#L65-L67): `X-Content-Type-Options: nosniff`, a sensible `Referrer-Policy`, and a Content Security Policy that still permits the inline style attributes, Google font, hotlinked images, and YouTube nocookie player the app uses.

### 3.4 Smaller robustness improvements

* [`stripHtml()`](../src/feed.js#L154-L165) throws on malformed numeric entities such as `&#99999999;`; the caller then drops the whole item. Guard the code-point range and decode safely.
* [`firstImageFromHtml()`](../src/feed.js#L207-L215) only inspects the first `<img>`. If that is a tiny icon or a known bad image, it gives up instead of trying later images.
* [`extractOgImage()`](../src/images.js#L32-L44) should decode `&amp;` in image URLs and reject non-HTTP(S) schemes.
* [`scripts/build.js`](../scripts/build.js#L21-L24) should write `feed.json` to a temporary file and rename it, so an interrupted build cannot leave a half-written feed.
* Consider tracking consecutive feed failures and last success in `.cache/`, and show that in the Interests tab. It turns “unreachable” into actionable source health.

---

## Suggested release order

1. Ship the data-loss fixes: **liked posts**, **saved article retention**, and the **asset fingerprint**.
2. Add **conditional fetching, retries, and last-good feed caching**; this improves every subsequent build.
3. Add **read state and progress**, the feature that most strengthens the “feed you can finish” promise.
4. Add **offline support and export/import**.
5. Fill in **validation, server/client tests, CI, and security headers** alongside the above.
