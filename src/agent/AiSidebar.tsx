import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { callRaw } from '../api';
import { RichText } from '../components/RichText';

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

type QaImageRef = {
  key?: string;
  label?: string;
};

type QaProcessItem = {
  id?: string;
  kind?: string;
  title?: string;
  meta?: string;
  state?: string;
  detail?: string;
  thinking?: string;
  tool?: string;
};

type QaItem = {
  id?: string;
  role?: 'user' | 'assistant' | string;
  text?: string;
  sources?: string[];
  at?: number;
  images?: QaImageRef[];
  localImages?: string[];
  process?: QaProcessItem[];
};

type ContextResponse = {
  bundle?: AiBundle | null;
  qa?: QaItem[];
};

type AskResponse = {
  bvid?: string;
  scope?: string;
  answer?: string;
  sources?: string[];
  model?: string;
  image?: { key?: string; label?: string };
};

type PendingAsk = {
  question: string;
  localImage?: string;
  label?: string;
};

type Attachment = {
  dataUrl: string;
  label: string;
  width: number;
  height: number;
};

type CaptureState = {
  loading: boolean;
  dataUrl?: string;
  imgW?: number;
  imgH?: number;
} | null;

type SelectionRect = { x: number; y: number; w: number; h: number } | null;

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

type SidebarTab = 'overview' | 'analysis' | 'timeline' | 'ask';

const TABS: { id: SidebarTab; label: string }[] = [
  { id: 'overview', label: '速览' },
  { id: 'analysis', label: '分析' },
  { id: 'timeline', label: '时间轴' },
  { id: 'ask', label: '提问' },
];

const ASK_SUGGESTIONS = ['这个视频讲了什么？', '最精彩的是哪一段？', '帮我总结核心观点'];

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

function processTitle(item: QaProcessItem): string {
  if (item.title) return item.title;
  if (item.kind === 'tool_call' || item.kind === 'tool_result') return item.tool || '工具';
  if (item.kind === 'thinking') return '思考';
  if (item.kind === 'prompt') return '提示词';
  return '过程';
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new window.Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('画面加载失败'));
    image.src = dataUrl;
  });
}

