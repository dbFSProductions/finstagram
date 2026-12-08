// Finstagram front end. Plain JS, no build step. Talks to /api/feed when the
// little server is running, falls back to a static feed.json otherwise.

const FEED_URLS = ['api/feed', 'feed.json'];
const STORE_LIKES = 'finsta.likes';
const STORE_SAVED = 'finsta.saved';
const STORE_SEEN = 'finsta.seenTopics';
const STORE_RELOADED = 'finsta.reloadedFor';
const STORE_GEN = 'finsta.generatedAt';
const STORE_PROGRESS = 'finsta.progress';   // { generatedAt, viewed: [ids], read: [ids] } for the current edition
const STORE_EDITION = 'finsta.edition';     // the edition being read, kept until you choose to move on
const KEEP_EDITION_MS = 3 * 864e5;          // an unfinished edition older than this just gives way
const STARTED_AT = 5;                       // posts viewed before an edition counts as "started" (the first one is always on screen)
const RESUME_CHECK_MS = 60 * 1000;

/* ---------- icons (inline SVG, Instagram-ish line style) ---------- */
const I = {
  home: '<svg viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6h-5v6H4a1 1 0 0 1-1-1z"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>',
  heart: '<svg viewBox="0 0 24 24"><path d="M12 21s-7.5-4.6-9.6-9.2C1 8.3 3 4.5 6.8 4.5c2 0 3.6 1.2 5.2 3 1.6-1.8 3.2-3 5.2-3 3.8 0 5.8 3.8 4.4 7.3C19.5 16.4 12 21 12 21z"/></svg>',
  heartFill: '<svg viewBox="0 0 24 24"><path d="M12 21s-7.5-4.6-9.6-9.2C1 8.3 3 4.5 6.8 4.5c2 0 3.6 1.2 5.2 3 1.6-1.8 3.2-3 5.2-3 3.8 0 5.8 3.8 4.4 7.3C19.5 16.4 12 21 12 21z"/></svg>',
  book: '<svg viewBox="0 0 24 24"><path d="M12 6.5C10 5 7 4.5 3 5v13c4-.5 7 0 9 1.5 2-1.5 5-2 9-1.5V5c-4-.5-7 0-9 1.5z"/><path d="M12 6.5V19"/></svg>',
  comment: '<svg viewBox="0 0 24 24"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.4A8.5 8.5 0 1 1 21 12z"/></svg>',
  share: '<svg viewBox="0 0 24 24"><path d="M21 3 3 10.5l7.5 3 3 7.5z"/><path d="M21 3 10.5 13.5"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24"><path d="M6 3h12v18l-6-4.5L6 21z"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18" cy="12" r="1.7"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

/* ---------- state ---------- */
const state = {
  feed: null,
  error: null,
  loading: true,
  view: 'home',
  feedSource: null,   // 'api' (live server) or 'static' (feed.json from a build)
  appVersion: null,   // fingerprint of the app.js actually running, for the static-site update check
  loadedAt: 0,
  topicFilter: null,
  query: '',
  likes: new Map(),   // id -> post snapshot, so a like outlives the feed it came from
  saved: new Map(Object.entries(load(STORE_SAVED, {}))),
  seenTopics: new Set(load(STORE_SEEN, [])),
  expanded: new Set(),
  progress: { generatedAt: null, viewed: new Set(), read: new Set() },
  pendingFeed: null,  // a newer build, held back while the current edition is unfinished
  homeScroll: 0,
};
{
  const p = load(STORE_PROGRESS, null);
  if (p?.generatedAt) state.progress = { generatedAt: p.generatedAt, viewed: new Set(p.viewed || []), read: new Set(p.read || []) };
}
function persistProgress() {
  try {
    const p = state.progress;
    localStorage.setItem(STORE_PROGRESS, JSON.stringify({ generatedAt: p.generatedAt, viewed: [...p.viewed], read: [...p.read] }));
  } catch { /* private mode */ }
}

function load(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; }
}
// Likes used to be stored as a bare array of ids; those are upgraded to
// snapshots once the feed they belong to has loaded (see migrateLikes).
let legacyLikeIds = [];
{
  const raw = load(STORE_LIKES, {});
  if (Array.isArray(raw)) legacyLikeIds = raw;
  else for (const [id, p] of Object.entries(raw || {})) if (p && p.id) state.likes.set(id, p);
}
function migrateLikes(feed) {
  if (!legacyLikeIds.length) return;
  for (const id of legacyLikeIds) {
    const p = feed.posts.find((x) => x.id === id);
    if (p && !state.likes.has(id)) state.likes.set(id, p);
  }
  legacyLikeIds = [];
  persist();
}

function persist() {
  try {
    localStorage.setItem(STORE_LIKES, JSON.stringify(Object.fromEntries(state.likes)));
    localStorage.setItem(STORE_SAVED, JSON.stringify(Object.fromEntries(state.saved)));
    localStorage.setItem(STORE_SEEN, JSON.stringify([...state.seenTopics]));
  } catch { /* private mode etc. */ }
}

const $view = document.getElementById('view');
const $toast = document.getElementById('toast');
const $refresh = document.getElementById('refresh-btn');
const $reader = document.getElementById('reader');
$refresh.innerHTML = I.refresh;

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const topicOf = (id) => state.feed?.topics.find((t) => t.id === id) || { name: id, emoji: '✨', gradient: ['#405de6', '#e1306c'] };
const gradVars = (t) => `--g1:${t.gradient[0]};--g2:${t.gradient[1]}`;
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const pathOf = (u) => { try { const p = new URL(u).pathname; return p === '/' ? '' : p; } catch { return ''; } };

