import React, { useCallback, useEffect, useRef, useState } from 'react';
import { call, cardCover, formatDuration } from '../api';
import { launchPlayer } from '../player';
import type { RecGroup, RecItem } from '../types';

/// "看了多久" in plain language. Uses the video position recorded by the
/// native player (the furthest point reached), not wall-clock time.
export function watchedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  if (seconds <= 0) return '';
  return formatDuration(seconds);
}

/// One recommendation group card. Clicking an item marks it opened via
/// `fish.rec.open` and launches the native player; the card updates the
/// opened count and watched progress as the player writes its watch ledger.
export function RecGroupCard({
  groupId,
  initial,
  polling = false,
  idleLabel = '点击观看',
  onChanged,
}: {
  groupId: number;
  initial?: RecGroup | null;
  polling?: boolean;
  idleLabel?: string;
  onChanged?: () => void;
}) {
  const [group, setGroup] = useState<RecGroup | null>(initial || null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const initialKey = initial ? JSON.stringify(initial) : '';
  useEffect(() => {
    if (initial) setGroup(initial);
    // Deep-compare through a stable key: parents re-render every poll and would
    // otherwise hand back a fresh object with the same snapshot and clobber
    // the locally updated opened/watch state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialKey]);

  const refresh = useCallback(async () => {
    if (!groupId || groupId <= 0) return;
    try {
      const data = await call<RecGroup>('fish.rec.group', { id: groupId });
      if (mounted.current && data) setGroup(data);
    } catch {
      /* keep the last snapshot; the stats sheet shows the same data */
    }
  }, [groupId]);

  useEffect(() => {
    if (!groupId || groupId <= 0) return;
    void refresh();
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    let timer = 0;
    if (polling) {
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') void refresh();
      }, 4000);
    }
    return () => {
      window.removeEventListener('focus', focus);
      if (timer) window.clearInterval(timer);
    };
  }, [groupId, polling, refresh]);

  const openItem = async (item: RecItem) => {
    if (busy) return;
    setBusy(item.bvid);
    setError('');
    try {
      const updated = await call<RecGroup>('fish.rec.open', {
        id: groupId,
        bvid: item.bvid,
      });
      if (mounted.current && updated) setGroup(updated);
      onChanged?.();
    } catch (reason: any) {
      if (mounted.current) setError(reason?.message || String(reason));
    }
    try {
      await launchPlayer({
        bvid: item.bvid,
        title: item.title,
        cover: item.cover,
      });
    } catch (reason: any) {
      if (mounted.current) setError(reason?.message || String(reason));
    }
    if (mounted.current) setBusy('');
  };

  if (!group || !Array.isArray(group.items)) return null;
  const totalSeconds = Math.floor(Number(group.watched_ms || 0) / 1000);
  return (
    <section className="rec-card">
      <header className="rec-card-head">
        <span className="rec-card-label">
          <span className="rec-card-dot" aria-hidden="true" />
          {group.label || '推荐清单'}
        </span>
        <span className="rec-card-stats">
          本组 {group.item_count} 个 · 已点开 {group.opened_count} 个
          {totalSeconds > 0 ? ` · 看了 ${formatDuration(totalSeconds)}` : ''}
        </span>
      </header>
      <div className="rec-items">
        {group.items.map((item) => {
          const percent = Math.max(0, Math.min(100, Math.round(Number(item.progress || 0) * 100)));
          const watched = watchedLabel(item.watched_ms);
          return (
            <button
              type="button"
              key={item.bvid}
              className={`rec-item${item.opened ? ' opened' : ''}${busy === item.bvid ? ' busy' : ''}`}
              title={item.opened ? '再次打开这个视频' : '点开并播放这个视频'}
              onClick={() => void openItem(item)}
            >
              <span className="rec-item-cover">
                {item.cover ? (
                  <img
                    src={cardCover(item.cover)}
                    alt=""
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                ) : null}
              </span>
              <span className="rec-item-copy">
                <span className="rec-item-title">{item.title || item.bvid}</span>
                <span className="rec-item-meta">
                  {[item.up_name, item.duration_s ? formatDuration(item.duration_s) : '']
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {item.reason ? <span className="rec-item-reason">{item.reason}</span> : null}
              </span>
              <span className="rec-item-side">
                {item.opened ? (
                  <>
                    <span className="rec-opened">已点开</span>
                    {watched ? (
                      <span className="rec-watch">
                        <span className="rec-watch-bar">
                          <i style={{ width: `${Math.max(3, percent)}%` }} />
                        </span>
                        <span>
                          看了 {watched}
                          {percent > 0 ? ` · ${percent}%` : ''}
                        </span>
                      </span>
                    ) : (
                      <span className="rec-watch-empty">还没播放</span>
                    )}
                  </>
                ) : (
                  <span className="rec-open-hint">{idleLabel}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {error ? <div className="rec-card-error">{error}</div> : null}
    </section>
  );
}
