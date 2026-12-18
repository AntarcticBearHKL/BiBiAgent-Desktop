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
  verdict?: string;
  summary?: string;
  takeaways?: string[];
  highlights?: AiHighlight[];
  tags?: string[];
  evidence?: {
    subtitle_cues?: number;
    danmaku_peaks?: number;
  };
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

type PosterStatus = {
  running?: boolean;
  progress?: number;
  note?: string;
  error?: string;
  job?: { id?: string; title?: string } | null;
};

type PosterTask = {
  state: 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  note: string;
  title: string;
  startedAt: number;
  jobId?: string;
  error?: string;
};

type TagTask = {
  state: 'running' | 'done' | 'error';
  tags: string[];
  error?: string;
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

function coverSrc(url?: string): string {
  const value = String(url || '').trim();
  if (!value) return '';
  if (value.startsWith('//')) return `https:${value}`;
  return value;
}

function verdictLabel(value?: string): string {
  const verdict = String(value || '').trim();
  return verdict === '值得看' || verdict === '不值得' || verdict === '可以看' ? verdict : '可以看';
}

function CoverBox({ src, className }: { src: string; className: string }) {
  return (
    <div className={`${className}${src ? '' : ' blank'}`}>
      {src ? <img src={src} alt="" referrerPolicy="no-referrer" /> : null}
    </div>
  );
}

function PosterIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </svg>
  );
}

function TagIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20 13l-7 7-9-9V4h7z" />
      <circle cx="8" cy="8" r="1" />
    </svg>
  );
}