function timeAgo(iso) {
  const t = Date.parse(iso || '');
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / 86400 / 7)}w`;
}
function longDate(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}
function clock(iso) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
function toast(msg, ms = 1800) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.remove('show'), ms);
}

// When the next static build is due, from the "M */N * * *" cron the workflow passes through feed.json.
function nextBuild(feed) {
  const m = /^(\d+) \*\/(\d+) \* \* \*$/.exec(feed?.schedule || '');
  if (!m) return null;
  const [minute, every] = [Number(m[1]), Number(m[2])];
  const now = new Date();
  for (let h = 0; h <= 48; h++) {
    const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + h, minute));
    if (t.getUTCHours() % every === 0 && t > now) return t.toISOString();
  }
  return null;
}
const refreshLabel = () => (state.feedSource === 'static' ? 'Check for new posts' : 'Pull fresh posts');

/* ---------- data ---------- */
let feedRequest = 0;
async function loadFeed({ refresh = false } = {}) {
  const req = ++feedRequest;
  state.loading = true;
  state.error = null;
  render();
  $refresh.classList.add('spinning');
  const errors = [];
  // Once the live server has answered, a failed refresh keeps the current feed
  // rather than quietly swapping in whatever stale feed.json sits on disk.
  const urls = state.feedSource === 'api' ? FEED_URLS.filter((u) => u.startsWith('api')) : FEED_URLS;
  for (const base of urls) {
    const url = refresh && base.startsWith('api') ? `${base}?refresh=1&_=${Date.now()}` : `${base}?_=${Date.now()}`;
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`${base}: HTTP ${res.status}`);
      const feed = await res.json();
      if (req !== feedRequest) return; // a newer load is under way
      if (!Array.isArray(feed.posts)) throw new Error(`${base}: not a feed`);
      state.feedSource = base.startsWith('api') ? 'api' : 'static';
      state.loadedAt = Date.now();
      migrateLikes(feed);
      const kept = !refresh && !state.feed && load(STORE_EDITION, null);
      if (kept?.generatedAt && kept.generatedAt !== feed.generatedAt && Array.isArray(kept.posts) && isUnfinished(kept)) {
        state.feed = kept;            // carry on with the edition you were halfway through…
        state.pendingFeed = feed;     // …and offer the new one
      } else {
        setFeed(feed, { announce: refresh });
      }
      state.loading = false;
      $refresh.classList.remove('spinning');
      $refresh.title = refreshLabel();
      $refresh.setAttribute('aria-label', refreshLabel());
      render();
      updateAppIfStale(feed);
      for (const sp of state.saved.values()) keepArticle(sp); // older saves made before articles were kept
      return;
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (req !== feedRequest) return;
  state.loading = false;
  state.error = errors.join('\n');
  $refresh.classList.remove('spinning');
  if (state.feed) toast("Couldn't refresh · showing the feed you already had", 3200);
  render();
}

function setFeed(feed, { announce = false } = {}) {
  state.feed = feed;
  state.pendingFeed = null;
  onNewFeed(feed, { announce });
  try { localStorage.setItem(STORE_EDITION, JSON.stringify(feed)); } catch { /* full or private mode */ }
}

// Core posts: the forty proper, without the wildcard and practice-card extras.
const corePosts = (feed) => feed.posts.filter((p) => p.kind !== 'card' && !p.wildcard);
const viewedCount = (feed) => (state.progress.generatedAt === feed.generatedAt ? corePosts(feed).filter((p) => state.progress.viewed.has(p.id)).length : 0);

// Started but not finished, and not so old that it should just give way.
function isUnfinished(feed) {
  const seen = viewedCount(feed);
  return seen >= STARTED_AT && seen < corePosts(feed).length - 2 && Date.now() - Date.parse(feed.generatedAt) < KEEP_EDITION_MS;
}

// A different build means different posts: forget what was expanded, which
// story rings were "seen" and how far you got, so the new forty start clean.
// After a refresh, jump to the top and say how much of the feed is genuinely new.
function onNewFeed(feed, { announce }) {
  let last = null;
  try { last = localStorage.getItem(STORE_GEN); } catch { /* private mode */ }
  if (last !== feed.generatedAt) {
    state.expanded.clear();
    state.seenTopics.clear();
    state.homeScroll = 0;
    persist();
    try { localStorage.setItem(STORE_GEN, feed.generatedAt); } catch { /* private mode */ }
  }
  if (state.progress.generatedAt !== feed.generatedAt) {
    state.progress = { generatedAt: feed.generatedAt, viewed: new Set(), read: new Set() };
    persistProgress();
  }
  if (announce) {
    window.scrollTo({ top: 0 });
    toast(newPostsLabel(feed), 3200);
  }
}

function newPostsLabel(feed) {
  // Counts cover the forty proper, not the wildcard or practice-card extras.
  const core = feed.posts.filter((p) => p.kind !== 'card' && !p.wildcard);
  const repeats = feed.repeats ?? core.filter((p) => p.repeat).length;
  const fresh = feed.fresh ?? core.length - repeats;
  return repeats ? `${fresh} new post${fresh === 1 ? '' : 's'}, ${repeats} seen before` : `${fresh} new posts`;
}

// The live server re-pulls every feed on demand. A static host can only hand
// back whatever the last scheduled build wrote, so there the button checks for
// a newer build rather than pretending to pull.
async function refreshFeed() {
  if (state.feedSource !== 'static') {
    toast('Pulling fresh posts…');
    return loadFeed({ refresh: true });
  }
  toast('Checking for a newer feed…');
  await checkStaticFeed({ silent: false });
}

async function checkStaticFeed({ silent }) {
  $refresh.classList.add('spinning');
  try {
    const res = await fetch(`feed.json?_=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const feed = await res.json();
    if (!Array.isArray(feed.posts)) throw new Error('not a feed');
    if (await updateAppIfStale(feed)) return;
    if (feed.generatedAt === state.feed.generatedAt) {
      const due = nextBuild(feed);
      if (!silent) toast(`Already up to date · built ${clock(feed.generatedAt)}${due ? `, next build about ${clock(due)}` : ''}`, 3200);
    } else if (silent && isUnfinished(state.feed)) {
      // Coming back to the app mid-feed: don't pull it out from under you.
      if (state.pendingFeed?.generatedAt !== feed.generatedAt) { state.pendingFeed = feed; render(); }
    } else {
      state.loadedAt = Date.now();
      setFeed(feed);
      render();
      window.scrollTo({ top: 0 });
      toast(`Newer feed, built ${clock(feed.generatedAt)} · ${newPostsLabel(feed)}`, 3200);
    }
  } catch {
    if (!silent) toast('Could not check for a newer feed');
  }
  $refresh.classList.remove('spinning');
}

