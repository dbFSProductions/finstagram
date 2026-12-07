// Static build: writes public/feed.json so the app can be hosted anywhere
// (GitHub Pages, a folder on your Mac, a Pi on the shelf) with no server.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildFeed } from '../src/feed.js';
import { prefetchArticles } from '../src/article.js';
import { loadHistory, excludeSet, recordServed, saveHistory } from '../src/history.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'public', 'feed.json');
const historyFile = path.join(root, '.cache', 'history.json');
const history = await loadHistory(historyFile);
const feed = await buildFeed({
  interestsFile: process.env.INTERESTS_FILE || path.join(root, 'interests.json'),
  exclude: excludeSet(history),
  imageCacheFile: path.join(root, '.cache', 'images.json'),
  channelCacheFile: path.join(root, '.cache', 'youtube-channels.json'),
});
// The cron the static site is rebuilt on (set by the Pages workflow), so the app can say when the next build is due.
if (process.env.FEED_SCHEDULE) feed.schedule = process.env.FEED_SCHEDULE;
// Fingerprint of the front end that shipped with this feed, so a phone holding an older app.js knows to reload.
// Keep in step with runningAppVersion() in public/app.js.
const sha1 = (buf) => createHash('sha1').update(buf).digest('hex');
const parts = await Promise.all(['app.js', 'style.css', 'index.html'].map(async (f) => sha1(await fs.readFile(path.join(root, 'public', f)))));
feed.appVersion = sha1(parts.join('')).slice(0, 12);
// An empty build (every feed down) must not replace the last good one.
if (feed.postCount === 0) {
  console.error('No posts built: keeping the existing feed.json');
  process.exit(1);
}
await saveHistory(historyFile, recordServed(history, feed));
// Written to a temporary file and renamed, so an interrupted build never leaves half a feed.json.
await fs.writeFile(`${out}.tmp`, JSON.stringify(feed));
await fs.rename(`${out}.tmp`, out);
console.error(`Wrote ${feed.postCount} posts (+${feed.posts.length - feed.postCount} extras) → ${path.relative(process.cwd(), out)}`);
await prefetchArticles(feed.posts, path.join(root, 'public', 'articles'), { log: console.error });
