import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { callRaw } from '../api';

type AiContext = {
  playerId: string;
  bvid: string;
  cid: number;
  title: string;
  owner: string;
  cover: string;
  duration: number;
  position: number;
  playing: boolean;
  ended: boolean;
  fullscreen: boolean;
  revision?: number;
};

type AiOverviewBlock = {
  id?: string;
  text?: string;
};

type AiClip = {
  id?: string;
  start_s: number;
  end_s?: number;
  title?: string;
  reason?: string;
};

type AiInsights = {
  label?: string;
  title?: string;
  sections?: {
    id?: string;
    title?: string;
    items?: { id?: string; title?: string; text?: string }[];
  }[];
};

type AiBundle = {
  bvid: string;
  title?: string;
  up_name?: string;
  cover?: string;
  duration_s?: number;
  revision?: number;
  phase?: 'draft' | 'enriching' | 'ready' | string;
  overview?: AiOverviewBlock[];
  insights?: AiInsights;
  clips?: AiClip[];
  clips_mode?: string;
  agent_warning?: string;
  summary?: string;
  highlights?: AiClip[];
  tags?: string[];
  evidence?: {
    subtitle_cues?: number;
    danmaku_peaks?: number;
  };
};

type PreviewFrameResult = {
  data_url?: string;
  cached?: boolean;
  source?: string;
};

type FrameState = {
  dataUrl?: string;
  loading?: boolean;
  cached?: boolean;
  error?: boolean;
};

type PlayerStatus = {
  id?: string;
  open?: boolean;
  playing?: boolean;
  position?: number;
  duration?: number;
  ended?: boolean;
  aiOpen?: boolean;
  aiRect?: { x: number; y: number; width: number; height: number } | null;
  foreground?: boolean;
  fullscreen?: boolean;
};

type NormalizedBlock = { id: string; text: string };
type NormalizedClip = {
  id: string;
  start_s: number;
  end_s: number;
  continuesPrev: boolean;
  title: string;
  reason: string;
};

type NormalizedInsights = {
  label: string;
  title: string;
  sections: {
    id: string;
    title: string;
    items: { id: string; title: string; text: string }[];
  }[];
};

type TimelineGeometry = {
  tops: number[];
  height: number;
};

function messageOf(reason: any): string {
  return String(reason?.message || reason || '操作失败');
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function overviewOf(bundle: AiBundle | null): NormalizedBlock[] {
  if (!bundle) return [];
  if (Array.isArray(bundle.overview)) {
    const blocks = bundle.overview
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item, index) => ({
        id: String(item.id || `s${index + 1}`),
        text: String(item.text),
      }));
    if (blocks.length) return blocks;
  }
  if (typeof bundle.summary === 'string') {
    const parts = bundle.summary
      .split(/\n{2,}/)
      .map((part) => part.trim())
      .filter(Boolean);
    return parts.map((text, index) => ({ id: `s${index + 1}`, text }));
  }
  return [];
}

function insightsOf(bundle: AiBundle | null): NormalizedInsights | null {
  const raw = bundle?.insights;
  if (!raw || typeof raw !== 'object') return null;
  const sections = (Array.isArray(raw.sections) ? raw.sections : [])
    .map((section, sectionIndex) => {
      const items = (Array.isArray(section?.items) ? section.items : [])
        .map((item, itemIndex) => ({
          id: String(item?.id || `si-${sectionIndex + 1}-${itemIndex + 1}`),
          title: String(item?.title || '').trim(),
          text: String(item?.text || '').trim(),
        }))
        .filter((item) => item.title || item.text);
      return {
        id: String(section?.id || `si-s${sectionIndex + 1}`),
        title: String(section?.title || '').trim() || '要点',
        items,
      };
    })
    .filter((section) => section.items.length > 0);
  if (!sections.length) return null;
  return {
    label: String(raw.label || '').trim() || '信息点',
    title: String(raw.title || '').trim(),
    sections,
  };
}