// A home-screen web app resumes the page it had rather than reloading, and
// Safari caches app.js besides, so a new build can sit unseen for days. The
// build stamps a fingerprint of the front end into feed.json; when it stops
// matching what is running, refetch past the cache and reload, once.
// Keep in step with appVersion() in scripts/build.js: sha1 of the three files'
// sha1 hex digests, in this order.
const APP_FILES = ['app.js', 'style.css', 'index.html'];
async function runningAppVersion() {
  if (state.appVersion) return state.appVersion;
  try {
    const hex = async (buf) => [...new Uint8Array(await crypto.subtle.digest('SHA-1', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const parts = await Promise.all(APP_FILES.map(async (f) => {
      const res = await fetch(new URL(f, import.meta.url));
      if (!res.ok) throw new Error(f);
      return hex(await res.arrayBuffer());
    }));
    state.appVersion = (await hex(new TextEncoder().encode(parts.join('')))).slice(0, 12);
  } catch { /* no crypto.subtle (plain http on a LAN): skip the check */ }
  return state.appVersion;
}

async function updateAppIfStale(feed) {
  if (!feed?.appVersion || state.feedSource !== 'static') return false;
  const running = await runningAppVersion();
  if (!running || running === feed.appVersion) return false;
  let reloadedFor = null;
  try { reloadedFor = sessionStorage.getItem(STORE_RELOADED); } catch { /* private mode */ }
  if (reloadedFor === feed.appVersion) return false;
  try { sessionStorage.setItem(STORE_RELOADED, feed.appVersion); } catch { /* private mode */ }
  toast('Updating Finstagram…', 5000);
  await Promise.all([...APP_FILES.map((f) => new URL(f, import.meta.url).href), location.pathname].map((u) => fetch(u, { cache: 'reload' }).catch(() => {})));
  location.reload();
  return true;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || state.feedSource !== 'static' || !state.feed) return;
  if (Date.now() - state.loadedAt < RESUME_CHECK_MS || readerPost) return;
  checkStaticFeed({ silent: true });
});

/* ---------- rendering ---------- */
function renderTabs() {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === state.view));
  const savedCount = state.saved.size;
  const savedTab = document.querySelector('.tab[data-view="saved"]');
  savedTab.querySelector('.dotcount')?.remove();
  if (savedCount) savedTab.insertAdjacentHTML('beforeend', `<span class="dotcount">${savedCount}</span>`);
}

function render() {
  renderTabs();
  renderProgress();
  queueMicrotask(observePosts);

  if (state.error && !state.feed) return ($view.innerHTML = renderError());
  if (state.loading && !state.feed) return ($view.innerHTML = renderSkeleton());
  switch (state.view) {
    case 'search': return ($view.innerHTML = renderSearch());
    case 'liked': return ($view.innerHTML = renderCollection('liked'));
    case 'saved': return ($view.innerHTML = renderCollection('saved'));
    case 'me': return ($view.innerHTML = renderProfile());
    default: return ($view.innerHTML = renderHome());
  }
}

function renderSkeleton() {
  const one = `<div class="skel"><div class="skel-head"><div class="circle"></div><div class="bar" style="width:120px"></div></div><div class="block"></div><div class="skel-body"><div class="bar" style="width:40%"></div><div class="bar" style="width:85%"></div><div class="bar" style="width:60%"></div></div></div>`;
  return `<div class="stories">${Array.from({ length: 6 }, () => `<div class="story"><div class="skel"><div class="circle" style="width:66px;height:66px"></div></div></div>`).join('')}</div>${one}${one}${one}`;
}

function renderError() {
  return `<div class="empty"><div class="glyph">📡</div><h2>Couldn't load your feed</h2>
    <p>Start the server with <code>npm start</code>, or build a static <code>feed.json</code> with <code>npm run build</code>.</p>
    <pre>${esc(state.error)}</pre><button class="btn" data-action="reload">Try again</button></div>`;
}

function renderStories() {
  const { topics, posts } = state.feed;
  const all = `<a class="story ${state.topicFilter ? '' : 'active'}" data-action="filter" data-topic="" href="#home">
      <div class="story-ring"><div class="story-avatar" style="--g1:#f9ce34;--g2:#6228d7">✨</div></div>
      <div class="story-name">All</div><div class="story-count">${posts.length}</div></a>`;
  return `<section class="stories" aria-label="Interests">${all}${topics.map((t) => `
    <a class="story ${state.topicFilter === t.id ? 'active' : state.seenTopics.has(t.id) ? 'seen' : ''}" data-action="filter" data-topic="${t.id}" href="#home">
      <div class="story-ring"><div class="story-avatar" style="${gradVars(t)}">${t.emoji}</div></div>
      <div class="story-name">${esc(t.name)}</div><div class="story-count">${t.count}</div></a>`).join('')}</section>`;
}

function renderHome() {
  const { posts } = state.feed;
  // A filter left over from an older edition whose topic is gone shows everything.
  if (state.topicFilter && !state.feed.topics.some((t) => t.id === state.topicFilter)) state.topicFilter = null;
  const shown = state.topicFilter ? posts.filter((p) => p.topic === state.topicFilter) : posts;
  const note = state.topicFilter
    ? `<div class="filter-note"><span>${topicOf(state.topicFilter).emoji} ${shown.length} ${esc(topicOf(state.topicFilter).name)} post${shown.length === 1 ? '' : 's'}</span><button data-action="filter" data-topic="">Show all</button></div>`
    : '';
  return `${renderStories()}${renderEditionNote()}${note}${renderResume()}<div class="feed">${shown.map(renderPost).join('')}${renderCaughtUp(shown)}</div>`;
}

function renderEditionNote() {
  const next = state.pendingFeed;
  if (!next || state.pendingDismissed === next.generatedAt) return '';
  const core = corePosts(state.feed).length;
  return `<div class="edition-note" role="status"><div><b>A newer feed is ready</b><span>Built ${longDate(next.generatedAt)}, ${clock(next.generatedAt)} · you're ${viewedCount(state.feed)} / ${core} through this one</span></div>
    <div class="edition-actions"><button class="btn ghost small" data-action="keep-edition">Keep reading</button><button class="btn small" data-action="new-edition">Start new feed</button></div></div>`;
}

