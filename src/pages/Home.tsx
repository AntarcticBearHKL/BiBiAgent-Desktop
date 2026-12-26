import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { call } from '../api';
import { useApp } from '../context';
import type { FeedVideo } from '../types';
import { ErrorBox, SkeletonGrid, VideoGrid, prewarmFeedPreviews } from '../components/Common';
import { prefetchVideo, resetVideoPrefetch } from '../player';
import { preloadedFeedFiltered, takePreloadedFeed } from '../preload';
import { fetchFreshFeed, takeFreshFeed, warmFreshFeeds } from '../feedCache';
import { FEED_ROWS, feedBatchCount, feedColumns, feedViewportParams } from '../feedLayout';
import { feedAllows, feedFilterActive } from '../feedFilter';
import { markFeedCardOpened, recordFeedGroup } from '../feedStats';

/// The desktop home feed is now a sliding window, ported from the mobile
/// feed: one recommendation page is one block, the next block is appended
/// before the viewport reaches it, and the oldest block is released only after
/// the first visible card has moved into a newer block. Releasing a block while
/// it still contains the viewport anchor is what used to make an infinite feed
/// jump to a different place.

const PAGE_SIZE = 30;
/// Four grid rows per mounted block. Block sizes are rounded to whole columns,
/// so an infinite feed never leaves a one-card orphan row at the bottom.
const ROWS_PER_BLOCK = 4;
/// Keep the current block, the one below it, and one block of scrollback.
const WINDOW_BLOCKS = 3;
const PREFETCH_PX = 900;
const SCROLL_IDLE_MS = 140;
/// Only cards currently visible plus about one row below are media-prefetched,
/// and at most this many at a time. Older blocks are unmounted by the sliding
/// window, so their queued prefetch work is dropped on trim/refresh.
const FEED_PREFETCH_CARDS = 6;
const FEED_PREFETCH_AHEAD_PX = 420;
const FEED_PREFETCH_DELAY_MS = 700;

/// Remounts of Home should open a fresh stream. The first entry in a session
/// still consumes the fast startup batch.
let homeVisited = false;

/// Returning to 首页 used to rebuild the stream from the network, which reads
/// as "首页加载太慢" even when the app is warm. Keep the last first screen for
/// a few minutes so the tab returns instantly; 换一换 / the global refresh still
/// asks for new recommendations immediately.
const HOME_REUSE_MS = 5 * 60_000;
let lastFeedSnapshot: FeedVideo[] | null = null;
let lastFeedCursor = 1;
let lastFeedMid: number | null = null;
let lastFeedAt = 0;
let lastFeedWatchedFiltered = false;
let lastFeedTimeFilter = 'off';

type FeedBlock = { id: number; items: FeedVideo[] };
type FeedPage = { items: FeedVideo[]; next: number; has_more: boolean };
type FeedbackReason = 1 | 4;
type FeedbackMark = {
  bvid: string;
  aid: number;
  goto: string;
  mid: number;
  owner: string;
  trackId: string;
  reasonId: FeedbackReason;
  synced: boolean;
};
type FeedbackRpcResult = { ok: boolean; synced: boolean; message: string };

function feedKey(item: FeedVideo): string {
  return `${item.bvid}:${Number(item.cid || 0)}`;
}

function seenKey(item: FeedVideo): string {
  const bvid = String(item?.bvid || '').trim();
  if (bvid) return bvid;
  const aid = Number(item?.aid || 0);
  return aid > 0 ? `av:${aid}` : '';
}