function clipsOf(bundle: AiBundle | null): NormalizedClip[] {
  if (!bundle) return [];
  const source = Array.isArray(bundle.clips)
    ? bundle.clips
    : Array.isArray(bundle.highlights)
      ? bundle.highlights
      : [];
  const sorted = source
    .filter((item) => item && Number.isFinite(Number(item.start_s)))
    .map((item, index) => {
      const start = Number(item.start_s);
      const ms = Math.round(start * 1000);
      const end = Number(item.end_s);
      return {
        id: String(item.id || `legacy-${index}-${ms}`),
        start_s: start,
        raw_end_s: Number.isFinite(end) ? end : Number.NaN,
        title: String(item.title || '重点片段'),
        reason: String(item.reason || ''),
      };
    })
    .sort((a, b) => a.start_s - b.start_s);
  const duration = Math.max(0, Number(bundle.duration_s) || 0);
  const withEnds = sorted.map((item, index) => {
    const nextStart = sorted[index + 1]?.start_s;
    let end = Number.isFinite(item.raw_end_s) && item.raw_end_s > item.start_s + 0.05
      ? item.raw_end_s
      : Number.NaN;
    if (!Number.isFinite(end)) {
      end = item.start_s + 30;
      if (Number.isFinite(nextStart) && nextStart > item.start_s + 0.05) {
        end = Math.min(end, nextStart);
      }
      if (duration > 0) end = Math.min(end, duration);
      if (end <= item.start_s + 0.05) {
        end = duration > item.start_s + 0.05 ? duration : item.start_s + 1;
      }
    }
    if (duration > 0) end = Math.min(end, duration);
    if (end <= item.start_s) end = item.start_s + 1;
    return {
      id: item.id,
      start_s: item.start_s,
      end_s: end,
      title: item.title,
      reason: item.reason,
    };
  });
  return withEnds.map((clip, index) => {
    const prev = withEnds[index - 1];
    const continuesPrev = Boolean(prev) && Math.round(prev.end_s) === Math.round(clip.start_s);
    return { ...clip, continuesPrev };
  });
}

function sameGeometry(a: TimelineGeometry, b: TimelineGeometry): boolean {
  if (a.height !== b.height || a.tops.length !== b.tops.length) return false;
  for (let i = 0; i < a.tops.length; i += 1) {
    if (Math.abs(a.tops[i] - b.tops[i]) > 0.05) return false;
  }
  return true;
}

