import { useCallback, useEffect, useRef, useState } from 'react';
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

type AiHighlight = {
  start_s: number;
  title?: string;
  reason?: string;
};

type AiBundle = {
  bvid: string;
  title?: string;
  up_name?: string;
  cover?: string;
  duration_s?: number;
  summary?: string;
  highlights?: AiHighlight[];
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

  const activeKeyRef = useRef('');
  const noticeTimer = useRef<number | null>(null);
  const frameEpochRef = useRef(0);
  const requestedFramesRef = useRef<Set<string>>(new Set());
  const frameVideoRef = useRef<string | null>(null);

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

  const runAnalyze = useCallback(async (bvid: string, force: boolean) => {
    const key = activeKeyRef.current;
    setAnalyzing(true);
    setAnalyzeError('');
    try {
      const res = await callRaw<{ bundle: AiBundle }>('ai.sidebar.analyze', { bvid, force });
      if (activeKeyRef.current !== key) return;
      if (res?.bundle) setBundle(res.bundle);
    } catch (reason: any) {
      if (activeKeyRef.current !== key) return;
      setAnalyzeError(messageOf(reason));
    } finally {
      if (activeKeyRef.current === key) setAnalyzing(false);
    }
  }, []);

  useEffect(() => {
    if (!ctx) return;
    const key = `${ctx.playerId}:${ctx.bvid}:${ctx.cid}:${Number(ctx.revision) || 0}`;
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
      setBundleLoaded(true);
      if (bundleRes?.bundle) {
        setBundle(bundleRes.bundle);
      } else {
        void runAnalyze(ctx.bvid, false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [ctx?.playerId, ctx?.bvid, ctx?.cid, ctx?.revision, runAnalyze]);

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

  const highlightsKey = Array.isArray(bundle?.highlights)
    ? Array.from(
        new Set(
          bundle.highlights
            .filter((item) => Number.isFinite(Number(item?.start_s)))
            .map((item) => Math.round(Number(item.start_s) * 1000))
            .filter((ms) => Number.isFinite(ms) && ms >= 0),
        ),
      ).join(',')
    : '';

  useEffect(() => {
    if (!ctx?.bvid || !bundle || !highlightsKey) return;
    if (bundle.bvid && bundle.bvid !== ctx.bvid) return;
    const epoch = frameEpochRef.current;
    const videoKey = `${ctx.playerId}:${ctx.bvid}:${ctx.cid}`;
    const times = highlightsKey
      .split(',')
      .map((value) => Number(value))
      .filter((ms) => Number.isFinite(ms) && ms >= 0);
    for (const ms of times) {
      const requestKey = `${videoKey}:${ms}`;
      if (requestedFramesRef.current.has(requestKey)) continue;
      requestedFramesRef.current.add(requestKey);
      const frameId = String(ms);
      setPreviewFrames((previous) => ({ ...previous, [frameId]: { loading: true } }));
      void callRaw<PreviewFrameResult>('ai.sidebar.frame', {
        bvid: ctx.bvid,
        cid: ctx.cid,
        start_s: ms / 1000,
      })
        .then((result) => {
          if (frameEpochRef.current !== epoch) return;
          if (!result?.data_url) throw new Error('没有预览图');
          setPreviewFrames((previous) => ({
            ...previous,
            [frameId]: { dataUrl: result.data_url, cached: !!result.cached },
          }));
        })
        .catch(() => {
          if (frameEpochRef.current !== epoch) return;
          requestedFramesRef.current.delete(requestKey);
          setPreviewFrames((previous) => ({ ...previous, [frameId]: { error: true } }));
        });
    }
  }, [bundle, bundle?.bvid, ctx?.playerId, ctx?.bvid, ctx?.cid, highlightsKey]);

  const duration = Number(status?.duration) || Number(ctx?.duration) || 0;
  const position = Number(status?.position) || Number(ctx?.position) || 0;
  const ended =
    !!status?.ended || (duration > 0 && position >= Math.max(0, duration - 2500));
  const highlights = Array.isArray(bundle?.highlights)
    ? bundle.highlights.filter((item) => Number.isFinite(Number(item?.start_s)))
    : [];
  const showRating = ended || rating !== '';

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
            {!ctx.bvid ? (
              <div className="ai-card ai-unsupported">
                当前播放的不是 B 站视频，AI 陪看暂时用不了。打开一个带 BV 号的视频后再试。
              </div>
            ) : null}

            {ctx.bvid && bundle ? (
              <section className="ai-section ai-hero">
                <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                {bundle.summary ? <p>{bundle.summary}</p> : null}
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

            {ctx.bvid && !bundle && !(bundleLoaded && analyzeError && !analyzing) ? (
              <section className="ai-card ai-skeleton-card" aria-busy="true">
                <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                <div className="ai-skeleton-line" />
                <div className="ai-skeleton-line short" />
                <div className="ai-skeleton-line tiny" />
              </section>
            ) : null}

            {ctx.bvid && bundle && highlights.length ? (
              <section className="ai-section ai-clips">
                <div className="ai-sec-title">
                  <span className="ai-sec-name">片段导引</span>
                  <span className="ai-sec-count">{highlights.length} 个片段</span>
                </div>
                <div className="ai-highlights">
                  {highlights.map((item, index) => {
                    const start = Number(item.start_s) || 0;
                    const frameId = String(Math.round(start * 1000));
                    const frame = previewFrames[frameId];
                    return (
                      <button
                        type="button"
                        className="ai-hl-row"
                        key={`${start}-${index}`}
                        onClick={() => void seekTo(start)}
                        title={item.reason || item.title || '跳转到这个时间点'}
                      >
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
                        <span className="ai-hl-body">
                          <span className="ai-hl-head">
                            <span className="ai-hl-time">{clock(start)}</span>
                            <span className="ai-hl-text">{item.title || '重点片段'}</span>
                          </span>
                          {item.reason ? <span className="ai-hl-reason">{item.reason}</span> : null}
                        </span>
                        <span className="ai-hl-arrow">›</span>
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
