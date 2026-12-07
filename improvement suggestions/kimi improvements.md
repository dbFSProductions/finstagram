# Kimi improvement suggestions

## Fix first

1. **Preserve unfinished editions.** Keep the current feed and reading position; when a newer build arrives, offer *Continue current feed* or *Start new feed*.
2. **Stop marking generated posts as seen.** Record posts when delivered or actually viewed, rather than during every server or scheduled build.
3. **Keep liked posts after refreshes.** Persist liked-post snapshots instead of only IDs, which currently leaves the Liked tab empty after feed rotation.
4. **Preserve saved reader articles.** Stop deleting every captured article during static builds. Retain older captures or cache article content when bookmarking.
5. **Protect healthy caches.** Never replace a good feed with a zero-core-post build containing only extras. Write feed, history, and article files atomically.
6. **Fix per-topic repeat fallback.** Fill an exhausted topic's slots with its own previously seen posts before allowing faster-moving topics to consume every slot.
7. **Deduplicate selected posts, not candidate pools.** Broad topics currently block articles from narrower topics and wildcards even when they never display those articles.
8. **Support non-Latin titles.** Replace ASCII-only title normalization with Unicode-aware matching and avoid deduplicating empty title keys.
9. **Fix podcast playback.** Show a Play/Listen control whenever audio exists and fix the detached-element crash in the summary expansion handler.
10. **Fix other media interactions.** Prevent liking a playing video from crashing, clear competing double-tap timers, and preserve badges during broken-image fallback.
11. **Handle refresh failures honestly.** Keep showing the previous feed with a clear error, avoid silently switching from live to static mode, and cancel or ignore obsolete requests.

## Security and privacy

12. **Validate outbound destinations.** Apply a common HTTP(S), DNS, IP, port, and redirect policy to article and image fetching to prevent feed-controlled SSRF.
13. **Protect expensive API endpoints.** Bind to loopback by default, make LAN access explicit, and add authentication/throttling before exposing refresh and article endpoints beyond the device.
14. **Reduce third-party tracking.** Self-host the font and consider cached/proxied or opt-in remote images. Strip credentials and sensitive query parameters from published source diagnostics.

## Feed quality and performance

15. **Bound feed fetching.** Add global concurrency limits, response-size limits, one retry with backoff, and last-good source fallbacks.
16. **Avoid unnecessary downloads.** Support ETag/Last-Modified, reuse parsed feeds, and cache YouTube handle-to-channel resolutions.
17. **Filter before truncating feed items.** Apply include/exclude rules before taking the first 40 raw entries so relevant items beyond that cutoff are not missed.
18. **Improve source diagnostics.** Identify failed feeds by configured name and path, warn about suspicious zero-item responses, and track consecutive failures.
19. **Improve reader and image extraction.** Handle lazy-loaded images, scan multiple RSS images, decode Open Graph URLs correctly, resolve relative images after redirects, and preserve equation text or useful fallbacks.

## Product and UX

20. **Make completion accurate.** Distinguish core posts from extras, calculate filtered date spans from filtered posts, and replace generic filtered endings with *You've finished [interest]*.
21. **Add lightweight reading progress.** Show read/opened state, *12 / 40 read*, and *Resume where you left off* without introducing another engagement loop.
22. **Preserve navigation state.** Retain Home scroll position and active videos when changing tabs; reset topic filters that no longer exist in a new edition.
23. **Make Saved searchable.** Add *This feed* / *Saved* search scopes and open saved results directly.
24. **Clarify reader controls.** Replace the comment-shaped icon with a book icon and visible *Read* label.
25. **Add lightweight personalization.** Support mute source, hide topic, less like this, and topic-weight controls without requiring manual JSON edits.
26. **Add backup and portability.** Export/import likes, saves, settings, and reading state as JSON; support OPML for sources.
27. **Complete offline support.** Cache the app shell, latest edition, and saved articles with a service worker; provide manual copy-link fallback where Web Share and clipboard APIs are unavailable.

## Accessibility and maintainability

28. **Finish reader accessibility.** Trap focus, make the background inert, restore focus on close, and give media and post actions meaningful post-specific accessible names.
29. **Fix general accessibility.** Add persistent search labeling, visible focus styles, aria-current/selected states, a dedicated status region, and accessible color contrast.
30. **Fingerprint every frontend asset.** Include `app.js`, `style.css`, and `index.html` in the static app version so CSS/HTML updates reach installed clients.
31. **Expand automated coverage.** Add browser and server tests for persistence, media, refresh races, dialog behavior, cache preservation, repeat fallback, and outbound-request security.
32. **Run tests in CI.** Test pull requests and the minimum supported Node version; align the declared Node >=18 requirement with dependencies that currently require newer Node versions.
33. **Validate configuration.** Add a schema for `interests.json`, reject duplicate IDs and invalid wildcard references, and fail clearly on malformed entries.
34. **Split high-risk modules.** Separate client storage, networking, rendering, reader sanitization, and media logic into native ES modules; separate Express app construction from server startup.
