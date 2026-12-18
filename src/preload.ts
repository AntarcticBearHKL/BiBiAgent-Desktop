import { call, callRaw, cardCover, cover } from './api';
import { feedAllows, feedFilterActive } from './feedFilter';
import { clearPageCache, putPageCache } from './pageCache';
import { resetFreshFeedCache, warmFreshFeeds } from './feedCache';
import { feedBatchCount, feedViewportParams, STARTUP_FEED_COUNT } from './feedLayout';
import type { Account, FeedVideo, Settings } from './types';

export interface BootstrapData {
  version?: string;
  settings: Settings;
  account: Account | null;
  sessionReady?: boolean;
  sessionError?: string;
}

export interface PreloadData {
  bootstrap: BootstrapData;
  feed: FeedVideo[];
  hot: Array<{ keyword: string; show_name: string }>;
  history: string[];
  feedError: string;
  /// The saved session was explicitly rejected by the server. The gate must
  /// show the QR login instead of entering with a dead account.
  sessionExpired: boolean;
}

export interface PreloadProgress {
  value: number;
  step: string;
}

let cachedFeed: FeedVideo[] | null = null;
/// True when `cachedFeed` already went through the home feed's watched/time
/// filters. Home can then use it on the first visit even when 过滤看过的 is on.
let cachedFeedFiltered = false;
let cachedSearch: {
  hot: Array<{ keyword: string; show_name: string }>;
  history: string[];
} | null = null;

/// The home page consumes the gate's feed exactly once, so entering the shell
/// never shows a skeleton or a second network round-trip. The cache is kept for
/// the lifetime of the window so StrictMode's double mount (dev) is harmless.
export function takePreloadedFeed(): FeedVideo[] | null {
  return cachedFeed;
}

/// Whether the cached first feed already respects the watched/time filters.
export function preloadedFeedFiltered(): boolean {
  return cachedFeedFiltered;
}

export function takePreloadedSearch() {
  return cachedSearch;
}

/// Drop every preloaded snapshot when the account changes. Page data is
/// one-shot and memory-only, but the shell-level feed/search snapshots can also
/// outlive a logout, so clear those too.
export function clearPreloadedData(): void {
  cachedFeed = null;
  cachedFeedFiltered = false;
  cachedSearch = null;
  resetFreshFeedCache();
  clearPageCache();
}

/// After a QR login the gate reloads the recommendation once with the new
/// session, so the first screen is already the signed-in feed rather than the
/// anonymous one that was fetched while waiting for the scan. The whole
/// post-login warm-up runs before `onEnter`, so the shell never starts a page
/// or player initialization the boot screen could have finished.
export async function refreshFeedAfterLogin(
  account?: Account | null,
  report: (progress: PreloadProgress) => void = () => {},
): Promise<FeedVideo[]> {
  // Always fetch a fresh signed-in feed; a page-cache entry from the anonymous
  // preload must not be served here.
  resetFreshFeedCache();
  report({ value: 0.06, step: '正在加载登录后的首页推荐…' });
  const feed = await callRaw<FeedVideo[]>('feed.home', {
    reason: 'init',
    count: STARTUP_FEED_COUNT,
    ...feedViewportParams(),
  });
  if (feed[0]?.pic) {
    localStorage.setItem('bibiagent:vinyl-cover', feed[0].pic);
  }
  if (feed.length) {
    cachedFeed = feed;
    cachedFeedFiltered = false;
  }
  report({ value: 0.32, step: '正在加载登录后的首页预览…' });
  const covers = feed.slice(0, BOOT_COVER_COUNT).map((item) => cardCover(item.pic)).filter(Boolean);
  await Promise.all(covers.map(waitImage));
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }
  report({ value: 0.55, step: '正在预载登录后的页面数据…' });
  await warmBeforeEnter(account ?? null, report, 0.55, 0.36);
  report({ value: 0.93, step: '正在预热播放器…' });
  await waitEngineWarm(report, 0.93, 0.985);
  report({ value: 1, step: '全部准备完成' });
  return feed;
}

function waitImage(url: string): Promise<void> {
  if (!url) return Promise.resolve();
  return new Promise((resolve) => {
    const image = new Image();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      image.onload = null;
      image.onerror = null;
      resolve();
    };
    image.onload = finish;
    image.onerror = finish;
    image.referrerPolicy = 'no-referrer';
    image.src = url;
    setTimeout(finish, 1600);
  });
}

const COVER_KEYS = ['pic', 'cover', 'face', 'avatar', 'images', 'image', 'keyframe'] as const;