export default function AiSidebar() {
  const [ctx, setCtx] = useState<AiContext | null>(null);
  const [status, setStatus] = useState<PlayerStatus | null>(null);
  const [bundle, setBundle] = useState<AiBundle | null>(null);
  const [bundleLoaded, setBundleLoaded] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState('');
  const [rating, setRating] = useState<'like' | 'meh' | 'dislike' | ''>('');
  const [notice, setNotice] = useState('');
  const [previewFrames, setPreviewFrames] = useState<Record<string, FrameState>>({});
  const [timeline, setTimeline] = useState<TimelineGeometry>({ tops: [], height: 0 });

  const activeKeyRef = useRef('');
  const noticeTimer = useRef<number | null>(null);
  const frameEpochRef = useRef(0);
  const requestedFramesRef = useRef<Set<string>>(new Set());
  const frameVideoRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice('');
      noticeTimer.current = null;
    }, 3200);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  // Follow the main app's light/dark theme tokens (including live switches).
  useEffect(
    () => () => {
      frameEpochRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    let alive = true;
    const applyTheme = (value: any) => {
      document.documentElement.dataset.theme = value?.theme === 2 ? 'dark' : 'light';
    };
    callRaw<any>('settings.get')
      .then((settings) => {
        if (alive) applyTheme(settings);
      })
      .catch(() => {
        /* keep the default light theme */
      });
    const off = window.bibiagent?.settingsChanged?.((value: any) => applyTheme(value));
    return () => {
      alive = false;
      if (typeof off === 'function') off();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const apply = (value: AiContext | null) => {
      if (!alive || !value) return;
      setCtx((prev) => {
        if (
          prev &&
          prev.playerId === value.playerId &&
          prev.bvid === value.bvid &&
          prev.cid === value.cid
        ) {
          return { ...prev, ...value };
        }
        return value;
      });
    };
    window.bibiagent.ai
      .context()
      .then(apply)
      .catch(() => {});
    const off = window.bibiagent.ai.onContext(apply);
    return () => {
      alive = false;
      if (typeof off === 'function') off();
    };
  }, []);

  const acceptBundle = useCallback((next: AiBundle | null) => {
    if (!next) return;
    setBundle((prev) => {
      if (!prev) return next;
      if (prev.bvid && next.bvid && prev.bvid !== next.bvid) return prev;
      const prevRev = Number(prev.revision) || 0;
      const nextRev = Number(next.revision) || 0;
      if (nextRev !== prevRev) return nextRev > prevRev ? next : prev;
      if (!prev.revision && next.revision) return next;
      if ((prev.phase || '') !== (next.phase || '')) return next;
      return prev;
    });
  }, []);

  const runAnalyze = useCallback(
    async (bvid: string, force: boolean) => {
      const key = activeKeyRef.current;
      setAnalyzing(true);
      setAnalyzeError('');
      try {
        const res = await callRaw<{ bundle: AiBundle }>('ai.sidebar.analyze', { bvid, force });
        if (activeKeyRef.current !== key) return;
        if (res?.bundle) acceptBundle(res.bundle);
      } catch (reason: any) {
        if (activeKeyRef.current !== key) return;
        setAnalyzeError(messageOf(reason));
      } finally {
        if (activeKeyRef.current === key) setAnalyzing(false);
      }
    },
    [acceptBundle],
  );

  useEffect(() => {
    if (!ctx) return;
    const key = `${ctx.playerId}:${ctx.bvid}:${ctx.cid}`;
    activeKeyRef.current = key;
    setBundle(null);
    setBundleLoaded(false);
    setAnalyzeError('');
    setAnalyzing(false);
    setRating('');
    setNotice('');
    setStatus({
      duration: ctx.duration,
      position: ctx.position,
      playing: ctx.playing,
      ended: ctx.ended,
      open: true,
      aiOpen: true,
    });
    if (!ctx.bvid) {
      setBundleLoaded(true);
      return;
    }
    let cancelled = false;
    const load = async () => {
      const bundleRes = await callRaw<{ bundle: AiBundle | null }>('ai.sidebar.context', {
        bvid: ctx.bvid,
      }).catch(() => ({ bundle: null }));
      if (cancelled || activeKeyRef.current !== key) return;
      if (bundleRes?.bundle) {
        acceptBundle(bundleRes.bundle);
        setBundleLoaded(true);
        const phase = String(bundleRes.bundle.phase || '');
        if (phase === 'draft' || phase === 'enriching') {
          // A saved draft/enriching bundle wakes the backend loop; a ready
          // bundle stays as the saved history conversation with no model call.
          void runAnalyze(ctx.bvid, false);
        }
      } else {
        setBundleLoaded(true);
        void runAnalyze(ctx.bvid, false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [ctx?.playerId, ctx?.bvid, ctx?.cid, acceptBundle, runAnalyze]);

  // The sidebar is only a display for the backend bundle. While the Agent is
  // drafting/finalizing poll quickly; once ready, poll slowly so follow-up
  // tool calls made in the conversation still reach the sidebar live.
  const bundlePhase = bundle?.phase;
  const bundlePolling = !!ctx?.bvid && !!bundle;
  useEffect(() => {
    if (!bundlePolling || !ctx?.bvid) return;
    const key = activeKeyRef.current;
    const bvid = ctx.bvid;
    let alive = true;
    const pull = async () => {
      try {
        const res = await callRaw<{ bundle: AiBundle | null }>('ai.sidebar.context', { bvid });
        if (!alive || activeKeyRef.current !== key) return;
        if (res?.bundle) acceptBundle(res.bundle);
      } catch {
        /* keep the last rendered JSON */
      }
    };
    void pull();
    const interval = bundlePhase === 'draft' || bundlePhase === 'enriching' ? 250 : 1200;
    const timer = window.setInterval(() => {
      void pull();
    }, interval);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [bundlePolling, bundlePhase, ctx?.bvid, ctx?.playerId, ctx?.cid, acceptBundle]);

  useEffect(() => {
    if (!ctx?.playerId) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await callRaw<PlayerStatus>('player.status', { playerId: ctx.playerId });
        if (alive && res) setStatus((prev) => ({ ...(prev || {}), ...res }));
      } catch {
        /* keep the last known state */
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [ctx?.playerId]);

  const videoIdentity = ctx ? `${ctx.playerId}:${ctx.bvid}:${ctx.cid}` : '';
  useEffect(() => {
    if (frameVideoRef.current === videoIdentity) return;
    frameVideoRef.current = videoIdentity;
    frameEpochRef.current += 1;
    requestedFramesRef.current = new Set();
    setPreviewFrames({});
  }, [videoIdentity]);

  const overviewBlocks = useMemo(() => overviewOf(bundle), [bundle]);
  const insights = useMemo(() => insightsOf(bundle), [bundle]);
  const clips = useMemo(() => clipsOf(bundle), [bundle]);
  const clipsLayoutKey = clips
    .map(
      (clip) =>
        `${clip.id}:${Math.round(clip.start_s * 1000)}:${Math.round(clip.end_s * 1000)}`,
    )
    .join('|');

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) {
      setTimeline((prev) => (prev.tops.length || prev.height ? { tops: [], height: 0 } : prev));
      return;
    }
    const measure = () => {
      const thumbs = [...list.querySelectorAll<HTMLElement>('.ai-hl-thumb')];
      const tops = thumbs.map((thumb) => {
        const row = thumb.closest<HTMLElement>('.ai-hl-row');
        if (!row) return 0;
        return row.offsetTop + thumb.offsetTop + thumb.offsetHeight / 2;
      });
      const height = tops.length ? tops[tops.length - 1] : 0;
      setTimeline((prev) => {
        const next = { tops, height };
        return sameGeometry(prev, next) ? prev : next;
      });
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(list);
    window.addEventListener('resize', measure);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(measure).catch(() => {});
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [clipsLayoutKey, ctx?.bvid, ctx?.cid, !!bundle]);

  const highlightsKey = useMemo(
    () =>
      Array.from(
        new Set(
          clips
            .map((clip) => Math.round(clip.start_s * 1000))
            .filter((ms) => Number.isFinite(ms) && ms >= 0),
        ),
      ).join(','),
    [clips],
  );

  useEffect(() => {
    if (!ctx?.bvid || !bundle || !highlightsKey) return;
    if (bundle.bvid && bundle.bvid !== ctx.bvid) return;
    const epoch = frameEpochRef.current;
    const videoKey = `${ctx.playerId}:${ctx.bvid}:${ctx.cid}`;
    const times = highlightsKey
      .split(',')
      .map((value) => Number(value))
      .filter((ms) => Number.isFinite(ms) && ms >= 0);
    const queue: { ms: number; requestKey: string }[] = [];
    for (const ms of times) {
      const requestKey = `${videoKey}:${ms}`;
      if (requestedFramesRef.current.has(requestKey)) continue;
      requestedFramesRef.current.add(requestKey);
      queue.push({ ms, requestKey });
    }
    if (!queue.length) return;
    const loadFrame = async ({ ms, requestKey }: { ms: number; requestKey: string }) => {
      if (frameEpochRef.current !== epoch) return;
      const frameId = String(ms);
      setPreviewFrames((previous) => ({ ...previous, [frameId]: { loading: true } }));
      try {
        const result = await callRaw<PreviewFrameResult>('ai.sidebar.frame', {
          bvid: ctx.bvid,
          cid: ctx.cid,
          start_s: ms / 1000,
        });
        if (frameEpochRef.current !== epoch) return;
        if (!result?.data_url) throw new Error('没有预览图');
        setPreviewFrames((previous) => ({
          ...previous,
          [frameId]: { dataUrl: result.data_url, cached: !!result.cached },
        }));
      } catch {
        if (frameEpochRef.current !== epoch) return;
        requestedFramesRef.current.delete(requestKey);
        setPreviewFrames((previous) => ({ ...previous, [frameId]: { error: true } }));
      }
    };
    // Full-video chapter guides can contain many segments; extract their
    // preview frames three at a time instead of spawning a burst of decoders.
    void (async () => {
      for (let index = 0; index < queue.length; index += 3) {
        if (frameEpochRef.current !== epoch) return;
        await Promise.all(queue.slice(index, index + 3).map((item) => loadFrame(item)));
      }
    })();
  }, [bundle, bundle?.bvid, ctx?.playerId, ctx?.bvid, ctx?.cid, highlightsKey]);

  const duration = Number(status?.duration) || Number(ctx?.duration) || 0;
  const position = Number(status?.position) || Number(ctx?.position) || 0;
  const positionS = Math.max(0, position / 1000);
  const ended =
    !!status?.ended || (duration > 0 && position >= Math.max(0, duration - 2500));
  const times = clips.map((clip) => clip.start_s);
  const timelineY = (() => {
    if (!timeline.tops.length || !times.length) return 0;
    if (positionS <= 0) return 0;
    if (positionS <= times[0]) {
      return timeline.tops[0] * (positionS / Math.max(times[0], 0.001));
    }
    for (let i = 0; i < times.length - 1; i += 1) {
      if (positionS <= times[i + 1]) {
        const span = times[i + 1] - times[i];
        const ratio = span > 0 ? (positionS - times[i]) / span : 1;
        return timeline.tops[i] + (timeline.tops[i + 1] - timeline.tops[i]) * ratio;
      }
    }
    return timeline.tops[timeline.tops.length - 1];
  })();
  const pastLast = times.length > 0 && positionS >= times[times.length - 1];
  const headVisible = timeline.tops.length > 0 && !pastLast && positionS > 0.05;
  const showRating = ended || rating !== '';
  const bundleInProgress = bundle?.phase === 'draft' || bundle?.phase === 'enriching';
  const sidebarEmpty = overviewBlocks.length === 0 && clips.length === 0 && !insights;

  const seekTo = async (startSeconds: number) => {
    if (!ctx?.playerId) return;
    try {
      await callRaw('player.command', {
        playerId: ctx.playerId,
        cmd: 'seek',
        value: Math.max(0, Math.round(startSeconds * 1000)),
      });
    } catch (reason: any) {
      showNotice(messageOf(reason));
    }
  };

  const rateVideo = async (verdict: 'like' | 'meh' | 'dislike') => {
    if (!ctx?.bvid || rating) return;
    const key = activeKeyRef.current;
    setRating(verdict);
    try {
      await callRaw('ai.sidebar.rate', {
        bvid: ctx.bvid,
        verdict,
        tags: bundle?.tags || [],
      });
    } catch (reason: any) {
      if (activeKeyRef.current === key) {
        setRating('');
        showNotice(messageOf(reason));
      }
    }
  };

  return (
    <div className="ai-shell">
      {!ctx ? (
        <div className="ai-empty">
          <div className="ai-loading-dots"><i /><i /><i /></div>
          <span>正在连接当前视频…</span>
        </div>
      ) : (
        <>
          {notice ? <div className="ai-notice" role="status">{notice}</div> : null}

          <div className="ai-feed">
            {bundle?.agent_warning ? (
              <div className="ai-agent-warning" role="status">
                <span>{bundle.agent_warning}</span>
                <button
                  type="button"
                  className="ai-inline-action"
                  disabled={analyzing}
                  onClick={() => void runAnalyze(ctx.bvid, true)}
                >
                  {analyzing ? '正在重新分析…' : '重新分析'}
                </button>
              </div>
            ) : null}

            {!ctx.bvid ? (
              <div className="ai-card ai-unsupported">
                当前播放的不是 B 站视频，AI 陪看暂时用不了。打开一个带 BV 号的视频后再试。
              </div>
            ) : null}

            {ctx.bvid && bundle && overviewBlocks.length ? (
              <section className="ai-section ai-hero">
                <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                <div className="ai-summary">
                  {overviewBlocks.map((block) => (
                    <p className="ai-para" data-id={block.id} key={`${block.id}:${block.text}`}>
                      {block.text}
                    </p>
                  ))}
                </div>
              </section>
            ) : null}

            {ctx.bvid && insights ? (
              <section className="ai-section ai-insights" data-label={insights.label}>
                <div className="ai-sec-title">
                  <span className="ai-sec-name">{insights.label}</span>
                  {insights.title ? (
                    <span className="ai-sec-meta">
                      <span className="ai-insight-topic" title={insights.title}>{insights.title}</span>
                    </span>
                  ) : null}
                </div>
                <div className="ai-insight-sections">
                  {insights.sections.map((section) => (
                    <div className="ai-insight-section" key={section.id} data-section-id={section.id}>
                      <div className="ai-insight-section-title">{section.title}</div>
                      <ul className="ai-insight-items">
                        {section.items.map((item) => (
                          <li className="ai-insight-item" key={item.id} data-item-id={item.id}>
                            {item.title ? <span className="ai-insight-item-title">{item.title}</span> : null}
                            {item.title && item.text ? <span className="ai-insight-sep">：</span> : null}
                            {item.text ? <span className="ai-insight-item-text">{item.text}</span> : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {ctx.bvid && !bundle && bundleLoaded && analyzeError && !analyzing ? (
              <section className="ai-card ai-error-card">
                <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                <p>{analyzeError}</p>
                <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                  重试
                </button>
              </section>
            ) : null}

            {ctx.bvid && bundleLoaded && !(analyzeError && !analyzing) && sidebarEmpty && (!bundle || bundleInProgress) ? (
              <section className="ai-card ai-skeleton-card" aria-busy="true">
                <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                <div className="ai-skeleton-line" />
                <div className="ai-skeleton-line short" />
                <div className="ai-skeleton-line tiny" />
              </section>
            ) : null}

            {ctx.bvid && bundle && clips.length ? (
              <section className="ai-section ai-clips">
                <div className="ai-sec-title">
                  <span className="ai-sec-name">片段导引</span>
                  <span className="ai-sec-meta">
                    <span className="ai-sec-count">{clips.length} 段</span>
                    <span className="ai-sec-now">{clock(positionS)}</span>
                  </span>
                </div>
                {bundle.clips_mode !== 'chapters' ? (
                  <div className="ai-clips-legacy">
                    <span>旧版片段只标了精彩点，还没覆盖整期。</span>
                    <button
                      type="button"
                      className="ai-inline-action"
                      disabled={analyzing}
                      onClick={() => void runAnalyze(ctx.bvid, true)}
                    >
                      {analyzing ? '正在重新分段…' : '重新分段'}
                    </button>
                  </div>
                ) : null}
                <div className="ai-highlights" ref={listRef}>
                  <div className="ai-tl" aria-hidden="true">
                    <span className="ai-tl-track" style={{ height: timeline.height }} />
                    <span className="ai-tl-fill" style={{ height: timelineY }} />
                    {clips.map((clip, index) => (
                      <span
                        key={`tick-${clip.id}`}
                        className={`ai-tl-tick${positionS >= clip.start_s ? ' is-passed' : ''}`}
                        style={{ top: timeline.tops[index] ?? 0 }}
                      />
                    ))}
                    <span
                      className={`ai-tl-head${headVisible ? '' : ' is-hidden'}`}
                      style={{ top: timelineY }}
                    />
                  </div>
                  {clips.map((clip) => {
                    const start = clip.start_s;
                    const ms = Math.round(start * 1000);
                    const frame = previewFrames[String(ms)];
                    return (
                      <button
                        type="button"
                        className={`ai-hl-row${positionS >= start ? ' is-passed' : ''}${clip.continuesPrev ? ' is-continued' : ''}`}
                        key={clip.id}
                        data-id={clip.id}
                        data-start={clip.start_s}
                        data-end={clip.end_s}
                        onClick={() => void seekTo(start)}
                        title={clip.reason || clip.title || '跳转到这个时间点'}
                      >
                        <span
                          className={`ai-hl-time${clip.continuesPrev ? ' is-continued' : ''}`}
                          title={`${clock(clip.start_s)}–${clock(clip.end_s)}`}
                        >
                          {clip.continuesPrev ? (
                            <>
                              <span className="ai-hl-time-arrow" aria-hidden="true">→</span>
                              {clock(clip.end_s)}
                            </>
                          ) : (
                            <>
                              {clock(clip.start_s)}
                              <span className="ai-hl-time-sep" aria-hidden="true">–</span>
                              {clock(clip.end_s)}
                            </>
                          )}
                        </span>
                        <span className="ai-hl-axis" aria-hidden="true" />
                        <span
                          className={`ai-hl-thumb${frame?.loading ? ' loading' : ''}${frame?.error ? ' error' : ''}`}
                          aria-hidden="true"
                        >
                          {frame?.dataUrl ? (
                            <img src={frame.dataUrl} alt="" draggable={false} />
                          ) : (
                            <span className="ai-hl-thumb-fallback" />
                          )}
                        </span>
                        <span
                          className="ai-hl-body"
                          key={`${clip.title}\u0000${clip.reason}`}
                        >
                          <span className="ai-hl-text">{clip.title || '重点片段'}</span>
                        </span>
                        <span className="ai-hl-arrow">›</span>
                        {clip.reason ? <span className="ai-hl-reason">{clip.reason}</span> : null}
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {showRating && ctx.bvid ? (
              <section className="ai-card ai-rate-card">
                <div className="ai-rate-head">
                  <span className="ai-kicker">看完了？记一下感受</span>
                  <span className="ai-end-inline">{rating ? '已写入口味记忆' : '只点一下'}</span>
                </div>
                <div className="ai-rate-row">
                  <button
                    type="button"
                    className={`ai-rate${rating === 'like' ? ' on' : ''}`}
                    disabled={!!rating}
                    onClick={() => void rateVideo('like')}
                  >
                    好看
                  </button>
                  <button
                    type="button"
                    className={`ai-rate${rating === 'meh' ? ' on' : ''}`}
                    disabled={!!rating}
                    onClick={() => void rateVideo('meh')}
                  >
                    一般
                  </button>
                  <button
                    type="button"
                    className={`ai-rate${rating === 'dislike' ? ' on' : ''}`}
                    disabled={!!rating}
                    onClick={() => void rateVideo('dislike')}
                  >
                    不想看
                  </button>
                </div>
              </section>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