function dedupe(items: FeedVideo[], seen: Set<string>): FeedVideo[] {
  const out: FeedVideo[] = [];
  for (const item of items) {
    const key = seenKey(item);
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  while (seen.size > 2400) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return out;
}

function FeedCardMenu({ item, onFeedback }: {
  item: FeedVideo;
  onFeedback: (item: FeedVideo, reasonId: FeedbackReason) => void;
}) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const openMenu = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      setAnchor({
        top: Math.min(window.innerHeight - 112, rect.bottom + 6),
        right: Math.max(8, window.innerWidth - rect.right),
      });
    }
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setOpen(false);
    };
    const closeMenu = () => setOpen(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('scroll', closeMenu, true);
    window.addEventListener('resize', closeMenu);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true);
      window.removeEventListener('scroll', closeMenu, true);
      window.removeEventListener('resize', closeMenu);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (event: React.MouseEvent, reasonId: FeedbackReason) => {
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    onFeedback(item, reasonId);
  };

  const ownerMid = Number(item.owner_mid || 0);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`feed-card-more${open ? ' open' : ''}`}
        aria-label="不感兴趣"
        aria-haspopup="menu"
        aria-expanded={open}
        title="不感兴趣"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (open) setOpen(false);
          else openMenu();
        }}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <circle cx="5" cy="12" r="1.9" fill="currentColor" />
          <circle cx="12" cy="12" r="1.9" fill="currentColor" />
          <circle cx="19" cy="12" r="1.9" fill="currentColor" />
        </svg>
      </button>
      {open && anchor ? createPortal(
        <div
          ref={menuRef}
          className="feed-card-menu"
          role="menu"
          style={{ top: anchor.top, right: anchor.right }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="feed-card-menu-item"
            onClick={(event) => choose(event, 1)}
          >
            <span className="feed-card-menu-label">内容不感兴趣</span>
            <span className="feed-card-menu-hint">减少类似推荐</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="feed-card-menu-item"
            disabled={!ownerMid}
            onClick={(event) => choose(event, 4)}
          >
            <span className="feed-card-menu-label">不想看此 UP 主</span>
            <span className="feed-card-menu-hint">
              {ownerMid ? `减少「${item.owner || '该 UP 主'}」的内容` : '缺少 UP 主信息'}
            </span>
          </button>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/// Split loaded cards into blocks of complete grid rows. The leftover shorter
/// than one row stays in `pending` until another page can fill it, so a block
/// boundary can never paint an incomplete row.
function splitFullRows(
  items: FeedVideo[],
  columns: number,
  firstId: number,
): { blocks: FeedBlock[]; pending: FeedVideo[]; nextId: number } {
  const width = Math.max(1, columns);
  const blocks: FeedBlock[] = [];
  let id = firstId;
  let index = 0;
  const maxItems = width * ROWS_PER_BLOCK;
  while (items.length - index >= width) {
    const remaining = items.length - index;
    const take = Math.min(maxItems, Math.floor(remaining / width) * width);
    const rows = Math.floor(take / width);
    if (rows < 1) break;
    blocks.push({ id, items: items.slice(index, index + rows * width) });
    id += 1;
    index += rows * width;
  }
  return { blocks, pending: items.slice(index), nextId: id };
}

function rememberCover(pic: string): void {
  if (!pic) return;
  localStorage.setItem('biibiagent:vinyl-cover', pic);
  window.dispatchEvent(new CustomEvent('biibiagent:vinyl-cover', { detail: pic }));
}

function cardsIn(feed: HTMLElement, scroll: HTMLElement): HTMLElement[] {
  const bounds = scroll.getBoundingClientRect();
  const cards: HTMLElement[] = [];
  for (const card of Array.from(feed.querySelectorAll<HTMLElement>('.video-card'))) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom > bounds.top + 2 && rect.top < bounds.bottom - 2) {
      cards.push(card);
    }
  }
  return cards;
}

function topVisibleCard(feed: HTMLElement, scroll: HTMLElement): HTMLElement | null {
  return cardsIn(feed, scroll)[0] ?? null;
}

function focusCard(feed: HTMLElement, scroll: HTMLElement): HTMLElement | null {
  const cards = cardsIn(feed, scroll);
  if (!cards.length) return null;
  const bounds = scroll.getBoundingClientRect();
  const middle = (bounds.top + bounds.bottom) * 0.5;
  let best: HTMLElement | null = null;
  let bestDistance = Infinity;
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    const distance = Math.abs((rect.top + rect.bottom) * 0.5 - middle);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = card;
    }
  }
  return best;
}