/// Pull a small number of image URLs out of a page response. Only known image
/// fields are followed, so titles, descriptions and video URLs are never
/// mistaken for covers.
function collectCovers(value: any, out: string[], cap: number): void {
  const seen = new Set<any>();
  const walk = (node: any, depth: number) => {
    if (!node || out.length >= cap || depth > 5) return;
    if (typeof node === 'string') {
      if (/^https?:\/\//i.test(node)) out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const row of node.slice(0, 6)) {
        walk(row, depth + 1);
        if (out.length >= cap) return;
      }
      return;
    }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const key of COVER_KEYS) {
      if (key in node) walk(node[key], depth + 1);
      if (out.length >= cap) return;
    }
  };
  walk(value, 0);
}

interface PreloadJob {
  method: string;
  params: Record<string, any>;
  timeout?: number;
}

async function prefetchPage(job: PreloadJob): Promise<any | null> {
  const request = callRaw<any>(job.method, job.params);
  // A slow page must not hold boot forever, but its answer is still useful:
  // keep the request alive and cache it if it arrives after this job's slot.
  // Boot keeps warming other pages for several more seconds, so the entry
  // hand-off usually finds even the timed-out rows in the cache.
  request
    .then((data) => {
      if (data !== null && data !== undefined) {
        putPageCache(job.method, job.params, data);
      }
    })
    .catch(() => {});
  try {
    const data = await withTimeout<any>(request, job.timeout ?? 5000, null);
    if (data === null || data === undefined) return null;
    putPageCache(job.method, job.params, data);
    return data;
  } catch {
    return null;
  }
}

/// Warm every page's default first view while the login / boot panel is still
/// on screen. Data is put into the one-shot page cache; images are warmed for
/// the first cards so the first paint is complete instead of filling in.
export async function preloadPages(
  account: Account | null,
  onProgress?: (done: number, total: number) => void,
  onCovers?: (done: number, total: number) => void,
): Promise<void> {
  const jobs: PreloadJob[] = [];
  if (account) {
    jobs.push(
      { method: 'favorites.folders.all', params: {} },
      { method: 'history.list', params: { max: 100, viewAt: 0 } },
      { method: 'downloads.list', params: {} },
      { method: 'dynamic.list', params: { offset: '', type: 'all' } },
      { method: 'messages.unread', params: {} },
      { method: 'messages.list', params: { kind: 'reply' } },
    );
  } else {
    jobs.push({ method: 'downloads.list', params: {} });
  }
  jobs.push(
    { method: 'regions.latest', params: { rid: 1, page: 1, ps: 24 } },
    { method: 'pgc.timeline', params: {} },
    { method: 'live.index', params: {} },
    { method: 'fish.state', params: {} },
    { method: 'fish.agent.info', params: {} },
  );
  if (account) {
    jobs.push(
      { method: 'messages.dm.sessions', params: {} },
      // `account.nav` is checked exactly once by `preloadAll`; repeating it
      // here put a second 0.6–1.6s server call on the boot path.
      { method: 'member.vip', params: {}, timeout: 6000 },
    );
  }
  let done = 0;
  const warmed: any[] = [];
  // The boot screen owns the network once the home feed and its covers are
  // done, so six page jobs can run at once without slowing the first paint.
  let jobCursor = 0;
  const jobWorker = async () => {
    while (true) {
      const index = jobCursor;
      jobCursor += 1;
      if (index >= jobs.length) return;
      const data = await prefetchPage(jobs[index]);
      if (data !== null) warmed.push(data);
      done += 1;
      onProgress?.(done, jobs.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(6, jobs.length) }, () => jobWorker()),
  );

  const urls: string[] = [];
  for (const data of warmed) collectCovers(data, urls, 6);
  const covers = [...new Set(urls)].slice(0, 32).map((url) => cardCover(url)).filter(Boolean);
  let coverCursor = 0;
  let coverDone = 0;
  const coverWorker = async () => {
    while (true) {
      const index = coverCursor;
      coverCursor += 1;
      if (index >= covers.length) return;
      await waitImage(covers[index]);
      coverDone += 1;
      onCovers?.(coverDone, covers.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(8, covers.length) }, () => coverWorker()),
  );
}