// "Continue where you left off": the furthest post you've scrolled to, when you're back at the top.
function lastViewedIndex() {
  const posts = state.feed.posts;
  for (let i = posts.length - 1; i >= 0; i--) if (state.progress.viewed.has(posts[i].id)) return i;
  return -1;
}
function renderResume() {
  if (state.topicFilter || state.progress.generatedAt !== state.feed.generatedAt) return '';
  const i = lastViewedIndex();
  if (viewedCount(state.feed) < STARTED_AT || i >= state.feed.posts.length - 1) return '';
  const core = corePosts(state.feed).length;
  return `<button class="resume" data-action="resume" data-id="${state.feed.posts[i].id}">↓ Continue where you left off <span>${viewedCount(state.feed)} / ${core}</span></button>`;
}

function renderProgress() {
  const el = document.getElementById('progress');
  if (!el) return;
  if (!state.feed) { el.textContent = ''; return; }
  const core = corePosts(state.feed).length;
  const n = viewedCount(state.feed);
  el.textContent = n ? `${n}/${core}` : '';
  el.title = n ? `You've scrolled through ${n} of ${core} posts` : '';
}

function renderCaughtUp(shown) {
  if (!shown.length) return `<div class="empty"><div class="glyph">🫥</div><h2>Nothing here right now</h2><p>None of this interest's feeds had anything recent. ${refreshLabel()}, or check its sources under Interests.</p></div>`;
  // The date span of what was actually shown, not of the whole feed.
  const dated = shown.map((p) => Date.parse(p.publishedAt || '')).filter((t) => !Number.isNaN(t));
  const oldest = dated.length ? Math.max(1, Math.round((Date.now() - Math.min(...dated)) / 864e5)) : null;
  const span = oldest ? ` from the last ${oldest === 1 ? 'day' : `${oldest} days`}` : '';
  const repeats = shown.filter((p) => p.repeat).length;
  const encore = repeats ? ` ${repeats === 1 ? 'One of them was' : `${repeats} of them were`} marked "seen before": those feeds had nothing you hadn't already been shown.` : '';
  if (state.topicFilter) {
    const t = topicOf(state.topicFilter);
    return `<div class="caught-up"><div class="check"><div>${I.check}</div></div>
      <h2>You've finished ${esc(t.name)}</h2><p>That's all ${shown.length} ${esc(t.name)} post${shown.length === 1 ? '' : 's'}${span}.${encore}</p>
      <button class="btn" data-action="filter" data-topic="">Back to all posts</button></div>`;
  }
  const core = corePosts(state.feed).length;
  const extras = state.feed.posts.length - core;
  const what = `all ${core} posts${extras ? ` + ${extras} extra${extras === 1 ? '' : 's'}` : ''}`;
  const waiting = state.pendingFeed ? `<button class="btn" data-action="new-edition">Open the newer feed</button>` : '';
  return `<div class="caught-up"><div class="check"><div>${I.check}</div></div>
    <h2>You're all caught up</h2><p>You've seen ${what}${span}. That's the whole feed.${encore} Go build something.</p>
    ${waiting || `<button class="btn ghost" data-action="refresh">${refreshLabel()}</button>`}</div>`;
}

function renderPost(p, { compact = false } = {}) {
  if (p.kind === 'card') return renderPracticeCard(p);
  const t = topicOf(p.topic);
  const liked = state.likes.has(p.id);
  const saved = state.saved.has(p.id);
  const expanded = state.expanded.has(p.id);
  const media = p.image
    ? `<img src="${esc(p.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"${fallbackAttr(p)}>`
    : renderCard(p, t);
  const badge = p.video ? `<span class="badge">▶ Video</span>` : p.audio ? `<span class="badge">🎧 Podcast</span>` : p.wildcard ? `<span class="badge">🎲 Wildcard</span>` : p.repeat ? `<span class="badge">↺ Seen before</span>` : '';
  const sub = p.wildcard
    ? `🎲 Because you like ${p.wildcard.between.map(esc).join(' and ') || 'what you like'}`
    : [t.name, p.author ? esc(p.author) : null, host(p.url)].filter(Boolean).join(' · ');
  const read = state.progress.read.has(p.id);
  return `<article class="post ${p.wildcard ? 'wild' : ''} ${read ? 'read' : ''}" id="post-${p.id}" data-id="${p.id}">
    <header class="post-head">
      <a class="avatar" style="${gradVars(t)}" data-action="filter" data-topic="${t.id}" href="#home" aria-label="${esc(t.name)}"><span>${t.emoji}</span></a>
      <div class="post-meta">
        <div class="post-source">${esc(p.source)}${p.official ? ` <span class="official" title="Straight from the company, not a write-up">✓ Official</span>` : ''} <span class="dot">·</span> <span class="dot">${timeAgo(p.publishedAt)}</span></div>
        <div class="post-sub">${sub}</div>
      </div>
      <button class="post-more" data-action="open" aria-label="Open article">${I.more}</button>
    </header>
    <a class="post-media ${p.video ? 'video' : p.image ? '' : 'square'}" href="${esc(p.url)}" target="_blank" rel="noopener" data-action="media">${media}${p.video ? '<span class="play" aria-hidden="true"></span>' : ''}${badge}<div class="big-heart">${I.heartFill}</div></a>
    <div class="post-actions">
      <button class="act like ${liked ? 'on' : ''}" data-action="like" aria-label="Like" aria-pressed="${liked}">${I.heart}</button>
      <button class="act read-btn" data-action="open" aria-label="${p.video ? 'Watch' : 'Read'} “${esc(p.title)}”">${I.book}<span>${p.video ? 'Watch' : 'Read'}</span></button>
      <button class="act" data-action="share" aria-label="Share">${I.share}</button>
      <span class="spacer"></span>
      <button class="act save ${saved ? 'on' : ''}" data-action="save" aria-label="Save" aria-pressed="${saved}">${I.bookmark}</button>
    </div>
    <div class="post-body">
      ${liked ? `<div class="post-likes">Liked by you</div>` : ''}
      ${p.wildcard?.why ? `<div class="wild-why">${esc(p.wildcard.why)}</div>` : ''}
      <div class="post-caption"><b>${esc(p.source)}</b> <a href="${esc(p.url)}" data-action="open" class="title">${esc(p.title)}</a>
        ${p.summary ? `<div class="summary ${expanded ? '' : 'clamped'}">${esc(p.summary)}</div>${p.summary.length > 110 && !expanded ? `<button class="more-btn" data-action="expand">more</button>` : ''}` : ''}
      </div>
      ${p.audio ? `<div class="audio-wrap"><audio controls preload="none" src="${esc(p.audio)}"></audio></div>` : ''}
      <div class="post-links"><a href="${esc(p.url)}" target="_blank" rel="noopener">Read on ${esc(host(p.url))}</a></div>
      ${p.imageCredit ? renderCredit(p.imageCredit) : ''}
      <div class="post-time">${longDate(p.publishedAt)}</div>
    </div>
  </article>`;
}