export default function Home() {
  const { launch, toast, settings, account } = useApp();
  const firstVisitRef = useRef<boolean | null>(null);
  if (firstVisitRef.current === null) {
    firstVisitRef.current = !homeVisited;
    homeVisited = true;
  }
  const firstVisit = firstVisitRef.current;
  const filterActive = feedFilterActive(settings);
  const needsWatched = Boolean(settings.feed_filter_watched);
  const [filtersReady, setFiltersReady] = useState(!needsWatched);
  const watchedRef = useRef<Set<string>>(new Set());
  const preloadedRef = useRef<FeedVideo[] | null>(null);
  if (preloadedRef.current === null) {
    const reusable = !firstVisit &&
      lastFeedSnapshot &&
      lastFeedSnapshot.length > 0 &&
      lastFeedMid === (account?.mid ?? null) &&
      Date.now() - lastFeedAt < HOME_REUSE_MS
      ? lastFeedSnapshot
      : null;
    preloadedRef.current = firstVisit ? takePreloadedFeed() ?? [] : reusable ?? [];
  }
  const usingLastFeed = preloadedRef.current === lastFeedSnapshot;
  const timeFilter = String(settings.feed_time_filter || 'off');
  const preloadedAlreadyFiltered = firstVisit
    ? preloadedFeedFiltered()
    : usingLastFeed &&
      lastFeedWatchedFiltered === Boolean(settings.feed_filter_watched) &&
      lastFeedTimeFilter === timeFilter;
  const [initial] = useState(() => {
    const seen = new Set<string>();
    const source = filterActive && needsWatched && !preloadedAlreadyFiltered
      ? []
      : (preloadedRef.current || []).filter((item) => (
        filterActive ? feedAllows(item, settings, new Set()) : true
      ));
    const clean = dedupe(source, seen);
    const cursor = usingLastFeed && lastFeedCursor > 0
      ? lastFeedCursor
      : clean.length
        ? Math.ceil(clean.length / PAGE_SIZE) + 1
        : 1;
    if (clean.length) {
      lastFeedSnapshot = clean;
      lastFeedCursor = cursor;
      lastFeedMid = account?.mid ?? null;
      lastFeedAt = Date.now();
      lastFeedWatchedFiltered = Boolean(settings.feed_filter_watched);
      lastFeedTimeFilter = timeFilter;
    }
    return { clean, cursor, seen };
  });
  const [blocks, setBlocks] = useState<FeedBlock[]>(() => (
    initial.clean.length ? [{ id: 0, items: initial.clean }] : []
  ));
  const [loading, setLoading] = useState(() => initial.clean.length === 0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState('');
  const [moreError, setMoreError] = useState('');
  const [videoMarks, setVideoMarks] = useState<Record<string, FeedbackMark>>({});
  const [upMarks, setUpMarks] = useState<Record<string, FeedbackMark>>({});
  const feedRef = useRef<HTMLDivElement>(null);

  const blocksRef = useRef<FeedBlock[]>(blocks);
  const pendingRef = useRef<FeedVideo[]>([]);
  const columnsRef = useRef(0);
  const seen = useRef(initial.seen);
  const cursor = useRef(initial.cursor);
  const nextBlockId = useRef(blocks.length ? 1 : 0);
  const hasMoreRef = useRef(true);
  const loadingRef = useRef(false);
  const generation = useRef(0);
  const loadingToken = useRef(0);
  const anchorRef = useRef<{ key: string; top: number } | null>(null);
  const idleTimer = useRef(0);
  const prefetchAt = useRef(0);
  const prefetchTimer = useRef(0);
  const warmedScroll = useRef(false);
  const initialRecorded = useRef(false);
  const hiddenBvids = useRef<Set<string>>(new Set());
  const hiddenAids = useRef<Set<string>>(new Set());
  const hiddenUps = useRef<Set<number>>(new Set());
  const activeFeedback = useRef<Record<string, boolean>>({});

  const applyCover = useCallback((items: FeedVideo[]) => {
    if (items[0]?.pic) rememberCover(items[0].pic);
  }, []);

  const isSuppressed = useCallback((item: FeedVideo) => {
    const bvid = String(item?.bvid || '').trim();
    if (bvid && hiddenBvids.current.has(bvid)) return true;
    const aid = Number(item?.aid || 0);
    if (aid > 0 && hiddenAids.current.has(String(aid))) return true;
    const mid = Number(item?.owner_mid || 0);
    return mid > 0 && hiddenUps.current.has(mid);
  }, []);

  const allowsItem = useCallback((item: FeedVideo) => (
    feedAllows(item, settings, watchedRef.current) && !isSuppressed(item)
  ), [isSuppressed, settings.feed_filter_watched, settings.feed_time_filter]);

  const feedbackKey = useCallback((mark: FeedbackMark): string => (
    mark.reasonId === 4 && mark.mid > 0 ? `up:${mark.mid}` : `video:${mark.bvid}`
  ), []);

  const submitFeedback = useCallback(async (item: FeedVideo, reasonId: FeedbackReason) => {
    const bvid = String(item?.bvid || '').trim();
    const aid = Number(item?.aid || 0);
    const mid = Number(item?.owner_mid || 0);
    if (!bvid) return;
    const mark: FeedbackMark = {
      bvid,
      aid,
      goto: 'av',
      mid,
      owner: String(item.owner || ''),
      trackId: String(item.track_id || ''),
      reasonId,
      synced: false,
    };
    const key = feedbackKey(mark);
    activeFeedback.current[key] = true;
    if (reasonId === 1) {
      hiddenBvids.current.add(bvid);
      if (aid > 0) hiddenAids.current.add(String(aid));
      setVideoMarks((previous) => ({ ...previous, [bvid]: mark }));
    } else if (mid > 0) {
      hiddenUps.current.add(mid);
      setUpMarks((previous) => ({ ...previous, [String(mid)]: mark }));
    } else {
      hiddenBvids.current.add(bvid);
      if (aid > 0) hiddenAids.current.add(String(aid));
      setVideoMarks((previous) => ({ ...previous, [bvid]: { ...mark, reasonId: 1 } }));
    }
    const upKey = String(mid);
    const updateSynced = (synced: boolean) => {
      if (!activeFeedback.current[key]) return;
      if (reasonId === 1 || mid <= 0) {
        setVideoMarks((previous) => (
          previous[bvid] ? { ...previous, [bvid]: { ...previous[bvid], synced } } : previous
        ));
      } else {
        setUpMarks((previous) => (
          previous[upKey] ? { ...previous, [upKey]: { ...previous[upKey], synced } } : previous
        ));
      }
    };
    const successText = reasonId === 4 && mid > 0
      ? `已反馈：将减少 ${mark.owner || '该 UP 主'} 的内容推荐`
      : '已反馈：将减少此类内容推荐';
    try {
      const result = await call<FeedbackRpcResult>('feed.feedback', {
        action: 'add',
        reason_id: mark.reasonId,
        goto: 'av',
        aid,
        mid,
        track_id: mark.trackId,
        bvid,
      });
      const synced = Boolean(result?.synced);
      updateSynced(synced);
      if (!activeFeedback.current[key]) return;
      if (synced) {
        toast(successText);
      } else {
        const detail = String(result?.message || '').trim();
        toast(`已在本机隐藏${detail ? `（${detail}）` : ''}`);
      }
    } catch (reason: any) {
      updateSynced(false);
      if (!activeFeedback.current[key]) return;
      toast('已在本机隐藏，B站反馈暂不可用');
    }
  }, [feedbackKey, toast]);

  const undoFeedback = useCallback(async (mark: FeedbackMark) => {
    const key = feedbackKey(mark);
    activeFeedback.current[key] = false;
    if (mark.reasonId === 4 && mark.mid > 0) {
      hiddenUps.current.delete(mark.mid);
      setUpMarks((previous) => {
        const next = { ...previous };
        delete next[String(mark.mid)];
        return next;
      });
    } else {
      hiddenBvids.current.delete(mark.bvid);
      if (mark.aid > 0) hiddenAids.current.delete(String(mark.aid));
      setVideoMarks((previous) => {
        const next = { ...previous };
        delete next[mark.bvid];
        return next;
      });
    }
    const action = mark.synced ? 'cancel' : 'restore';
    try {
      const result = await call<FeedbackRpcResult>('feed.feedback', {
        action,
        reason_id: mark.reasonId,
        goto: mark.goto || 'av',
        aid: mark.aid,
        mid: mark.mid,
        track_id: mark.trackId,
        bvid: mark.bvid,
      });
      if (!mark.synced) return;
      if (result?.synced) {
        toast(mark.reasonId === 4 ? '已撤销，恢复显示此 UP 主' : '已撤销反馈');
      } else {
        const detail = String(result?.message || '').trim();
        toast(`已在本机恢复${detail ? `（B站撤销未同步：${detail}）` : ''}`);
      }
    } catch {
      if (mark.synced) toast('已在本机恢复，B站撤销暂不可用');
    }
  }, [feedbackKey, toast]);

  const renderFeedbackMenu = useCallback((item: FeedVideo) => (
    <FeedCardMenu item={item} onFeedback={submitFeedback} />
  ), [submitFeedback]);

  const renderFeedbackOverlay = useCallback((item: FeedVideo) => {
    const bvid = String(item?.bvid || '').trim();
    const mid = Number(item?.owner_mid || 0);
    const mark = (bvid ? videoMarks[bvid] : undefined)
      || (mid > 0 ? upMarks[String(mid)] : undefined);
    if (!mark) return null;
    return (
      <div className="home-feedback-mask">
        <span className="home-feedback-mask-title">
          {mark.reasonId === 4 ? '已减少此 UP 主的内容' : '将减少此类内容推荐'}
        </span>
        <span className="home-feedback-mask-hint">
          {mark.reasonId === 4 ? (mark.owner || item.owner || '') : item.title}
        </span>
        <button
          type="button"
          className="home-feedback-undo"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void undoFeedback(mark);
          }}
        >
          撤销
        </button>
      </div>
    );
  }, [undoFeedback, upMarks, videoMarks]);

  /// Read the local watch ledger again. The mobile feed checks its store for
  /// every incoming page, so a video watched since the feed loaded must not
  /// slip back in through a later recommendation page.
  const syncWatched = useCallback(async () => {
    if (!settings.feed_filter_watched) {
      watchedRef.current = new Set();
      return;
    }
    try {
      const list = await call<string[]>('watch.bvids');
      watchedRef.current = new Set(Array.isArray(list) ? list : []);
    } catch {
      // Keep the last known set when the ledger cannot be read.
    }
  }, [settings.feed_filter_watched]);

  useEffect(() => {
    let cancelled = false;
    if (!needsWatched) {
      watchedRef.current = new Set();
      setFiltersReady(true);
      return () => { cancelled = true; };
    }
    setFiltersReady(false);
    syncWatched().finally(() => {
      if (!cancelled) setFiltersReady(true);
    });
    return () => { cancelled = true; };
  }, [needsWatched, syncWatched]);

  /// Move complete rows out of the pending queue and into mounted blocks.
  /// A remainder shorter than one column stays pending; it is either filled
  /// by the next page or dropped at the true end of the stream.
  const fillBlocks = useCallback(() => {
    const columns = Math.max(1, columnsRef.current || 4);
    let created = 0;
    while (pendingRef.current.length >= columns) {
      const rows = Math.min(ROWS_PER_BLOCK, Math.floor(pendingRef.current.length / columns));
      if (rows < 1) break;
      const items = pendingRef.current.splice(0, rows * columns);
      setBlocks((previous) => [...previous, { id: nextBlockId.current++, items }]);
      prewarmFeedPreviews(items);
      created += 1;
      if (created >= 3) break;
    }
    return created;
  }, []);

  /// Re-split mounted cards after a column change so every block still ends
  /// on a complete grid row.
  const reflowBlocks = useCallback((columns: number) => {
    // Keep the initial block id across the first column measurement. The
    // preloaded feed starts as one block and is re-split into full rows here;
    // if the id changed, `feed-block-initial` would be lost and the entrance
    // animation would either vanish or move to whichever block becomes first.
    const hasInitial = blocksRef.current[0]?.id === 0;
    const all = [...blocksRef.current.flatMap((block) => block.items), ...pendingRef.current];
    const split = splitFullRows(all, columns, hasInitial ? 0 : nextBlockId.current);
    nextBlockId.current = split.nextId;
    pendingRef.current = split.pending;
    blocksRef.current = split.blocks;
    setBlocks(split.blocks);
  }, []);

  const loadPage = useCallback(async (first = false) => {
    if (loadingRef.current || !hasMoreRef.current) return;
    const stream = generation.current;
    const token = ++loadingToken.current;
    loadingRef.current = true;
    if (first) {
      setLoading(true);
      setError('');
    } else {
      setLoadingMore(true);
    }
    setMoreError('');
    try {
      let appended = false;
      // A recommendation page can repeat a video the previous pages already
      // showed, and filters / local negative feedback can shrink it to a
      // handful of cards, so fetch a few more pages before accepting a short
      // block. The engine now sends `last_showlist`; this loop covers transient
      // overlap and locally suppressed cards.
      const suppressed = hiddenBvids.current.size > 0
        || hiddenAids.current.size > 0
        || hiddenUps.current.size > 0;
      const attempts = filterActive || suppressed ? 8 : 4;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (needsWatched) await syncWatched();
        const viewport = feedViewportParams(
          window.innerWidth,
          window.innerHeight,
          columnsRef.current || feedColumns(),
        );
        const page = await call<FeedPage>('feed.page', {
          fresh: cursor.current,
          ...viewport,
        });
        if (stream !== generation.current) return;
        const next = Number(page?.next || 0);
        cursor.current = next > cursor.current ? next : cursor.current + 1;
        const clean = dedupe(
          (Array.isArray(page?.items) ? page.items : []).filter(allowsItem),
          seen.current,
        );
        if (page?.has_more === false) {
          hasMoreRef.current = false;
          setHasMore(false);
        }
        if (clean.length) {
          recordFeedGroup(
            clean,
            first ? 'home_initial' : 'home_more',
            first ? '首页推荐' : '加载更多',
          );
          pendingRef.current.push(...clean);
          if (first) applyCover(clean);
          if (fillBlocks() > 0) {
            appended = true;
            break;
          }
        }
        if (page?.has_more === false) {
          // Keep any complete final rows; a shorter-than-one-row remainder is
          // intentionally hidden so the feed never ends on a ragged row.
          if (fillBlocks() > 0) appended = true;
          break;
        }
      }
      if (!appended && first) {
        setError(filterActive
          ? '当前筛选下暂时没有新视频，可以放宽筛选或刷新'
          : '推荐流为空，请稍后重试');
      }
      if (!appended && !first) {
        setMoreError(filterActive ? '当前筛选下没有更多内容' : '暂时没有更多新内容');
      }
    } catch (reason: any) {
      if (stream === generation.current) {
        const message = reason?.message || String(reason);
        if (first || !blocksRef.current.length) setError(message);
        else setMoreError(message);
      }
    } finally {
      if (stream === generation.current && token === loadingToken.current) {
        loadingRef.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [applyCover, allowsItem, filterActive, needsWatched, syncWatched]);

  const trimFront = useCallback(() => {
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (!feed || !scroll) return;
    if (blocksRef.current.length <= WINDOW_BLOCKS) return;
    const blockEls = Array.from(feed.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains('feed-block'),
    );
    if (blockEls.length <= WINDOW_BLOCKS) return;
    const top = topVisibleCard(feed, scroll);
    const focus = focusCard(feed, scroll);
    if (!top || !focus) return;
    // Never release a block that still contains the first visible card or the
    // card nearest the viewport centre. This is the guard that keeps an older
    // block from being unloaded while the user is still looking at it.
    let remove = 0;
    const limit = blockEls.length - WINDOW_BLOCKS;
    while (remove < limit) {
      const candidate = blockEls[remove];
      if (!candidate) break;
      if (candidate.contains(top) || candidate.contains(focus)) break;
      // A hover preview owns a live <video>; unmounting it would flash the
      // cover and interrupt the preview the user is watching.
      if (candidate.querySelector('.video-card:hover, video.card-preview')) break;
      remove += 1;
    }
    if (!remove) return;
    const key = top.dataset.feedKey;
    if (!key) return;
    anchorRef.current = { key, top: top.getBoundingClientRect().top };
    resetVideoPrefetch();
    setBlocks((previous) => (previous.length > WINDOW_BLOCKS ? previous.slice(remove) : previous));
  }, []);

  const prefetchWindow = useCallback(() => {
    if (document.hidden) return;
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (!feed || !scroll) return;
    const bounds = scroll.getBoundingClientRect();
    const cards = Array.from(feed.querySelectorAll<HTMLElement>('.video-card[data-feed-key]'));
    let started = 0;
    for (const card of cards) {
      if (started >= FEED_PREFETCH_CARDS) break;
      const rect = card.getBoundingClientRect();
      if (rect.bottom < bounds.top - 60) continue;
      if (rect.top > bounds.bottom + FEED_PREFETCH_AHEAD_PX) break;
      const [bvid, cid] = (card.dataset.feedKey || '').split(':');
      if (!bvid) continue;
      if (prefetchVideo(bvid, Number(cid || 0))) started += 1;
    }
  }, []);

  const onScroll = useCallback(() => {
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (!feed || !scroll) return;
    const now = Date.now();
    const nearBottom =
      scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - PREFETCH_PX;
    if (nearBottom && now - prefetchAt.current > 250 && hasMoreRef.current && !loadingRef.current) {
      prefetchAt.current = now;
      void loadPage(false);
    }
    window.clearTimeout(idleTimer.current);
    window.clearTimeout(prefetchTimer.current);
    idleTimer.current = window.setTimeout(() => {
      idleTimer.current = 0;
      trimFront();
      prefetchTimer.current = window.setTimeout(prefetchWindow, 350);
    }, SCROLL_IDLE_MS);
  }, [loadPage, prefetchWindow, trimFront]);

  const resetStream = useCallback((batch: FeedVideo[]) => {
    generation.current += 1;
    loadingToken.current += 1;
    loadingRef.current = false;
    // Keep the stream's seen ledger across refreshes. The server also receives
    // every shown card in `last_showlist`; the local ledger is the second line
    // of defence against repeats when a response overlaps or arrives late.
    const clean = dedupe(batch.filter(allowsItem), seen.current);
    if (clean.length) recordFeedGroup(clean, 'home_refresh', '换一批');
    const split = splitFullRows(clean, Math.max(1, columnsRef.current || feedColumns()), 0);
    cursor.current = clean.length ? Math.ceil(clean.length / PAGE_SIZE) + 1 : 1;
    if (clean.length) {
      lastFeedSnapshot = clean;
      lastFeedCursor = cursor.current;
      lastFeedMid = account?.mid ?? null;
      lastFeedAt = Date.now();
      lastFeedWatchedFiltered = Boolean(settings.feed_filter_watched);
      lastFeedTimeFilter = String(settings.feed_time_filter || 'off');
    }
    nextBlockId.current = split.nextId;
    pendingRef.current = split.pending;
    hasMoreRef.current = true;
    setHasMore(true);
    window.clearTimeout(prefetchTimer.current);
    resetVideoPrefetch();
    setBlocks(split.blocks);
    setLoading(false);
    setLoadingMore(false);
    setError('');
    setMoreError('');
    if (clean.length) applyCover(clean);
    prewarmFeedPreviews(clean);
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (scroll) scroll.scrollTop = 0;
  }, [
    applyCover,
    allowsItem,
    account?.mid,
    settings.feed_filter_watched,
    settings.feed_time_filter,
  ]);

  const countUnseen = useCallback((items: FeedVideo[]) => {
    let count = 0;
    const batchSeen = new Set<string>();
    for (const item of items) {
      if (!allowsItem(item)) continue;
      const key = seenKey(item);
      if (!key || seen.current.has(key) || batchSeen.has(key)) continue;
      batchSeen.add(key);
      count += 1;
    }
    return count;
  }, [allowsItem]);

  const refresh = useCallback(async () => {
    if (needsWatched) await syncWatched();
    const needed = feedBatchCount();
    const columns = Math.max(1, columnsRef.current || feedColumns());
    const accept = async (data: FeedVideo[]): Promise<boolean> => {
      const allowed = data.filter(allowsItem);
      const fresh = countUnseen(allowed);
      if (fresh <= 0) return false;
      resetStream(allowed);
      if (fresh < columns) await loadPage(true);
      return true;
    };
    // Cached refresh batches can be stale or mostly duplicates if the account
    // switched, so skip any batch with nothing unseen left.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cached = takeFreshFeed(needed);
      if (!cached) break;
      if (await accept(cached)) {
        warmFreshFeeds(2).catch(() => {});
        return;
      }
    }
    setLoading(true);
    setError('');
    try {
      const data = await fetchFreshFeed('refresh');
      if (!(await accept(data))) {
        resetStream([]);
        await loadPage(true);
      }
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setLoading(false);
      warmFreshFeeds(2).catch(() => {});
    }
  }, [allowsItem, countUnseen, loadPage, needsWatched, resetStream, syncWatched]);

  const startedRef = useRef(false);
  useEffect(() => {
    if (!filtersReady || startedRef.current) return;
    startedRef.current = true;
    if (blocksRef.current.length) return;
    if (firstVisit) void loadPage(true);
    else void refresh();
  }, [filtersReady, firstVisit, loadPage, refresh]);

  // Keep enough blocks mounted to cover the viewport and one screen below it.
  useEffect(() => {
    if (!blocks.length) return;
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (!scroll) return;
    const short = scroll.scrollHeight <= scroll.clientHeight + 240;
    const nearBottom =
      scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - PREFETCH_PX;
    // Do not fetch the next page just because only one block is mounted. The
    // first block can already fill the viewport; an immediate second request
    // used to compete with its covers on the first paint.
    if ((short || nearBottom) && hasMoreRef.current && !loadingRef.current) {
      void loadPage(false);
    }
  }, [blocks, loadPage]);

  useLayoutEffect(() => {
    const feed = feedRef.current;
    const grid = feed?.querySelector<HTMLElement>('.video-grid');
    if (!grid) return;
    blocksRef.current = blocks;
    const measure = () => {
      const tracks = getComputedStyle(grid).gridTemplateColumns;
      const count = tracks && tracks !== 'none'
        ? tracks.split(/\s+/).filter(Boolean).length
        : 0;
      if (!count || count === columnsRef.current) return;
      columnsRef.current = count;
      reflowBlocks(count);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [blocks.length, reflowBlocks]);

  useLayoutEffect(() => {
    blocksRef.current = blocks;
    const anchor = anchorRef.current;
    if (!anchor) return;
    anchorRef.current = null;
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (!feed || !scroll) return;
    const target = Array.from(feed.querySelectorAll<HTMLElement>('[data-feed-key]')).find(
      (node) => node.dataset.feedKey === anchor.key,
    );
    if (!target) return;
    // The layout effect runs before paint. Re-align the same card to the
    // viewport position it had before the first block was unloaded, so the
    // feed never visibly jumps to a different place.
    const delta = target.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) scroll.scrollTop += delta;
  }, [blocks]);

  useEffect(() => {
    const feed = feedRef.current;
    const scroll = feed?.closest('.page') as HTMLElement | null;
    if (!scroll) return;
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroll.removeEventListener('scroll', onScroll);
      window.clearTimeout(idleTimer.current);
      idleTimer.current = 0;
    };
  }, [onScroll, blocks.length > 0]);

  // The first scroll of a freshly mounted feed can pay a one-frame
  // layerisation/backdrop-filter cost. Set a small offset and reset it in the
  // same task: no frame is painted between the two writes, but the compositor
  // builds the scroll/backdrop surfaces before the user touches the wheel.
  useEffect(() => {
    if (warmedScroll.current || !blocks.length) return;
    warmedScroll.current = true;
    const warm = (offset: number) => {
      const scroll = feedRef.current?.closest('.page') as HTMLElement | null;
      if (!scroll || scroll.scrollTop !== 0) return;
      scroll.scrollTop = offset;
      scroll.scrollTop = 0;
    };
    const first = window.setTimeout(() => warm(60), 450);
    // A second pass after covers have decoded warms the next row's backdrop
    // surface without painting an intermediate frame.
    const second = window.setTimeout(() => warm(180), 1200);
    return () => {
      window.clearTimeout(first);
      window.clearTimeout(second);
    };
  }, [blocks.length]);

  useEffect(() => {
    const onRefresh = () => refresh();
    window.addEventListener('biibiagent:refresh', onRefresh);
    return () => window.removeEventListener('biibiagent:refresh', onRefresh);
  }, [refresh]);

  // Feed media prefetch follows the mounted sliding window: after a block is
  // added (and after scroll settles) warm the few cards at/near the viewport.
  useEffect(() => {
    if (!blocks.length) return;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = window.setTimeout(prefetchWindow, FEED_PREFETCH_DELAY_MS);
    return () => {
      window.clearTimeout(prefetchTimer.current);
      prefetchTimer.current = 0;
    };
  }, [blocks, prefetchWindow]);

  useEffect(() => () => {
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = 0;
    resetVideoPrefetch();
  }, []);

  useEffect(() => {
    // Preload the first few hover previews of the block below the viewport,
    // after the first screen has painted. `video.preview` is a network call
    // and must not compete with the initial cover batch.
    const last = blocks[blocks.length - 1];
    const timer = last
      ? window.setTimeout(() => prewarmFeedPreviews(last.items), 1_000)
      : 0;
    applyCover(blocks[0]?.items ?? []);
    // Only for the initial preloaded batch; later blocks are warmed when they
    // are appended by `loadPage`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => window.clearTimeout(timer);
  }, []);

  // The startup batch consumed from the boot preloader is the first loaded
  // block of the home stream. Re-entering Home within the reuse window keeps
  // the same items (and their group id), so this only records once.
  useEffect(() => {
    if (initialRecorded.current) return;
    initialRecorded.current = true;
    if (!usingLastFeed && initial.clean.length) {
      recordFeedGroup(initial.clean, 'home_initial', '首页初始加载');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const retryInitial = useCallback(() => {
    setError('');
    void loadPage(true);
  }, [loadPage]);

  const retryMore = useCallback(() => {
    setMoreError('');
    void loadPage(false);
  }, [loadPage]);

  const play = (item: FeedVideo, newWindow = false) => {
    const aid = Number(item.aid || 0);
    if (aid > 0) void call('feed.click', { aid }).catch(() => {});
    void markFeedCardOpened(item);
    launch({
      bvid: item.bvid,
      cid: item.cid,
      aid: item.aid,
      title: item.title,
      cover: item.pic,
      owner: item.owner,
      duration: item.duration,
    }, newWindow).catch((error) => toast(error.message, true));
  };

  return (
    <>
      {error && !blocks.length ? <ErrorBox error={error} onRetry={retryInitial} /> : null}
      {loading && !blocks.length ? <SkeletonGrid count={FEED_ROWS * 5} /> : null}
      {blocks.length ? (
        <div ref={feedRef} className="home-feed">
          {blocks.map((block) => (
            <div
              className={`feed-block${block.id === 0 ? ' feed-block-initial' : ''}`}
              key={block.id}
            >
              <VideoGrid
                items={block.items}
                onPlay={play}
                renderAction={renderFeedbackMenu}
                renderOverlay={renderFeedbackOverlay}
              />
            </div>
          ))}
          {loadingMore ? (
            <div className="feed-tail">
              <span className="spinner" aria-hidden="true" />
              <span>正在加载下一段…</span>
            </div>
          ) : null}
          {moreError && !loadingMore ? (
            <div className="feed-tail error">
              <span>{moreError}</span>
              <button className="btn sm" onClick={retryMore}>重试</button>
            </div>
          ) : null}
          {!hasMore && !loadingMore ? <div className="feed-end">我是有底线的</div> : null}
        </div>
      ) : null}
    </>
  );
}