/// Warm everything that is not the home feed while the boot screen is still
/// visible. Search, page data and the refresh buffer start together; the first
/// screen's covers are already done by the time this phase begins.
async function warmBeforeEnter(
  account: Account | null,
  report: (progress: PreloadProgress) => void,
  base: number,
  span: number,
): Promise<void> {
  const search = Promise.all([
    withTimeout(call<Array<{ keyword: string; show_name: string }>>('search.hot').catch(() => []), 4000, []),
    withTimeout(call<string[]>('search.history.get').catch(() => []), 4000, []),
  ])
    .then(([hot, history]) => {
      putPageCache('search.hot', {}, hot);
      putPageCache('search.history.get', {}, history);
      cachedSearch = { hot, history };
    })
    .catch(() => {});
  // The refresh buffer is two full feed batches. Fetch it beside the page
  // jobs instead of adding its two round-trips after them; both are cached
  // before entry, so the first 换一换 is also a pure cache hit.
  const fresh = warmFreshFeeds(2).catch(() => {});

  await preloadPages(
    account,
    (done, total) => {
      report({
        value: base + span * 0.82 * (total ? done / total : 1),
        step: `正在预载页面数据 ${done}/${total}…`,
      });
    },
    (done, total) => {
      report({
        value: base + span * (0.82 + 0.18 * (total ? done / total : 1)),
        step: `正在预载页面封面 ${done}/${total}…`,
      });
    },
  );
  await search;
  await fresh;
  report({ value: base + span, step: '正在准备首页刷新缓存…' });
}

/// The engine starts its shader/font/hwdecode/GPU warm-up in parallel with the
/// feed. Wait for the real completion flag so entering the shell cannot race a
/// half-warmed player. A dead warm-up thread must not hold boot forever.
async function waitEngineWarm(
  report: (progress: PreloadProgress) => void,
  base: number,
  end: number,
): Promise<void> {
  const started = performance.now();
  for (;;) {
    try {
      const status = await callRaw<{ ready: boolean; done: number; total: number; step?: string }>('app.warmup');
      if (status?.ready) {
        report({ value: end, step: '播放器预热完成' });
        return;
      }
      const fraction = status?.total ? Math.min(0.95, status.done / status.total) : 0;
      report({
        value: base + (end - base) * fraction,
        step: status?.step || '正在预热播放器…',
      });
    } catch {
      /* engine socket may be briefly unavailable; retry below */
    }
    if (performance.now() - started > 15_000) {
      report({ value: end, step: '播放器预热超时，已继续启动' });
      return;
    }
    await delay(120);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/// The home grid shows the 480px rendition first (the same `cardCover` URL
/// `CoverImage` asks for), so the boot screen warms exactly that URL. A failed
/// thumbnail falls back to the full cover; both are best-effort with a short
/// timeout so one dead CDN edge cannot hold the shell forever.
const COVER_TIMEOUT_MS = 3000;
const COVER_CONCURRENCY = 10;
/// The boot screen waits for every card that can be on the first screen. Each
/// load is already bounded by `COVER_TIMEOUT_MS`, so no separate overall budget
/// is needed; entering with half a row of empty boxes was the visible cost.
const BOOT_COVER_COUNT = 12;

function loadCoverImage(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!url) {
      resolve(true);
      return;
    }
    const image = new Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve(ok);
    };
    const timer = window.setTimeout(() => finish(false), COVER_TIMEOUT_MS);
    image.referrerPolicy = 'no-referrer';
    image.decoding = 'async';
    image.onload = () => {
      const decoded = image.decode?.();
      if (decoded) decoded.then(() => finish(true)).catch(() => finish(true));
      else finish(true);
    };
    image.onerror = () => finish(false);
    image.src = url;
  });
}

/// Wait for every cover of the first home batch before the shell enters. The
/// grid renders those exact URLs from the HTTP cache, so the first frame has
/// all previews instead of a row of empty boxes filling in one by one.
async function preloadFeedCovers(
  feed: FeedVideo[],
  report: (progress: PreloadProgress) => void,
  base: number,
  span: number,
): Promise<void> {
  const targets = feed
    .slice(0, BOOT_COVER_COUNT)
    .map((item) => ({
      thumb: cardCover(item.pic || ''),
      full: cover(item.pic || ''),
    }))
    .filter((target) => target.thumb || target.full);
  const total = targets.length;
  if (!total) return;
  let done = 0;
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= total) return;
      const target = targets[index];
      let ok = await loadCoverImage(target.thumb);
      if (!ok && target.full && target.full !== target.thumb) {
        ok = await loadCoverImage(target.full);
      }
      done += 1;
      report({
        value: base + span * (done / total),
        step: `正在加载首页预览 ${done}/${total}…`,
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(COVER_CONCURRENCY, total) }, () => worker()),
  );
}