// A stand-in picture (see src/images.js) for when the post's own won't load.
const fallbackAttr = (p) => (p.imageFallback?.image ? ` data-fallback="${esc(p.imageFallback.image)}"` : '');
const renderCredit = (c) => `<div class="post-credit">Picture: <a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.label)}</a> · Wikipedia</div>`;

function renderCard(p, t) {
  return `<div class="post-card" style="${gradVars(t)}"><div class="emoji">${t.emoji}</div><div class="card-title">${esc(p.title)}</div><div class="card-source">${esc(p.source)}</div></div>`;
}

// A nudge towards another app (Xerra and friends). Plain links out, no reader, no like.
function renderPracticeCard(p) {
  const g = { gradient: p.gradient, emoji: p.emoji, name: p.source };
  return `<article class="post practice" id="post-${p.id}" data-id="${p.id}">
    <header class="post-head">
      <a class="avatar" style="${gradVars(g)}" href="${esc(p.url)}" target="_blank" rel="noopener" aria-label="${esc(p.source)}"><span>${p.emoji}</span></a>
      <div class="post-meta">
        <div class="post-source">${esc(p.source)} <span class="dot">·</span> <span class="dot">practice</span></div>
        <div class="post-sub">${esc(host(p.url))}</div>
      </div>
    </header>
    <a class="post-media square ${p.image ? 'pictured' : ''}" href="${esc(p.url)}" target="_blank" rel="noopener">
      ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy" decoding="async">` : ''}
      <div class="post-card" style="${gradVars(g)}">${p.image ? '' : `<div class="emoji">${p.emoji}</div>`}<div class="card-title">${esc(p.title)}</div><div class="card-source">${esc(p.cta)} →</div></div>
    </a>
    <div class="post-body">
      <div class="post-caption"><b>${esc(p.source)}</b> ${esc(p.summary)}</div>
      <div class="post-links"><a class="btn" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.cta)}</a></div>
    </div>
  </article>`;
}

function renderCollection(kind) {
  const posts = kind === 'liked'
    ? [...state.likes.values()].reverse()
    : [...state.saved.values()].reverse();
  const title = kind === 'liked' ? 'Posts you liked' : 'Saved';
  if (!posts.length) {
    return `<div class="empty"><div class="glyph">${kind === 'liked' ? '♡' : '🔖'}</div><h2>${kind === 'liked' ? 'No likes yet' : 'Nothing saved yet'}</h2><p>${kind === 'liked' ? 'Double-tap a post you enjoy.' : 'Tap the bookmark on a post to keep it past the next refresh.'}</p></div>`;
  }
  return `<div class="section-title">${title} · ${posts.length}</div><div class="feed">${posts.map((p) => renderPost(p)).join('')}</div>`;
}

function renderSearch() {
  const q = state.query.trim().toLowerCase();
  const posts = state.feed.posts.filter((p) => p.kind !== 'card' && (!q || `${p.title} ${p.summary} ${p.source} ${topicOf(p.topic).name}`.toLowerCase().includes(q)));
  return `<div class="search-bar"><input type="search" id="q" placeholder="Search your ${state.feed.posts.length} posts" value="${esc(state.query)}" autocomplete="off" autocorrect="off" autocapitalize="off"></div>
    ${posts.length ? '' : `<div class="empty"><h2>No results</h2><p>Nothing in this feed matches “${esc(state.query)}”.</p></div>`}
    <div class="grid">${posts.map((p) => {
      const t = topicOf(p.topic);
      return `<a class="tile" href="#home" data-action="jump" data-id="${p.id}" style="${gradVars(t)}">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy" referrerpolicy="no-referrer"${fallbackAttr(p)}>` : ''}<div class="tile-text"><span>${esc(p.title)}</span></div><span class="tile-emoji">${t.emoji}</span></a>`;
    }).join('')}</div>`;
}

function renderProfile() {
  const f = state.feed;
  const okByTopic = (id) => f.sources.ok.filter((s) => s.topic === id);
  const badByTopic = (id) => f.sources.failed.filter((s) => s.topic === id);
  const totalSources = f.sources.ok.length + f.sources.failed.length;
  return `<div class="profile">
    <div class="profile-head">
      <div class="profile-avatar"><div>🪴</div></div>
      <div class="stats">
        <div><b>${f.postCount ?? f.posts.length}</b><span>posts</span></div>
        <div><b>${f.topics.filter((t) => !t.wildcard).length}</b><span>interests</span></div>
        <div><b>${f.sources.ok.length}</b><span>sources</span></div>
      </div>
    </div>
    <p class="bio"><b>Finstagram</b>Only the stuff you actually want. Forty posts, then it stops.<br><small>Feed built ${longDate(f.generatedAt)} at ${clock(f.generatedAt)}${state.feedSource === 'static' && nextBuild(f) ? ` · next build about ${clock(nextBuild(f))}` : ''}${totalSources !== f.sources.ok.length ? ` · ${f.sources.failed.length} source${f.sources.failed.length === 1 ? '' : 's'} didn't answer` : ''}</small></p>
    <ul class="interest-list">${f.topics.map((t) => `
      <li class="interest">
        <a class="avatar" href="#home" data-action="filter" data-topic="${t.id}" style="${gradVars(t)}"><span>${t.emoji}</span></a>
        <div><div class="name">${esc(t.name)}${t.wildcard ? ' <span class="wild-tag">🎲 wildcard</span>' : ''}</div><div class="detail">${t.wildcard ? `${esc(t.why || 'This build\'s surprise.')}<br>` : ''}${okByTopic(t.id).length} source${okByTopic(t.id).length === 1 ? '' : 's'} · ${t.available} recent item${t.available === 1 ? '' : 's'}${badByTopic(t.id).length ? ` · <span style="color:var(--like)">${badByTopic(t.id).length} unreachable</span>` : ''}</div></div>
        <div class="num">${t.count}</div>
      </li>`).join('')}</ul>
    <details class="sources"><summary>Sources (${totalSources})</summary><ul>
      ${f.sources.failed.map((s) => `<li><span class="bad">●</span><span class="url">${esc(s.name || host(s.url))} · ${esc(topicOf(s.topic).name)} — ${esc(s.error)}<br><small>${esc(host(s.url))}${esc(pathOf(s.url))}</small></span></li>`).join('')}
      ${f.sources.ok.filter((s) => s.warning).map((s) => `<li><span class="warn">●</span><span class="url">${esc(s.name)} · ${esc(topicOf(s.topic).name)} — ${esc(s.warning)}</span></li>`).join('')}
      ${f.sources.ok.filter((s) => !s.warning).map((s) => `<li><span class="ok">●</span><span class="url">${esc(s.name)} — ${esc(host(s.url))} (${s.items})</span></li>`).join('')}
    </ul></details>
    <p class="howto">To add an interest, add a topic to <code>interests.json</code> and restart the server (or re-run <code>npm run build</code>). Each topic just needs a name, an emoji, a couple of colours and some RSS feeds.</p>
  </div>`;
}

/* ---------- interactions ---------- */
function postFromEl(el) {
  const art = el.closest('.post');
  if (!art) return null;
  const id = art.dataset.id;
  return state.feed.posts.find((p) => p.id === id) || state.saved.get(id) || state.likes.get(id) || null;
}

function toggleLike(p, { force } = {}) {
  const on = force ?? !state.likes.has(p.id);
  if (on) state.likes.set(p.id, p); else state.likes.delete(p.id);
  persist();
  const art = document.getElementById(`post-${p.id}`);
  if (!art) return;
  const btn = art.querySelector('.act.like');
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', String(on));
  let likes = art.querySelector('.post-likes');
  if (state.view === 'liked' && !on) return render();
  if (on && !likes) art.querySelector('.post-body').insertAdjacentHTML('afterbegin', '<div class="post-likes">Liked by you</div>');
  if (!on && likes) likes.remove();
  if (on) {
    const big = art.querySelector('.big-heart'); // gone while a video is playing in place
    if (big) {
      big.classList.remove('pop');
      void big.offsetWidth;
      big.classList.add('pop');
    }
  }
}

function toggleSave(p) {
  const on = !state.saved.has(p.id);
  if (on) state.saved.set(p.id, p); else state.saved.delete(p.id);
  persist();
  if (on) keepArticle(p); else articleStore.del(p.id);
  const art = document.getElementById(`post-${p.id}`);
  const btn = art?.querySelector('.act.save');
  btn?.classList.toggle('on', on);
  btn?.setAttribute('aria-pressed', String(on));
  toast(on ? 'Saved' : 'Removed from saved');
  if (state.view === 'saved') render(); else renderTabs();
}

async function share(p) {
  const data = { title: p.title, text: `${p.title} — ${p.source}`, url: p.url };
  try {
    if (navigator.share) { await navigator.share(data); return; }
    await navigator.clipboard.writeText(p.url);
    toast('Link copied');
  } catch (e) {
    if (e?.name !== 'AbortError') toast('Could not share');
  }
}

/* ---------- reader view ---------- */
// Articles are fetched by the server and boiled down to their body text, so
// they open here instead of on the source site with its consent wall and ads.
// The extracted HTML is untrusted: it is rebuilt through an allowlist below.

const READER_TAGS = {
  p: [], br: [], hr: [], h1: [], h2: [], h3: [], h4: [], h5: [], h6: [],
  ul: [], ol: ['start'], li: [], dl: [], dt: [], dd: [],
  blockquote: [], pre: [], code: [], em: [], strong: [], b: [], i: [], u: [], s: [], mark: [], small: [], sup: [], sub: [], q: [], cite: [], abbr: ['title'],
  a: ['href', 'title'], img: ['src', 'alt', 'width', 'height'],
  figure: [], figcaption: [], table: [], thead: [], tbody: [], tfoot: [], tr: [], th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'],
  time: ['datetime'], div: [], section: [], article: [], span: [],
};
const READER_DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'svg', 'math', 'noscript', 'template', 'link', 'meta', 'video', 'audio', 'canvas', 'nav', 'aside', 'footer', 'header']);

function safeUrl(value, base) {
  try {
    const u = new URL(value, base);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch { return null; }
}

function sanitizeNode(node, base) {
  if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.data);
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const tag = node.localName;
  if (READER_DROP.has(tag)) return null;
  const attrs = READER_TAGS[tag];
  const out = attrs ? document.createElement(tag) : document.createDocumentFragment();
  if (attrs) {
    for (const name of attrs) {
      let v = node.getAttribute(name);
      if (v == null) continue;
      if (name === 'href' || name === 'src') v = safeUrl(v, base);
      if (v != null) out.setAttribute(name, v);
    }
    if (tag === 'a') { out.target = '_blank'; out.rel = 'noopener noreferrer'; }
    if (tag === 'img') {
      if (!out.getAttribute('src')) return null;
      out.loading = 'lazy';
      out.decoding = 'async';
      out.referrerPolicy = 'no-referrer';
    }
  }
  for (const child of node.childNodes) {
    const c = sanitizeNode(child, base);
    if (c) out.append(c);
  }
  return out;
}

function sanitizeArticle(html, base) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const frag = document.createDocumentFragment();
  for (const n of doc.body.childNodes) {
    const c = sanitizeNode(n, base);
    if (c) frag.append(c);
  }
  return frag;
}

let readerPost = null;
let readerOpener = null;   // the element that opened the reader, focused again on close
const $app = document.getElementById('app');

function readerShell(p, body) {
  const t = topicOf(p.topic);
  return `<div class="reader-sheet">
    <header class="reader-bar">
      <button class="icon-btn" data-reader="close" aria-label="Close">${I.close}</button>
      <div class="reader-host">${esc(host(p.url))}</div>
      <a class="icon-btn" href="${esc(p.url)}" target="_blank" rel="noopener" aria-label="Open original" title="Open original">${I.link}</a>
    </header>
    <div class="reader-scroll"><article class="reader-article">
      <div class="reader-kicker" style="${gradVars(t)}"><span class="reader-dot"></span>${esc(p.source)}${p.official ? ' ✓ Official' : ''} · ${t.emoji} ${esc(t.name)}</div>
      <h1 class="reader-title">${esc(p.title)}</h1>
      <div class="reader-byline" id="reader-byline">${[p.author ? esc(p.author) : null, longDate(p.publishedAt)].filter(Boolean).join(' · ')}</div>
      <div class="reader-body" id="reader-body">${body}</div>
      <div class="reader-foot"><a class="btn ghost" href="${esc(p.url)}" target="_blank" rel="noopener">Read on ${esc(host(p.url))}</a></div>
    </article></div>
  </div>`;
}

function readerSkeleton() {
  return `<div class="reader-skel">${['92%', '100%', '78%', '96%', '60%', '100%', '88%'].map((w) => `<div class="bar" style="width:${w}"></div>`).join('')}</div>`;
}

function readerFallback(p, why) {
  return `<div class="reader-fallback"><div class="glyph">🪟</div><h2>Couldn't open this one here</h2>
    <p>${esc(why)}. You can still read it on the site.</p>
    <a class="btn" href="${esc(p.url)}" target="_blank" rel="noopener">Read on ${esc(host(p.url))}</a></div>`;
}

async function openReader(p) {
  if (!readerPost) {
    history.pushState({ reader: p.id }, '', location.href);
    readerOpener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  }
  readerPost = p;
  $app.inert = true;   // the feed behind the sheet can't be tabbed into or read out
  $reader.innerHTML = readerShell(p, readerSkeleton());
  $reader.hidden = false;
  document.body.classList.add('no-scroll');
  $reader.querySelector('[data-reader="close"]').focus({ preventScroll: true });

  let article;
  try {
    article = await loadArticle(p);
  } catch (e) {
    if (readerPost !== p) return;
    $reader.querySelector('#reader-body').innerHTML = readerFallback(p, e instanceof TypeError ? 'Could not reach the reader' : e.message);
    $reader.querySelector('.reader-foot').remove();
    return;
  }
  if (readerPost !== p) return;
  const body = $reader.querySelector('#reader-body');
  const frag = sanitizeArticle(article.content, article.url || p.url);
  // A stand-in picture (credited, from Wikipedia) isn't the article's own, so it isn't passed off as one here.
  if (p.image && !p.imageCredit && !frag.querySelector('img')) {
    const hero = document.createElement('img');
    hero.src = p.image; hero.alt = ''; hero.className = 'reader-hero'; hero.referrerPolicy = 'no-referrer';
    frag.prepend(hero);
  }
  body.replaceChildren(frag);
  const minutes = Math.max(1, Math.round((article.length || 0) / 1100));
  const byline = [article.byline || p.author, longDate(p.publishedAt || article.publishedTime), `${minutes} min read`].filter(Boolean);
  $reader.querySelector('#reader-byline').textContent = byline.join(' · ');
}

// Saved posts keep their own copy of the article in IndexedDB, so they stay
// readable after the post rotates out of the feed (or the static build that
// captured it is replaced), and offline.
const articleStore = (() => {
  let dbp = null;
  const db = () => (dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('finsta', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('articles');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  const run = (mode, fn) => db().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction('articles', mode);
    const r = fn(tx.objectStore('articles'));
    tx.oncomplete = () => resolve(r?.result);
    tx.onerror = () => reject(tx.error);
  }));
  return {
    get: (id) => run('readonly', (s) => s.get(id)).catch(() => undefined),
    put: (id, a) => run('readwrite', (s) => s.put(a, id)).catch(() => {}),
    del: (id) => run('readwrite', (s) => s.delete(id)).catch(() => {}),
  };
})();

async function keepArticle(p) {
  if (p.video || p.kind) return;
  try {
    if (await articleStore.get(p.id)) return;
    const a = await fetchArticleRemote(p);
    if (state.saved.has(p.id)) await articleStore.put(p.id, a);
  } catch { /* the reader will try again when it's opened */ }
}

async function loadArticle(p) {
  const kept = await articleStore.get(p.id);
  if (kept) return kept;
  const a = await fetchArticleRemote(p);
  if (state.saved.has(p.id)) articleStore.put(p.id, a);
  return a;
}

// Live server first; on a static host (no API, the 404 comes back as HTML)
// use the copy captured by `npm run build` under articles/.
async function fetchArticleRemote(p) {
  const res = await fetch(`api/article?id=${encodeURIComponent(p.id)}&url=${encodeURIComponent(p.url)}`, { cache: 'no-store' });
  if (/json/i.test(res.headers.get('content-type') || '')) {
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  const built = await fetch(`articles/${encodeURIComponent(p.id)}.json`, { cache: 'no-store' });
  if (!built.ok || !/json/i.test(built.headers.get('content-type') || '')) throw new Error('This article was not captured in the last build');
  return built.json();
}

function closeReader({ pop = true } = {}) {
  if (!readerPost) return;
  readerPost = null;
  $reader.hidden = true;
  $reader.innerHTML = '';
  document.body.classList.remove('no-scroll');
  $app.inert = false;
  if (readerOpener?.isConnected) readerOpener.focus({ preventScroll: true });
  readerOpener = null;
  if (pop && history.state?.reader) history.back();
}

$reader.addEventListener('click', (e) => {
  if (e.target === $reader || e.target.closest('[data-reader="close"]')) closeReader();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeReader(); });
window.addEventListener('popstate', () => closeReader({ pop: false }));

function open(p) {
  if (!state.progress.read.has(p.id)) {
    state.progress.read.add(p.id);
    persistProgress();
    document.getElementById(`post-${p.id}`)?.classList.add('read');
  }
  if (p.video) return playVideo(p);
  openReader(p);
}

// Videos play where they sit, in YouTube's privacy-enhanced player, instead of in the reader.
function playVideo(p) {
  const media = document.querySelector(`#post-${CSS.escape(p.id)} .post-media`);
  if (!media) return window.open(p.url, '_blank', 'noopener');
  if (media.classList.contains('playing')) return;
  const frame = document.createElement('div');
  frame.className = 'post-media video playing';
  frame.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(p.video.youtube)}?autoplay=1&playsinline=1&rel=0&modestbranding=1" title="${esc(p.title)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
  media.replaceWith(frame);
}

let tapTimer = null;
let lastTapId = null;
function onMediaClick(e, p) {
  e.preventDefault();
  if (tapTimer && lastTapId === p.id) {
    clearTimeout(tapTimer);
    tapTimer = null;
    toggleLike(p, { force: true });
    return;
  }
  clearTimeout(tapTimer); // a pending single tap on another post is dropped, not opened late
  lastTapId = p.id;
  tapTimer = setTimeout(() => { tapTimer = null; open(p); }, 260);
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (action === 'reload') return loadFeed();
  if (action === 'refresh') return refreshFeed();
  if (action === 'filter') {
    e.preventDefault();
    const id = el.dataset.topic || null;
    state.topicFilter = id;
    if (id) { state.seenTopics.add(id); persist(); }
    go('home', { top: true });
    return;
  }
  if (action === 'new-edition' && state.pendingFeed) {
    setFeed(state.pendingFeed);
    state.topicFilter = null;
    render();
    window.scrollTo({ top: 0 });
    toast(newPostsLabel(state.feed), 3200);
    return;
  }
  if (action === 'keep-edition') {
    state.pendingDismissed = state.pendingFeed?.generatedAt;
    $view.querySelector('.edition-note')?.remove();
    return;
  }
  if (action === 'resume') {
    const art = document.getElementById(`post-${el.dataset.id}`);
    if (art) {
      art.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -(document.querySelector('.topbar').offsetHeight));
      art.classList.add('flash');
    }
    return;
  }
  if (action === 'jump') {
    e.preventDefault();
    state.topicFilter = null;
    go('home');
    const art = document.getElementById(`post-${el.dataset.id}`);
    if (art) {
      art.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -(document.querySelector('.topbar').offsetHeight));
      art.classList.add('flash');
    }
    return;
  }
  const p = postFromEl(el);
  if (!p) return;
  if (action === 'like') return toggleLike(p);
  if (action === 'save') return toggleSave(p);
  if (action === 'share') return share(p);
  if (action === 'open') { e.preventDefault(); return open(p); }
  if (action === 'media') return onMediaClick(e, p);
  if (action === 'expand') {
    state.expanded.add(p.id);
    el.previousElementSibling?.classList.remove('clamped');
    el.remove();
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id !== 'q') return;
  state.query = e.target.value;
  const grid = $view.querySelector('.grid');
  const tmp = document.createElement('div');
  tmp.innerHTML = renderSearch();
  grid.replaceWith(tmp.querySelector('.grid'));
  $view.querySelector('.empty')?.remove();
  const empty = tmp.querySelector('.empty');
  if (empty) $view.querySelector('.search-bar').insertAdjacentElement('afterend', empty);
});