export default function AiSidebar() {
  const [ctx, setCtx] = useState<AiContext | null>(null);
  const [status, setStatus] = useState<PlayerStatus | null>(null);
  const [bundle, setBundle] = useState<AiBundle | null>(null);
  const [bundleLoaded, setBundleLoaded] = useState(false);
  const [qa, setQa] = useState<QaItem[]>([]);
  const [qaLoaded, setQaLoaded] = useState(false);
  const [activeTab, setActiveTab] = useState<SidebarTab>('overview');
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState('');
  const [rating, setRating] = useState<'like' | 'meh' | 'dislike' | ''>('');
  const [notice, setNotice] = useState('');
  const [previewFrames, setPreviewFrames] = useState<Record<string, FrameState>>({});
  const [timeline, setTimeline] = useState<TimelineGeometry>({ tops: [], height: 0 });
  const [askText, setAskText] = useState('');
  const [askScope, setAskScope] = useState<'video' | 'clip'>('video');
  const [askPending, setAskPending] = useState(false);
  const [pendingAsk, setPendingAsk] = useState<PendingAsk | null>(null);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [capture, setCapture] = useState<CaptureState>(null);
  const [captureSelection, setCaptureSelection] = useState<SelectionRect>(null);
  const [qaImageUrls, setQaImageUrls] = useState<Record<string, string>>({});

  const activeKeyRef = useRef('');
  const noticeTimer = useRef<number | null>(null);
  const frameEpochRef = useRef(0);
  const requestedFramesRef = useRef<Set<string>>(new Set());
  const frameVideoRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const askScrollRef = useRef<HTMLDivElement | null>(null);
  const captureSurfaceRef = useRef<HTMLDivElement | null>(null);
  const captureDragRef = useRef<{ x: number; y: number } | null>(null);
  const captureSeqRef = useRef(0);
  const imageLoadingRef = useRef<Set<string>>(new Set());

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

  const acceptQa = useCallback((next: QaItem[]) => {
    setQa((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    setQaLoaded(true);
  }, []);

  const applyContext = useCallback(
    (res: ContextResponse | null | undefined) => {
      if (!res) return;
      if (res.bundle) acceptBundle(res.bundle);
      if (Array.isArray(res.qa)) acceptQa(res.qa);
      else setQaLoaded(true);
    },
    [acceptBundle, acceptQa],
  );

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
    setQa([]);
    setQaLoaded(false);
    setAnalyzeError('');
    setAnalyzing(false);
    setRating('');
    setNotice('');
    setActiveTab('overview');
    setAskText('');
    setAskScope('video');
    setAskPending(false);
    setPendingAsk(null);
    setAttachment(null);
    setCapture(null);
    setCaptureSelection(null);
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
      setQaLoaded(true);
      return;
    }
    let cancelled = false;
    const load = async () => {
      const res = await callRaw<ContextResponse>('ai.sidebar.context', {
        bvid: ctx.bvid,
      }).catch(() => null);
      if (cancelled || activeKeyRef.current !== key) return;
      if (res?.bundle) {
        applyContext(res);
        setBundleLoaded(true);
        const phase = String(res.bundle.phase || '');
        if (phase === 'draft' || phase === 'enriching') {
          void runAnalyze(ctx.bvid, false);
        }
      } else {
        applyContext(res || { bundle: null, qa: [] });
        setBundleLoaded(true);
        void runAnalyze(ctx.bvid, false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx?.playerId, ctx?.bvid, ctx?.cid, acceptBundle, applyContext, runAnalyze]);

  const bundlePhase = bundle?.phase;
  useEffect(() => {
    if (!ctx?.bvid) return;
    const key = activeKeyRef.current;
    const bvid = ctx.bvid;
    let alive = true;
    const pull = async () => {
      try {
        const res = await callRaw<ContextResponse>('ai.sidebar.context', { bvid });
        if (!alive || activeKeyRef.current !== key) return;
        applyContext(res);
      } catch {
        /* keep the last rendered state */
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
  }, [ctx?.bvid, ctx?.playerId, ctx?.cid, bundlePhase, applyContext]);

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
    if (!capture) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        captureSeqRef.current += 1;
        captureDragRef.current = null;
        setCaptureSelection(null);
        setCapture(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [!!capture]);

  const videoIdentity = ctx ? `${ctx.playerId}:${ctx.bvid}:${ctx.cid}` : '';
  useEffect(() => {
    if (frameVideoRef.current === videoIdentity) return;
    frameVideoRef.current = videoIdentity;
    frameEpochRef.current += 1;
    requestedFramesRef.current = new Set();
    setPreviewFrames({});
    setQaImageUrls({});
    imageLoadingRef.current = new Set();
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
    if (activeTab !== 'timeline') return;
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
  }, [activeTab, clipsLayoutKey, ctx?.bvid, ctx?.cid, !!bundle]);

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
    if (activeTab !== 'timeline' || !ctx?.bvid || !bundle || !highlightsKey) return;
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
    void (async () => {
      for (let index = 0; index < queue.length; index += 3) {
        if (frameEpochRef.current !== epoch) return;
        await Promise.all(queue.slice(index, index + 3).map((item) => loadFrame(item)));
      }
    })();
  }, [activeTab, bundle, bundle?.bvid, ctx?.playerId, ctx?.bvid, ctx?.cid, highlightsKey]);

  useEffect(() => {
    const keys = new Set<string>();
    for (const item of qa) {
      for (const image of item.images || []) {
        if (image?.key) keys.add(image.key);
      }
    }
    const missing = [...keys].filter(
      (key) => !qaImageUrls[key] && !imageLoadingRef.current.has(key),
    );
    for (const key of missing) {
      imageLoadingRef.current.add(key);
      callRaw<{ data_url?: string }>('fish.agent.image', { key })
        .then((res) => {
          if (!res?.data_url) return;
          setQaImageUrls((prev) => ({ ...prev, [key]: res.data_url as string }));
        })
        .catch(() => {})
        .finally(() => {
          imageLoadingRef.current.delete(key);
        });
    }
  }, [qa, qaImageUrls]);

  useEffect(() => {
    if (activeTab !== 'ask') return;
    const list = askScrollRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [activeTab, qa, askPending, pendingAsk]);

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
  const activeClipIndex = clips.findIndex((clip, index) => {
    if (positionS < clip.start_s) return false;
    if (positionS < clip.end_s) return true;
    return index === clips.length - 1 || ended;
  });

  const seekTo = async (startSeconds: number) => {
    if (!ctx?.playerId) return;
    const ms = Math.max(0, Math.round(startSeconds * 1000));
    try {
      await callRaw('player.command', {
        playerId: ctx.playerId,
        cmd: 'seek',
        value: ms,
      });
      setStatus((prev) => ({ ...(prev || {}), position: ms, ended: false }));
      if (ended) {
        await callRaw('player.command', {
          playerId: ctx.playerId,
          cmd: 'play',
        });
        setStatus((prev) => ({ ...(prev || {}), playing: true, ended: false }));
      }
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

  const askNow = async (override?: string) => {
    const attached = attachment;
    const typed = String(override ?? askText);
    const question = typed.trim() || (attached ? '解释我圈出的画面' : '');
    if (!question || !ctx?.bvid || askPending) return;
    const key = activeKeyRef.current;
    const bvid = ctx.bvid;
    const scope = askScope;
    const localImage = attached?.dataUrl;
    const imageLabel = attached?.label;
    const position_s = Math.max(0, position / 1000);
    setAskPending(true);
    setPendingAsk({ question, localImage, label: imageLabel });
    if (override === undefined) setAskText('');
    setAttachment(null);
    try {
      const res = await callRaw<AskResponse>('ai.sidebar.ask', {
        bvid,
        question,
        scope,
        position_s,
        ...(localImage ? { image: localImage, image_label: imageLabel } : {}),
      });
      if (activeKeyRef.current !== key) return;
      const refreshed = await callRaw<ContextResponse>('ai.sidebar.context', { bvid }).catch(
        () => null,
      );
      if (activeKeyRef.current !== key) return;
      if (refreshed) {
        applyContext(refreshed);
        setBundleLoaded(true);
      } else {
        const stamp = Date.now();
        setQa((prev) => [
          ...prev,
          {
            id: `optimistic-user-${stamp}`,
            role: 'user',
            text: question,
            localImages: localImage ? [localImage] : [],
          },
          {
            id: `optimistic-reply-${stamp}`,
            role: 'assistant',
            text: String(res?.answer || '').trim() || '（没有回答）',
            sources: Array.isArray(res?.sources) ? res.sources : [],
            process: [],
          },
        ]);
        setQaLoaded(true);
      }
      setAskPending(false);
      setPendingAsk(null);
    } catch (reason: any) {
      if (activeKeyRef.current !== key) return;
      setAskPending(false);
      setPendingAsk(null);
      if (override === undefined) setAskText(typed);
      setAttachment(attached);
      showNotice(messageOf(reason));
    }
  };

  const startCapture = async () => {
    if (!ctx?.bvid) {
      showNotice('当前视频暂时无法截取画面');
      return;
    }
    const key = activeKeyRef.current;
    const seq = ++captureSeqRef.current;
    const startS = Math.max(0, position / 1000);
    setCapture({ loading: true });
    setCaptureSelection(null);
    try {
      let frameDataUrl = '';
      try {
        const native = await Promise.race([
          callRaw<PreviewFrameResult & { position_s?: number; source?: string }>(
            'player.captureFrame',
            {},
          ),
          new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 6000)),
        ]);
        if (activeKeyRef.current !== key || captureSeqRef.current !== seq) return;
        if (native?.data_url) frameDataUrl = native.data_url;
      } catch {
        /* fall back to the engine preview frame extractor */
      }
      if (!frameDataUrl) {
        const res = await callRaw<PreviewFrameResult>('ai.sidebar.frame', {
          bvid: ctx.bvid,
          cid: ctx.cid,
          start_s: startS,
        });
        if (activeKeyRef.current !== key || captureSeqRef.current !== seq) return;
        if (!res?.data_url) throw new Error('没有可用的当前画面');
        frameDataUrl = res.data_url;
      }
      const image = await loadImageElement(frameDataUrl);
      if (activeKeyRef.current !== key || captureSeqRef.current !== seq) return;
      setCapture({
        loading: false,
        dataUrl: frameDataUrl,
        imgW: Math.max(1, image.naturalWidth || 1),
        imgH: Math.max(1, image.naturalHeight || 1),
      });
      setCaptureSelection(null);
    } catch (reason: any) {
      if (activeKeyRef.current !== key || captureSeqRef.current !== seq) return;
      setCapture(null);
      showNotice(messageOf(reason) || '当前画面暂时无法截取');
    }
  };

  const capturePoint = (event: React.PointerEvent<HTMLDivElement>) => {
    const surface = captureSurfaceRef.current;
    if (!surface) return null;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const confirmCapture = async () => {
    if (!capture?.dataUrl) return;
    try {
      const image = await loadImageElement(capture.dataUrl);
      const naturalW = Math.max(1, image.naturalWidth || capture.imgW || 1);
      const naturalH = Math.max(1, image.naturalHeight || capture.imgH || 1);
      const sel =
        captureSelection && captureSelection.w >= 0.02 && captureSelection.h >= 0.02
          ? captureSelection
          : null;
      const sx = sel ? Math.max(0, Math.round(sel.x * naturalW)) : 0;
      const sy = sel ? Math.max(0, Math.round(sel.y * naturalH)) : 0;
      const sw = sel
        ? Math.max(1, Math.min(naturalW - sx, Math.round(sel.w * naturalW)))
        : naturalW;
      const sh = sel
        ? Math.max(1, Math.min(naturalH - sy, Math.round(sel.h * naturalH)))
        : naturalH;
      const maxSide = 1280;
      const scale = Math.min(1, maxSide / Math.max(sw, sh));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(sw * scale));
      canvas.height = Math.max(1, Math.round(sh * scale));
      const g = canvas.getContext('2d');
      if (!g) throw new Error('无法处理画面');
      g.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      if (sel) {
        const line = Math.max(2, Math.round(Math.min(canvas.width, canvas.height) / 120));
        g.strokeStyle = 'rgba(47, 91, 234, 0.92)';
        g.lineWidth = line;
        g.strokeRect(line / 2, line / 2, canvas.width - line, canvas.height - line);
      }
      const dataUrl = canvas.toDataURL('image/png');
      setAttachment({
        dataUrl,
        label: `圈选画面 · ${clock(positionS)}`,
        width: canvas.width,
        height: canvas.height,
      });
      setCapture(null);
      setCaptureSelection(null);
    } catch (reason: any) {
      showNotice(messageOf(reason) || '画面处理失败');
    }
  };

  const renderQaImages = (item: QaItem) => {
    const refs = item.images || [];
    const locals = item.localImages || [];
    if (!refs.length && !locals.length) return null;
    return (
      <div className="ai-qa-user-images">
        {locals.map((src, index) => (
          <div className="ai-qa-thumb" key={`local-${index}`}>
            <img src={src} alt="" draggable={false} />
          </div>
        ))}
        {refs.map((image, index) => {
          const src = image.key ? qaImageUrls[image.key] : '';
          return (
            <div className="ai-qa-thumb" key={`${image.key || index}`} title={image.label || ''}>
              {src ? <img src={src} alt={image.label || ''} draggable={false} /> : <span className="ai-hl-thumb-fallback" />}
            </div>
          );
        })}
      </div>
    );
  };

  const renderQaItem = (item: QaItem, index: number) => {
    if (item.role === 'user') {
      return (
        <div className="ai-qa-turn user" key={item.id || `user-${index}`}>
          {renderQaImages(item)}
          <div className="ai-qa-user-bubble">{item.text || ''}</div>
        </div>
      );
    }
    const process = Array.isArray(item.process) ? item.process : [];
    const sources = Array.isArray(item.sources) ? item.sources.filter(Boolean) : [];
    return (
      <div className="ai-qa-turn assistant" key={item.id || `assistant-${index}`}>
        {process.length ? (
          <details className="ai-qa-process">
            <summary>查看过程 · {process.length} 步</summary>
            <div className="ai-qa-process-list">
              {process.map((step, stepIndex) => (
                <div className="ai-qa-process-row" key={step.id || `${index}-${stepIndex}`}>
                  <div className="ai-qa-process-head">
                    <span className="ai-qa-process-title">{processTitle(step)}</span>
                    {step.meta ? <span className="ai-qa-process-meta">{step.meta}</span> : null}
                  </div>
                  {step.detail ? <div className="ai-qa-process-detail">{step.detail}</div> : null}
                  {step.kind === 'thinking' && step.thinking ? (
                    <div className="ai-qa-process-thinking">
                      <RichText text={step.thinking} />
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </details>
        ) : null}
        <div className="ai-qa-answer">
          <RichText text={item.text || ''} />
        </div>
        {sources.length ? (
          <div className="ai-qa-sources">依据：{sources.join(' · ')}</div>
        ) : null}
      </div>
    );
  };

  const refreshDisabled = analyzing;
  const showAnalyzeErrorCard = !!analyzeError && !analyzing && !bundle;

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
          <div className="ai-tabs" role="tablist" aria-label="AI 陪看">
            {TABS.map((tab) => (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`ai-tab${activeTab === tab.id ? ' is-active' : ''}`}
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {bundle?.agent_warning ? (
            <div className="ai-agent-warning" role="status">
              <span>{bundle.agent_warning}</span>
              <button
                type="button"
                className="ai-inline-action"
                disabled={refreshDisabled}
                onClick={() => ctx.bvid && void runAnalyze(ctx.bvid, true)}
              >
                {analyzing ? '正在重新分析…' : '重新分析'}
              </button>
            </div>
          ) : null}

          {!ctx.bvid ? (
            <div className="ai-feed">
              <div className="ai-card ai-unsupported">
                当前播放的不是 B 站视频，AI 陪看暂时用不了。打开一个带 BV 号的视频后再试。
              </div>
            </div>
          ) : (
            <>
              {activeTab === 'overview' ? (
                <div className="ai-feed">
                  {overviewBlocks.length ? (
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

                  {showAnalyzeErrorCard ? (
                    <section className="ai-card ai-error-card">
                      <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                      <p>{analyzeError}</p>
                      <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                        重试
                      </button>
                    </section>
                  ) : null}

                  {bundleLoaded && !showAnalyzeErrorCard && !overviewBlocks.length && (!bundle || bundleInProgress || analyzing) ? (
                    <section className="ai-card ai-skeleton-card" aria-busy="true">
                      <div className="ai-sec-title"><span className="ai-sec-name">视频速览</span></div>
                      <div className="ai-skeleton-line" />
                      <div className="ai-skeleton-line short" />
                      <div className="ai-skeleton-line tiny" />
                    </section>
                  ) : null}

                  {bundleLoaded && !showAnalyzeErrorCard && !bundleInProgress && !analyzing && !overviewBlocks.length ? (
                    <div className="ai-tab-empty">
                      <div className="ai-tab-empty-title">还没有速览</div>
                      <div className="ai-tab-empty-desc">分析会边读边写速览，想到一段就插入一段。</div>
                      <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                        开始分析
                      </button>
                    </div>
                  ) : null}

                  {showRating ? (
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
              ) : null}

              {activeTab === 'analysis' ? (
                <div className="ai-feed">
                  {insights ? (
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

                  {showAnalyzeErrorCard ? (
                    <section className="ai-card ai-error-card">
                      <div className="ai-sec-title"><span className="ai-sec-name">结构化分析</span></div>
                      <p>{analyzeError}</p>
                      <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                        重试
                      </button>
                    </section>
                  ) : null}

                  {bundleLoaded && !showAnalyzeErrorCard && !insights && (bundleInProgress || analyzing || !bundle) ? (
                    <section className="ai-card ai-skeleton-card" aria-busy="true">
                      <div className="ai-sec-title"><span className="ai-sec-name">结构化分析</span></div>
                      <div className="ai-skeleton-line" />
                      <div className="ai-skeleton-line short" />
                      <div className="ai-skeleton-line" />
                      <div className="ai-skeleton-line tiny" />
                    </section>
                  ) : null}

                  {bundleLoaded && !showAnalyzeErrorCard && !insights && !bundleInProgress && !analyzing && bundle ? (
                    <div className="ai-tab-empty">
                      <div className="ai-tab-empty-title">还没有分析</div>
                      <div className="ai-tab-empty-desc">分析会边读边写信息点，想到一条就插入一条。</div>
                      <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                        开始分析
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {activeTab === 'timeline' ? (
                <div className="ai-feed">
                  {clips.length ? (
                    <section className="ai-section ai-clips">
                      <div className="ai-sec-title">
                        <span className="ai-sec-name">时间轴</span>
                        <span className="ai-sec-meta">
                          <span className="ai-sec-count">{clips.length} 段</span>
                          <span className="ai-sec-now">{clock(positionS)}</span>
                        </span>
                      </div>
                      {bundle?.clips_mode !== 'chapters' ? (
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
                        {clips.map((clip, index) => {
                          const start = clip.start_s;
                          const ms = Math.round(start * 1000);
                          const frame = previewFrames[String(ms)];
                          const current = index === activeClipIndex;
                          return (
                            <button
                              type="button"
                              className={`ai-hl-row${positionS >= start ? ' is-passed' : ''}${clip.continuesPrev ? ' is-continued' : ''}${current ? ' is-current' : ''}`}
                              key={clip.id}
                              data-id={clip.id}
                              data-start={clip.start_s}
                              data-end={clip.end_s}
                              data-current={current ? 'true' : undefined}
                              aria-current={current ? 'true' : undefined}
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

                  {bundleLoaded && !clips.length && (bundleInProgress || analyzing || !bundle) ? (
                    <section className="ai-card ai-skeleton-card" aria-busy="true">
                      <div className="ai-sec-title"><span className="ai-sec-name">时间轴</span></div>
                      <div className="ai-skeleton-line" />
                      <div className="ai-skeleton-line short" />
                      <div className="ai-skeleton-line" />
                    </section>
                  ) : null}

                  {bundleLoaded && !clips.length && !bundleInProgress && !analyzing && bundle ? (
                    <div className="ai-tab-empty">
                      <div className="ai-tab-empty-title">还没有时间轴</div>
                      <div className="ai-tab-empty-desc">分析会随进度生成整期分段，点一下就能跳转。</div>
                      <button type="button" className="ai-btn" onClick={() => void runAnalyze(ctx.bvid, true)}>
                        开始分析
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {activeTab === 'ask' ? (
                <div className="ai-ask">
                  <div className="ai-feed ai-ask-list" ref={askScrollRef}>
                    {qa.map(renderQaItem)}
                    {pendingAsk ? (
                      <>
                        <div className="ai-qa-turn user" key="pending-user">
                          {pendingAsk.localImage ? (
                            <div className="ai-qa-user-images">
                              <div className="ai-qa-thumb">
                                <img src={pendingAsk.localImage} alt="" draggable={false} />
                              </div>
                            </div>
                          ) : null}
                          <div className="ai-qa-user-bubble">{pendingAsk.question}</div>
                        </div>
                        <div className="ai-qa-pending" aria-busy="true" key="pending-answer">
                          <div className="ai-qa-pending-label">
                            <span className="ai-loading-dots"><i /><i /><i /></span>
                            <span>正在思考…</span>
                          </div>
                          <div className="ai-skeleton-line" />
                          <div className="ai-skeleton-line short" />
                        </div>
                      </>
                    ) : null}
                    {!qaLoaded && !pendingAsk ? (
                      <div className="ai-qa-pending" aria-busy="true">
                        <div className="ai-skeleton-line" />
                        <div className="ai-skeleton-line short" />
                      </div>
                    ) : null}
                    {qaLoaded && !qa.length && !pendingAsk && !askPending ? (
                      <div className="ai-ask-empty">
                        <div className="ai-ask-empty-kicker">✦ 提问</div>
                        <div className="ai-ask-empty-title">向这个视频提问</div>
                        <div className="ai-ask-empty-desc">
                          不用等速览和分析完成，现在就可以提问；分析完成后会自动把对应的上下文带进后续回答。
                        </div>
                        <div className="ai-ask-suggestions">
                          {ASK_SUGGESTIONS.map((question) => (
                            <button
                              type="button"
                              className="ai-ask-suggestion"
                              key={question}
                              onClick={() => void askNow(question)}
                            >
                              {question}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                    <div className="ai-ask-end" />
                  </div>

                  <div className="ai-ask-composer">
                    {attachment ? (
                      <div className="ai-attachment">
                        <img src={attachment.dataUrl} alt="" draggable={false} />
                        <span>{attachment.label}</span>
                        <button type="button" onClick={() => setAttachment(null)}>移除</button>
                      </div>
                    ) : null}
                    <div className="ai-ask-tools">
                      <div className="ai-ask-scope" role="group" aria-label="提问范围">
                        <button
                          type="button"
                          className={askScope === 'video' ? 'is-active' : ''}
                          onClick={() => setAskScope('video')}
                        >
                          整期
                        </button>
                        <span aria-hidden="true">·</span>
                        <button
                          type="button"
                          className={askScope === 'clip' ? 'is-active' : ''}
                          onClick={() => setAskScope('clip')}
                        >
                          当前片段
                        </button>
                      </div>
                      <button
                        type="button"
                        className="ai-capture-btn"
                        disabled={!!capture?.loading || askPending}
                        onClick={() => void startCapture()}
                      >
                        {capture?.loading ? '截取中…' : '截取当前画面'}
                      </button>
                    </div>
                    <div className="ai-ask-input-row">
                      <textarea
                        className="ai-ask-input"
                        rows={1}
                        value={askText}
                        placeholder="问这个视频的任何问题…"
                        onChange={(event) => setAskText(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            void askNow();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="ai-ask-send"
                        disabled={(!askText.trim() && !attachment) || askPending}
                        onClick={() => void askNow()}
                      >
                        {askPending ? '…' : '发送'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </>
      )}

      {capture ? (
        <div className="ai-capture-mask" role="dialog" aria-modal="true" aria-label="截取当前画面">
          <div className="ai-capture-modal">
            <div className="ai-capture-head">
              <span>截取当前画面</span>
              <button
                type="button"
                onClick={() => {
                  captureSeqRef.current += 1;
                  captureDragRef.current = null;
                  setCaptureSelection(null);
                  setCapture(null);
                }}
              >
                取消
              </button>
            </div>
            {capture.loading ? (
              <div className="ai-capture-loading">
                <div className="ai-loading-dots"><i /><i /><i /></div>
                <span>正在读取当前画面…</span>
              </div>
            ) : (
              <>
                <div
                  className="ai-capture-stage"
                  ref={captureSurfaceRef}
                  onPointerDown={(event) => {
                    const point = capturePoint(event);
                    if (!point) return;
                    event.currentTarget.setPointerCapture?.(event.pointerId);
                    captureDragRef.current = point;
                    setCaptureSelection({ x: point.x, y: point.y, w: 0, h: 0 });
                  }}
                  onPointerMove={(event) => {
                    const start = captureDragRef.current;
                    if (!start) return;
                    const point = capturePoint(event);
                    if (!point) return;
                    setCaptureSelection({
                      x: Math.min(start.x, point.x),
                      y: Math.min(start.y, point.y),
                      w: Math.abs(point.x - start.x),
                      h: Math.abs(point.y - start.y),
                    });
                  }}
                  onPointerUp={(event) => {
                    captureDragRef.current = null;
                    event.currentTarget.releasePointerCapture?.(event.pointerId);
                    setCaptureSelection((prev) => {
                      if (prev && prev.w < 0.02 && prev.h < 0.02) return null;
                      return prev;
                    });
                  }}
                  onPointerCancel={() => {
                    captureDragRef.current = null;
                  }}
                >
                  <img src={capture.dataUrl} alt="" draggable={false} />
                  {captureSelection && captureSelection.w > 0 && captureSelection.h > 0 ? (
                    <div
                      className="ai-capture-sel"
                      style={{
                        left: `${captureSelection.x * 100}%`,
                        top: `${captureSelection.y * 100}%`,
                        width: `${captureSelection.w * 100}%`,
                        height: `${captureSelection.h * 100}%`,
                      }}
                    />
                  ) : null}
                </div>
                <div className="ai-capture-tip">拖动鼠标框选要提问的画面区域；不框选则发送整张画面。</div>
                <div className="ai-capture-actions">
                  <button
                    type="button"
                    className="ai-btn"
                    onClick={() => setCaptureSelection(null)}
                  >
                    清除框选
                  </button>
                  <button type="button" className="ai-ask-send" onClick={() => void confirmCapture()}>
                    使用这张画面
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