export default function AiSidebar() {
  const [ctx, setCtx] = useState<AiContext | null>(null);
  const [status, setStatus] = useState<PlayerStatus | null>(null);
  const [bundle, setBundle] = useState<AiBundle | null>(null);
  const [bundleLoaded, setBundleLoaded] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState('');
  const [posterTask, setPosterTask] = useState<PosterTask | null>(null);
  const [tagTask, setTagTask] = useState<TagTask | null>(null);
  const [rating, setRating] = useState<'like' | 'meh' | 'dislike' | ''>('');
  const [notice, setNotice] = useState('');

  const activeKeyRef = useRef('');
  const noticeTimer = useRef<number | null>(null);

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
      setTagTask((prev) =>
        prev && prev.state === 'running'
          ? { ...prev, state: 'done', tags: res?.bundle?.tags || [] }
          : prev,
      );
    } catch (reason: any) {
      if (activeKeyRef.current !== key) return;
      const msg = messageOf(reason);
      setAnalyzeError(msg);
      setTagTask((prev) =>
        prev && prev.state === 'running'
          ? { ...prev, state: 'error', tags: [], error: msg }
          : prev,
      );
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
    setPosterTask(null);
    setTagTask(null);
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
      const [bundleRes, posterRes] = (await Promise.all([
        callRaw<{ bundle: AiBundle | null }>('ai.sidebar.context', { bvid: ctx.bvid }).catch(
          () => ({ bundle: null }),
        ),
        callRaw<PosterStatus>('poster.status').catch(() => ({})),
      ])) as [{ bundle: AiBundle | null }, PosterStatus];
      if (cancelled || activeKeyRef.current !== key) return;
      if (posterRes?.running) {
        setPosterTask({
          state: 'running',
          progress: Number(posterRes.progress) || 0,
          note: String(posterRes.note || '正在准备画报素材…'),
          title: ctx.title || 'AI 画报',
          startedAt: Date.now(),
        });
      }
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

  useEffect(() => {
    if (!posterTask || posterTask.state !== 'running') return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await callRaw<PosterStatus>('poster.status');
        if (!alive) return;
        if (res?.running) {
          setPosterTask((prev) =>
            prev && prev.state === 'running'
              ? {
                  ...prev,
                  progress: Number(res.progress) || 0,
                  note: String(res.note || prev.note || ''),
                }
              : prev,
          );
        } else if (res?.job) {
          setPosterTask((prev) =>
            prev && prev.state === 'running'
              ? {
                  ...prev,
                  state: 'done',
                  progress: 100,
                  title: String(res.job?.title || prev.title),
                  jobId: String(res.job?.id || ''),
                  note: String(res.note || ''),
                }
              : prev,
          );
        } else if (res?.error) {
          setPosterTask((prev) =>
            prev && prev.state === 'running'
              ? { ...prev, state: 'error', error: String(res.error), note: String(res.error) }
              : prev,
          );
        } else {
          const note = String(res?.note || '');
          setPosterTask((prev) =>
            prev && prev.state === 'running'
              ? {
                  ...prev,
                  state: note.includes('取消') ? 'cancelled' : 'done',
                  note: note || prev.note,
                }
              : prev,
          );
        }
      } catch {
        /* next tick */
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 650);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [posterTask?.state, posterTask?.startedAt]);

  const duration = Number(status?.duration) || Number(ctx?.duration) || 0;
  const position = Number(status?.position) || Number(ctx?.position) || 0;
  const ended =
    !!status?.ended || (duration > 0 && position >= Math.max(0, duration - 2500));
  const displayTitle = ctx?.title || bundle?.title || '当前视频';
  const displayOwner = ctx?.owner || bundle?.up_name || '';
  const displayCover = coverSrc(ctx?.cover || bundle?.cover || '');
  const highlights = Array.isArray(bundle?.highlights)
    ? bundle.highlights.filter((item) => Number.isFinite(Number(item?.start_s)))
    : [];
  const takeaways = Array.isArray(bundle?.takeaways)
    ? bundle.takeaways.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const tags = Array.isArray(bundle?.tags)
    ? bundle.tags.map((item) => String(item || '').trim()).filter(Boolean)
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

  const tagVideo = async () => {
    if (!ctx?.bvid) return;
    if (tags.length) {
      setTagTask({ state: 'done', tags });
      return;
    }
    setTagTask({ state: 'running', tags: [] });
    if (!analyzing) await runAnalyze(ctx.bvid, false);
  };

  const startPoster = async () => {
    if (!ctx?.bvid) return;
    if (!bundle) {
      showNotice('等速览生成后再做画报');
      return;
    }
    if (posterTask?.state === 'running') return;
    const startedAt = Date.now();
    setPosterTask({
      state: 'running',
      progress: 0,
      note: '正在准备画报素材…',
      title: ctx.title || bundle.title || 'AI 画报',
      startedAt,
    });
    try {
      await callRaw('ai.sidebar.poster', { bvid: ctx.bvid });
    } catch (reason: any) {
      const msg = messageOf(reason);
      setPosterTask((prev) =>
        prev && prev.startedAt === startedAt
          ? { ...prev, state: 'error', error: msg, note: msg }
          : prev,
      );
    }
  };

  const cancelPoster = async () => {
    try {
      await callRaw('poster.cancel', {});
    } catch {
      /* ignore cancellation error */
    }
    setPosterTask((prev) =>
      prev && prev.state === 'running' ? { ...prev, state: 'cancelled', note: '已取消' } : prev,
    );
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
          <div className="ai-video">
            <CoverBox src={displayCover} className="ai-thumb" />
            <div className="ai-vmeta">
              <div className="ai-vtitle" title={displayTitle}>{displayTitle}</div>
              <div className="ai-vmeta-line">
                {[displayOwner, `${clock(position / 1000)} / ${clock(duration / 1000)}`]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              <div className="ai-vchips">
                {bundle ? (
                  <span className="ai-tag ok">速览已缓存</span>
                ) : analyzing ? (
                  <span className="ai-tag ok">预读中…</span>
                ) : (
                  <span className="ai-tag">等待预读</span>
                )}
                {highlights.length ? (
                  <span className="ai-tag">{highlights.length} 个高能点</span>
                ) : null}
                {tags.length ? <span className="ai-tag">{tags.length} 个标签</span> : null}
              </div>
            </div>
          </div>

          {notice ? <div className="ai-notice" role="status">{notice}</div> : null}

          <div className="ai-feed">
            {!ctx.bvid ? (
              <div className="ai-card ai-unsupported">
                当前播放的不是 B 站视频，AI 陪看暂时用不了。打开一个带 BV 号的视频后再试。
              </div>
            ) : null}

            {ctx.bvid && bundle ? (
              <section className="ai-card ai-hero">
                <div className="ai-hero-top">
                  <span className="ai-kicker">当前视频速览</span>
                  <span className={`ai-verdict${verdictLabel(bundle.verdict) === '不值得' ? ' bad' : ''}`}>
                    ● {verdictLabel(bundle.verdict)}
                  </span>
                </div>
                <p>{bundle.summary}</p>
                {takeaways.length ? (
                  <ul>
                    {takeaways.slice(0, 4).map((item, index) => (
                      <li key={`${item}-${index}`}>{item}</li>
                    ))}
                  </ul>
                ) : null}
                {tags.length ? (
                  <div className="ai-tags">
                    {tags.map((tag) => (
                      <span key={tag}>{tag}</span>
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}

            {ctx.bvid && !bundle && bundleLoaded && analyzeError && !analyzing ? (
              <section className="ai-card ai-error-card">
                <div className="ai-kicker">速览还没准备好</div>
                <p>{analyzeError}</p>
                <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                  重试
                </button>
              </section>
            ) : null}

            {ctx.bvid && !bundle && !(bundleLoaded && analyzeError && !analyzing) ? (
              <section className="ai-card ai-hero ai-skeleton-card" aria-busy="true">
                <div className="ai-hero-top">
                  <span className="ai-kicker">{bundleLoaded ? '正在预读当前视频…' : '正在读取当前视频…'}</span>
                  <span className="ai-skeleton-pill" />
                </div>
                <div className="ai-skeleton-line" />
                <div className="ai-skeleton-line short" />
                <div className="ai-skeleton-line tiny" />
              </section>
            ) : null}

            {ctx.bvid && bundle && highlights.length ? (
              <>
                <div className="ai-sec-title">
                  <span>高能片段 · 点击跳转</span>
                  <span>{highlights.length} 个</span>
                </div>
                <div className="ai-card ai-highlights">
                  {highlights.map((item, index) => {
                    const start = Number(item.start_s) || 0;
                    return (
                      <button
                        type="button"
                        className="ai-hl-row"
                        key={`${start}-${index}`}
                        onClick={() => void seekTo(start)}
                        title={item.reason || item.title || '跳转到这个时间点'}
                      >
                        <span className="ai-hl-time">{clock(start)}</span>
                        <span className="ai-hl-body">
                          <span className="ai-hl-text">{item.title || '重点片段'}</span>
                          {item.reason ? <span className="ai-hl-reason">{item.reason}</span> : null}
                        </span>
                        <span className="ai-hl-arrow">›</span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : null}

            {ctx.bvid ? (
              <>
                <div className="ai-sec-title">
                  <span>一键动作</span>
                  <span />
                </div>
                <div className="ai-quick-grid">
                  <button
                    type="button"
                    className="ai-quick"
                    disabled={!bundle || posterTask?.state === 'running'}
                    onClick={() => void startPoster()}
                  >
                    <PosterIcon />
                    {posterTask?.state === 'running' ? '画报生成中' : '做成画报'}
                  </button>
                  <button
                    type="button"
                    className="ai-quick"
                    disabled={tagTask?.state === 'running' || analyzing}
                    onClick={() => void tagVideo()}
                  >
                    <TagIcon />
                    {tagTask?.state === 'running' ? '正在打标' : '给视频打标'}
                  </button>
                </div>
              </>
            ) : null}

            {tagTask ? (
              <section className={`ai-card ai-task${tagTask.state === 'done' ? ' done' : ''}`}>
                <div className="ai-task-top">
                  <div className="ai-task-icon"><TagIcon /></div>
                  <div className="ai-task-main">
                    <div className="ai-task-title">
                      {tagTask.state === 'running'
                        ? '正在给视频打标…'
                        : tagTask.state === 'done'
                          ? '视频打标已完成'
                          : '视频打标失败'}
                    </div>
                    <div className="ai-task-sub">
                      {tagTask.state === 'running'
                        ? '正在读取字幕、弹幕和视频信息'
                        : tagTask.state === 'done'
                          ? tagTask.tags.length
                            ? tagTask.tags.join(' · ')
                            : '没有提取到标签'
                          : tagTask.error || '请稍后重试'}
                    </div>
                  </div>
                  <button type="button" className="ai-task-close" onClick={() => setTagTask(null)}>
                    ×
                  </button>
                </div>
              </section>
            ) : null}

            {posterTask ? (
              <section
                className={`ai-card ai-task ai-poster-task${posterTask.state === 'done' ? ' done' : ''}`}
              >
                <div className="ai-task-top">
                  <div className="ai-task-icon"><PosterIcon /></div>
                  <div className="ai-task-main">
                    <div className="ai-task-title">
                      {posterTask.state === 'running'
                        ? '正在生成画报'
                        : posterTask.state === 'done'
                          ? '画报已生成'
                          : posterTask.state === 'cancelled'
                            ? '画报已取消'
                            : '画报生成失败'}
                    </div>
                    <div className="ai-task-sub">
                      {posterTask.state === 'running'
                        ? posterTask.note || posterTask.title
                        : posterTask.state === 'done'
                          ? posterTask.title
                          : posterTask.error || posterTask.note || ''}
                    </div>
                  </div>
                  {posterTask.state === 'running' ? (
                    <button type="button" className="ai-task-action" onClick={() => void cancelPoster()}>
                      取消
                    </button>
                  ) : posterTask.state === 'done' ? (
                    <button
                      type="button"
                      className="ai-task-action primary"
                      onClick={() => {
                        if (posterTask.jobId) void window.bibiagent.ai.openPoster(posterTask.jobId);
                        else void window.bibiagent.app.navigateMain('fish');
                      }}
                    >
                      打开画报
                    </button>
                  ) : (
                    <button type="button" className="ai-task-close" onClick={() => setPosterTask(null)}>
                      ×
                    </button>
                  )}
                </div>
                {posterTask.state === 'running' ? (
                  <>
                    <div className="ai-progress">
                      <i style={{ width: `${Math.max(4, Math.min(100, posterTask.progress || 0))}%` }} />
                    </div>
                    <div className="ai-progress-row">
                      <span>{posterTask.progress || 0}%</span>
                      <span>文字已生成 · 后台正在剪片取图</span>
                    </div>
                  </>
                ) : null}
              </section>
            ) : null}

            {showRating && ctx.bvid ? (
              <section className="ai-card ai-rate-card">
                <div className="ai-hero-top">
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
                {rating && tags.length ? (
                  <div className="ai-rate-learned">
                    {tags.slice(0, 5).map((tag) => (
                      <span key={tag}>
                        {rating === 'dislike' ? '−' : rating === 'like' ? '+' : '·'} {tag}
                      </span>
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}

            {ctx.bvid && bundle && bundle.evidence ? (
              <div className="ai-evidence-note">
                基于 {Number(bundle.evidence.subtitle_cues) || 0} 条字幕 · {Number(bundle.evidence.danmaku_peaks) || 0} 个弹幕高能段生成
              </div>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