async function bootstrapWithRetry(report: (progress: PreloadProgress) => void): Promise<BootstrapData> {
  let lastError: any = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return await call<BootstrapData>('app.bootstrap');
    } catch (error: any) {
      lastError = error;
      report({
        value: Math.min(0.12, 0.04 + attempt * 0.004),
        step: '正在启动视频引擎…',
      });
      await delay(500);
    }
  }
  throw lastError || new Error('视频引擎启动超时');
}

/// Load the home page and every default page view before the saved account
/// enters. The boot screen is the only place allowed to pay first-start work:
/// feed, covers, search, page caches, refresh buffer and the engine's player
/// warm-up all finish here, so the shell only consumes cached results.
export async function preloadAll(
  report: (progress: PreloadProgress) => void,
  onBootstrap?: (bootstrap: BootstrapData) => void,
): Promise<PreloadData> {
  report({ value: 0.04, step: '正在连接视频引擎…' });
  const bootstrap = await bootstrapWithRetry(report);
  onBootstrap?.(bootstrap);
  report({
    value: 0.16,
    step: bootstrap.account ? `正在恢复 ${bootstrap.account.uname} 的账号…` : '正在准备登录…',
  });

  let feed: FeedVideo[] = [];
  let feedError = '';
  // The account check is independent of the feed. Start it now and await it
  // after the feed so the two server calls overlap instead of serialising.
  const navCheck = bootstrap.account
    ? call<any>('account.nav')
        .then((nav) => ({ nav }))
        .catch(() => null)
    : Promise.resolve(null);
  report({ value: 0.30, step: '正在加载首页推荐…' });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      feed = await callRaw<FeedVideo[]>('feed.home', {
        reason: 'init',
        count: STARTUP_FEED_COUNT,
        ...feedViewportParams(),
      });
      if (feed.length) break;
    } catch (error: any) {
      feedError = error?.message || String(error);
    }
  }

  // Exactly one server-side account check for the whole boot. The page
  // preloader used to repeat it, which added a second 0.6–1.6s call to the
  // critical path. A transient failure keeps the saved account; only an
  // explicit NotLoggedIn logs out.
  let sessionExpired = false;
  if (bootstrap.account) {
    report({ value: 0.50, step: `正在确认 ${bootstrap.account.uname} 的账号…` });
    const result = await navCheck;
    if (result?.nav?.NotLoggedIn) {
      await call('login.logout').catch(() => {});
      bootstrap.account = null;
      sessionExpired = true;
    }
  }

  // The home page's own filters (过滤看过的 / 时间筛选) are applied here too:
  // otherwise the boot screen preloads a feed the home page immediately throws
  // away, and the user enters to a skeleton while it fetches again.
  let feedFiltered = false;
  if (feed.length && feedFilterActive(bootstrap.settings)) {
    let watched = new Set<string>();
    let watchedReady = !bootstrap.settings.feed_filter_watched;
    if (bootstrap.settings.feed_filter_watched) {
      report({ value: 0.52, step: '正在读取观看记录…' });
      try {
        const list = await call<string[]>('watch.bvids');
        watched = new Set(Array.isArray(list) ? list : []);
        watchedReady = true;
      } catch {
        /* Keep the raw feed; Home will retry the filtered load after entry. */
      }
    }
    if (watchedReady) {
      feed = feed.filter((item) => feedAllows(item, bootstrap.settings, watched));
      feedFiltered = true;
    }
  }
  cachedFeedFiltered = feedFiltered;

  if (feed[0]?.pic) {
    localStorage.setItem('bibiagent:vinyl-cover', feed[0].pic);
  }
  if (feed.length) {
    report({ value: 0.54, step: '正在加载首页预览…' });
    await preloadFeedCovers(feed, report, 0.54, 0.16);
  }
  // The cards' names are part of the feed payload; waiting for the bundled
  // font keeps the first paint from swapping from a fallback face.
  report({ value: 0.71, step: '正在准备字体…' });
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }
  report({ value: 0.72, step: '正在预载其他页面…' });
  await warmBeforeEnter(bootstrap.account, report, 0.72, 0.20);
  report({ value: 0.93, step: '正在预热播放器…' });
  await waitEngineWarm(report, 0.93, 0.985);
  cachedFeed = feed;
  report({
    value: 1,
    step: feed.length
      ? '全部准备完成'
      : feedError
        ? '首页加载失败，可重试或以游客进入'
        : '首页暂时没有内容',
  });
  return {
    bootstrap,
    feed,
    hot: cachedSearch?.hot ?? [],
    history: cachedSearch?.history ?? [],
    feedError,
    sessionExpired,
  };
}