$refresh.addEventListener('click', refreshFeed);

document.querySelectorAll('.tab').forEach((t) => {
  const v = t.dataset.view;
  t.innerHTML = v === 'me' ? '<div class="me-ring"><div>🪴</div></div>' : I[{ home: 'home', search: 'search', liked: 'heart', saved: 'bookmark' }[v]];
});

function go(view, { top = false } = {}) {
  const same = state.view === view;
  if (state.view === 'home' && !same) state.homeScroll = window.scrollY; // come back to where you were
  state.view = view;
  if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  render();
  window.scrollTo({ top: view === 'home' && !same && !top ? state.homeScroll : 0 });
  // Bring the active story circle into view by scrolling the strip sideways only, never the page.
  const story = $view.querySelector('.story.active');
  const strip = story?.parentElement;
  if (story && strip && (story.offsetLeft < strip.scrollLeft || story.offsetLeft + story.offsetWidth > strip.scrollLeft + strip.clientWidth)) {
    strip.scrollLeft = story.offsetLeft - 12;
  }
  if (view === 'search' && !same) $view.querySelector('#q')?.focus({ preventScroll: true });
}

window.addEventListener('hashchange', () => {
  const v = location.hash.replace('#', '') || 'home';
  if (['home', 'search', 'liked', 'saved', 'me'].includes(v)) go(v);
});

// Preview images: fade in when loaded, swap in the gradient card when broken.
document.addEventListener('load', (e) => {
  if (e.target.tagName === 'IMG' && e.target.closest('.post-media')) e.target.classList.add('loaded');
}, true);
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG') return;
  const fallback = img.dataset.fallback;
  if (fallback && img.getAttribute('src') !== fallback) {
    delete img.dataset.fallback;
    img.src = fallback;   // the feed's own picture was blocked or broken: use the looked-up one
    const fp = postFromEl(img);
    const body = img.closest('.post')?.querySelector('.post-body');
    if (fp?.imageFallback?.credit && body) {
      body.querySelector('.post-credit')?.remove();
      body.querySelector('.post-links')?.insertAdjacentHTML('afterend', renderCredit(fp.imageFallback.credit));
    }
    return;
  }
  const media = img.closest('.post-media');
  if (media?.classList.contains('pictured')) {
    // A practice card's picture failed: back to its own gradient, with its emoji.
    media.classList.remove('pictured');
    media.querySelector('.post-card')?.insertAdjacentHTML('afterbegin', `<div class="emoji">${postFromEl(img)?.emoji || '✨'}</div>`);
    img.remove();
    return;
  }
  const p = postFromEl(img);
  if (media && p && !img.classList.contains('reader-hero')) {
    media.classList.add('square');
    img.outerHTML = renderCard(p, topicOf(p.topic));   // keeps the play button, badges and heart
  } else if (img.closest('.tile') || img.classList.contains('reader-hero')) {
    img.remove();
  }
}, true);

// Progress: a post counts as viewed once most of it has been on screen.
const viewObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  let changed = false;
  for (const e of entries) {
    const id = e.target.dataset.id;
    if (!e.isIntersecting || !id || !state.feed || state.progress.generatedAt !== state.feed.generatedAt) continue;
    if (!state.progress.viewed.has(id) && state.feed.posts.some((p) => p.id === id)) { state.progress.viewed.add(id); changed = true; }
    viewObserver.unobserve(e.target);
  }
  if (changed) {
    renderProgress();
    clearTimeout(viewObserver.t);
    viewObserver.t = setTimeout(persistProgress, 500);
  }
}, { threshold: 0.6 }) : null;
function observePosts() {
  if (!viewObserver || state.view !== 'home') return;
  viewObserver.disconnect();
  for (const el of $view.querySelectorAll('.feed > .post')) if (!state.progress.viewed.has(el.dataset.id)) viewObserver.observe(el);
}

state.view = ['home', 'search', 'liked', 'saved', 'me'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'home';
loadFeed();
