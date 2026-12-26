import React, { useCallback, useEffect, useRef, useState } from 'react';
import { call, formatCount } from '../api';
import { AgentTrace } from '../components/AgentTrace';
import { useToast } from '../hooks';
import type {
  FishAgent,
  FishAgentStep,
  FishChatList,
  FishChatMeta,
  FishState,
  RecSummary,
} from '../types';

/// `fish.agent.info` is static for the app session (tool catalogue + schemas).
/// Keeping the fetched payload in module scope lets the 工具 tab render its
/// list synchronously on the very first click instead of mounting a spinner.
let agentInfoCache: any = null;

function stateLabel(value: any): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return Object.keys(value)[0] || '';
  return '';
}

function stateError(value: any): string {
  if (!value || typeof value !== 'object') return '';
  return String(value.Error || '');
}

function SendIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 19V5" />
      <path d="M6 11l6-6 6 6" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

function HistoryIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function MemoryIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 4a3 3 0 0 0-3 3v1a3 3 0 0 0 0 6v1a3 3 0 0 0 3 3" />
      <path d="M15 4a3 3 0 0 1 3 3v1a3 3 0 0 1 0 6v1a3 3 0 0 1-3 3" />
      <path d="M12 4v16" />
      <path d="M9 9h3M12 15h3" />
    </svg>
  );
}

function TraceIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h16" />
      <path d="M4 12h9" />
      <path d="M4 18h13" />
      <circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="20" cy="18" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7h16" />
      <path d="M10 11v6M14 11v6" />
      <path d="M6 7l1 13h10l1-13" />
      <path d="M9 7V4h6v3" />
    </svg>
  );
}

function chatTime(ts: number): string {
  if (!ts) return '';
  const date = new Date(ts * 1000);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function usageDuration(ms: number): string {
  const value = Math.max(0, Number(ms) || 0);
  if (value <= 0) return '0s';
  if (value < 1_000) return `${Math.round(value)}ms`;
  const seconds = value / 1_000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const totalMinutes = Math.floor(seconds / 60);
  const restSeconds = Math.round(seconds % 60);
  if (totalMinutes < 60) {
    return restSeconds ? `${totalMinutes}m ${restSeconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function chatElapsed(chat: FishChatMeta): number {
  const span = Math.max(0, Number(chat.updated_at || 0) - Number(chat.created_at || 0)) * 1000;
  return Number(chat.model_ms || 0) > 0 ? Number(chat.model_ms) : span;
}

function chatUsageTitle(chat: FishChatMeta): string {
  const tokensIn = Number(chat.tokens_in || 0);
  const tokensOut = Number(chat.tokens_out || 0);
  const cached = Number(chat.tokens_cached || 0);
  const total = tokensIn + tokensOut;
  return [
    `输入 ${formatCount(tokensIn)}（缓存命中 ${formatCount(cached)} / 未命中 ${formatCount(Math.max(0, tokensIn - cached))}）`,
    `输出 ${formatCount(tokensOut)} · 合计 ${formatCount(total)} tokens`,
    `用时 ${usageDuration(chatElapsed(chat))}${Number(chat.model_ms || 0) > 0 ? '（模型调用累计）' : '（对话跨度）'}`,
    `DeepSeek V4.1 Flash 官网价（峰/闲）估算：¥${Number(chat.cost_cny || 0).toFixed(4)}`,
    '未扣法定节假日。',
  ].join('\n');
}

function FindingCard({
  finding,
  onOpen,
  onAsk,
  onFeedback,
}: {
  finding: any;
  onOpen: (bvid: string) => void;
  onAsk: (finding: any) => void;
  onFeedback: (id: number, status: 'saved' | 'ignored') => void;
}) {
  const score = Number(finding?.score || 0);
  const highlights = Array.isArray(finding?.highlights) ? finding.highlights : [];
  const status = String(finding?.status || 'new');
  return (
    <article className={`agent-finding${status === 'ignored' ? ' ignored' : ''}`}>
      <div className="agent-finding-score">
        <strong>{score.toFixed(1)}</strong>
        <span>{finding?.verdict || '可以看'}</span>
      </div>
      <div className="agent-finding-body">
        <div className="agent-finding-top">
          <span>{finding?.up_name || 'UP'}</span>
          {finding?.time_cost_min ? <span>约 {finding.time_cost_min} 分钟</span> : null}
          {finding?.best_segment ? <span>建议 {finding.best_segment}</span> : null}
        </div>
        <h3>{finding?.title || finding?.bvid}</h3>
        <p className="agent-finding-line">{finding?.one_line}</p>
        {finding?.why_you ? <p className="agent-finding-why">{finding.why_you}</p> : null}
        {highlights.length ? (
          <div className="agent-finding-highlights">
            {highlights.slice(0, 4).map((point: any, index: number) => (
              <span key={`${point.at}-${index}`}>
                {point.at ? <b>{point.at}</b> : null}
                {point.title}
              </span>
            ))}
          </div>
        ) : null}
        <div className="agent-finding-actions">
          <button type="button" className="agent-finding-primary" onClick={() => onOpen(finding.bvid)}>
            去看
          </button>
          <button type="button" onClick={() => onAsk(finding)}>
            让 Agent 深挖
          </button>
          <button
            type="button"
            disabled={status === 'saved'}
            onClick={() => onFeedback(Number(finding.id), 'saved')}
          >
            {status === 'saved' ? '已保存' : '保存'}
          </button>
          <button
            type="button"
            disabled={status === 'ignored'}
            onClick={() => onFeedback(Number(finding.id), 'ignored')}
          >
            {status === 'ignored' ? '已忽略' : '不感兴趣'}
          </button>
        </div>
      </div>
    </article>
  );
}

/// The 主动 tab owns the one-second heartbeat and the single-BV analysis.
/// Paste one BV, click once: the trace starts at the system prompt and shows
/// every tool row, the model's reasoning and the final report.
function ActiveLoopPane({
  snapshot,
  onRefresh,
}: {
  snapshot: any;
  onRefresh: () => void;
}) {
  const [tick, setTick] = useState(0);
  const [lastTick, setLastTick] = useState('');
  const [bvid, setBvid] = useState(() => localStorage.getItem('biibiagent:agent-bv') || '');
  const [mode, setMode] = useState<'fast' | 'agent'>(() =>
    localStorage.getItem('biibiagent:active-mode') === 'agent' ? 'agent' : 'fast',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<any[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const wasRunning = useRef(false);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setTick((value) => value + 1);
      setLastTick(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  const running = Boolean(snapshot?.active_running);
  const note = String(snapshot?.active_note || '');
  const report = String(snapshot?.active_report || '');
  const activeMode = String(snapshot?.active_mode || '');
  const fastMode = activeMode === 'fast';
  const agent = (snapshot?.active_agent || null) as FishAgent | null;
  const current = Array.isArray(snapshot?.active_current) ? snapshot.active_current : null;
  const tokensIn = Number(agent?.tokens_in || 0);
  const tokensOut = Number(agent?.tokens_out || 0);
  const cost = Number(agent?.cost_cny || 0);

  const loadHistory = useCallback(async () => {
    try {
      const rows = await call<any[]>('fish.agent.active.history', { limit: 1000 });
      setHistory(Array.isArray(rows) ? rows : []);
    } catch {
      /* engine may still be booting */
    }
  }, []);
  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);
  useEffect(() => {
    if (wasRunning.current && !running) void loadHistory();
    wasRunning.current = running;
  }, [running, loadHistory]);

  const chooseMode = (next: 'fast' | 'agent') => {
    if (running) return;
    setMode(next);
    localStorage.setItem('biibiagent:active-mode', next);
  };

  const loadRun = async (run: any) => {
    if (running || historyBusy) return;
    setHistoryBusy(true);
    setError('');
    try {
      await call('fish.agent.active.history.load', { id: Number(run.id) });
      if (run.mode === 'fast' || run.mode === 'agent') chooseMode(run.mode);
      if (run.bvid) {
        setBvid(run.bvid);
        localStorage.setItem('biibiagent:agent-bv', run.bvid);
      }
      onRefresh();
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setHistoryBusy(false);
    }
  };

  const start = async () => {
    if (running || busy) return;
    const matched = bvid.trim().match(/BV[0-9A-Za-z]{10}/);
    if (!matched) {
      setError('请输入有效的 BV 号，例如 BV1xx411c7mD');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const id = matched[0];
      setBvid(id);
      localStorage.setItem('biibiagent:agent-bv', id);
      await call('fish.agent.active.video.start', { bvid: id, mode });
      onRefresh();
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await call('fish.agent.active.stop');
      onRefresh();
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setBusy(false);
    }
  };

  const copyReport = () => {
    if (!report) return;
    const pending = navigator.clipboard?.writeText(report);
    if (pending) void pending.catch(() => {});
  };

  return (
    <main className="agent-active">
      <section className="agent-active-control">
        <div className="agent-active-head">
          <span className={`agent-active-dot ${running ? 'on' : ''}`} />
          <span className="agent-active-state">
            {running ? '分析中' : agent ? '已完成' : '循环中'}
          </span>
          <span className="agent-active-note">
            {note || (running ? '准备中…' : '待命 · 每秒 tick 一次')}
          </span>
          <span className="agent-active-tick" aria-label={`已运行 ${tick} 次`}>
            TICK {tick.toString().padStart(4, '0')}
          </span>
        </div>
        <div className="agent-active-meta">
          <span>视频分析</span>
          <span>1000 ms</span>
          <span>{running ? '分析中' : agent ? '上次分析' : '未开始'}</span>
          {agent ? (
            <span>
              输入 {formatCount(tokensIn)} · 输出 {formatCount(tokensOut)} · ¥{cost.toFixed(4)}
            </span>
          ) : null}
          <span className="agent-active-count">上次 {lastTick || '等待第一次 tick'}</span>
        </div>
        <div className="agent-active-config">
          <label className="agent-active-bv">
            BV 号
            <input
              value={bvid}
              disabled={running}
              spellCheck={false}
              placeholder="BV1xx411c7mD"
              onChange={(event) => setBvid(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void start();
              }}
            />
          </label>
          <button
            type="button"
            className="agent-active-start"
            disabled={running || busy}
            onClick={() => void start()}
          >
            {running ? '分析中…' : mode === 'fast' ? '开始快速分析' : '开始进阶分析'}
          </button>
          {running ? (
            <button
              type="button"
              className="agent-active-stop"
              disabled={busy}
              onClick={() => void stop()}
            >
              停止
            </button>
          ) : null}
        </div>
        <div className="agent-active-modes">
          <button
            type="button"
            className={mode === 'fast' ? 'on' : ''}
            disabled={running}
            onClick={() => chooseMode('fast')}
          >
            快速分析
          </button>
          <button
            type="button"
            className={mode === 'agent' ? 'on' : ''}
            disabled={running}
            onClick={() => chooseMode('agent')}
          >
            进阶分析
          </button>
          <span className="agent-active-mode-note">
            {mode === 'fast'
              ? '一次模型调用：字幕 / 评论 / 弹幕合并，直接出时间推荐列表；信息不够返回空列表。'
              : 'Agent 自己调用工具看细节，适合长视频、纯画面或需要反复查证据的视频。'}
          </span>
        </div>
        {error ? <div className="agent-active-error">{error}</div> : null}
        {running || report ? (
          <div className="agent-active-progress">
            <span>{note || '分析中…'}</span>
            {current ? (
              <span className="agent-active-current">
                《{String(current[1] || current[0])}》
              </span>
            ) : null}
          </div>
        ) : null}
      </section>
      <section className="agent-active-history">
        <button
          type="button"
          className="agent-active-history-toggle"
          onClick={() => {
            if (!historyOpen) void loadHistory();
            setHistoryOpen((value) => !value);
          }}
        >
          <span>历史记录</span>
          <span className="agent-active-history-count">{history.length}</span>
          <span className="agent-active-history-chevron">{historyOpen ? '收起' : '展开'}</span>
        </button>
        {historyOpen ? (
          <div className="agent-active-history-list">
            {history.length ? (
              history.map((run) => {
                const status =
                  run.state === 'empty'
                    ? '材料不足'
                    : run.state === 'error'
                      ? '分析失败'
                      : String(run.verdict || '');
                return (
                  <button
                    type="button"
                    key={run.id}
                    className={`agent-active-history-item ${run.state === 'empty' ? 'empty' : ''}`}
                    disabled={running || historyBusy}
                    onClick={() => void loadRun(run)}
                  >
                    <span className={`agent-active-history-mode ${run.mode === 'agent' ? 'agent' : 'fast'}`}>
                      {run.mode === 'agent' ? '进阶' : '快速'}
                    </span>
                    <span className="agent-active-history-title">{run.title || run.bvid}</span>
                    <span className="agent-active-history-meta">
                      {run.bvid}
                      {run.created_at
                        ? ` · ${new Date(run.created_at * 1000).toLocaleString('zh-CN', {
                            month: 'numeric',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}`
                        : ''}
                      {status ? ` · ${status}` : ''}
                    </span>
                  </button>
                );
              })
            ) : (
              <div className="agent-active-history-empty">还没有分析记录。</div>
            )}
          </div>
        ) : null}
      </section>
      <section className="agent-active-findings">
        {agent ? (
          <div className="agent-active-process">
            <div className="agent-active-process-head">
              <span>模型过程</span>
              <span>
                {agent.model || 'deepseek-v4.1-flash'} · 输入 {formatCount(tokensIn)} · 输出{' '}
                {formatCount(tokensOut)} · ¥{cost.toFixed(4)}
              </span>
            </div>
            <div className="agent-trace-body agent-active-trace">
              <AgentTrace
                key={`${agent.bvid || 'video'}-${agent.started_at}`}
                agent={agent}
                systemPrompt={agent.system_prompt}
                userPrompt={agent.user_prompt}
                foldAll
                startAtTop
                full
                rawTools
              />
            </div>
          </div>
        ) : (
          <div className="agent-active-empty">
            <p>{running ? '正在读取视频…' : '输入一个 BV 号，选择快速或进阶分析。'}</p>
            <p>
              快速分析：一次模型调用，把字幕、评论、弹幕合并成时间推荐列表；信息不够返回空列表。
              进阶分析：Agent 自己调用工具看细节，适合长视频、纯画面或需要反复查证据的视频。不会自动播放。
            </p>
          </div>
        )}
        {report && !fastMode ? (
          <div className="agent-active-report">
            <div className="agent-active-report-head">
              <span>{running ? '最终报告（实时更新）' : '最终报告'}</span>
              <button type="button" onClick={copyReport}>复制</button>
            </div>
            <pre>{report}</pre>
          </div>
        ) : null}
      </section>
    </main>
  );
}

/// Shared chrome for the in-page inspector sheets: title, live dot and a close
/// action. No OS window, no remembered bounds.
function PanelFrame({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="agent-sheet-card" role="dialog" aria-label={title}>
      <header className="agent-sheet-head">
        <span className="agent-dev-dot live" aria-hidden="true" />
        <span className="agent-dev-brand">{title}</span>
        <button type="button" className="agent-dev-icon" title="关闭" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="agent-sheet-body">{children}</div>
    </section>
  );
}

function findingPrompt(finding: any) {
  const title = String(finding?.title || finding?.bvid || '');
  const bvid = String(finding?.bvid || '');
  return `深挖《${title}》（${bvid}）：先判断值不值得看，再用字幕和分段画面给出至少 3 个具体时间点，说明每个点新在哪、能用来做什么。`;
}

function InboxPanel({
  onClose,
  onAsk,
}: {
  onClose: () => void;
  onAsk: (prompt: string) => void;
}) {
  const { toast, show } = useToast();
  const [findings, setFindings] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    try {
      const data = await call<any[]>('fish.agent.active.findings', { limit: 100 });
      setFindings(Array.isArray(data) ? data : []);
    } catch (reason: any) {
      if (!quiet) show(reason?.message || String(reason), true);
    } finally {
      if (!quiet) setBusy(false);
    }
  }, [show]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(true), 5000);
    const focus = () => void load(true);
    window.addEventListener('focus', focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [load]);
  const feedback = async (id: number, status: 'saved' | 'ignored' | 'new') => {
    try {
      await call('fish.agent.active.feedback', { id, status });
      setFindings((current) => current.map((finding) => (finding.id === id ? { ...finding, status } : finding)));
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    }
  };
  const open = (bvid: string) => {
    if (!bvid) return;
    window.biibiagent?.shell?.open?.(`https://www.bilibili.com/video/${bvid}`)?.catch?.(() => {});
  };
  const ask = (finding: any) => {
    if (!finding?.bvid) return;
    onAsk(findingPrompt(finding));
  };
  const visible = findings.filter((finding) => finding?.status !== 'ignored');
  return (
    <PanelFrame title="发现收件箱" onClose={onClose}>
      <div className="agent-window-head">
        <span>全部发现</span>
        <span className="agent-window-count">{visible.length}</span>
        <button type="button" onClick={() => void load()} disabled={busy}>
          {busy ? '读取中…' : '刷新'}
        </button>
      </div>
      <div className="agent-window-body">
        {visible.length ? (
          visible.map((finding) => (
            <FindingCard
              key={finding.id || finding.bvid}
              finding={finding}
              onOpen={open}
              onAsk={ask}
              onFeedback={(id, status) => void feedback(id, status)}
            />
          ))
        ) : (
          <div className="agent-active-empty">
            <p>还没有发现。</p>
            <p>开启主动巡逻后会出现在这里。</p>
          </div>
        )}
      </div>
      {toast ? <div className={`toast ${toast.error ? 'toast-error' : ''}`}>{toast.text}</div> : null}
    </PanelFrame>
  );
}

function MemoryPanel({ onClose }: { onClose: () => void }) {
  const { toast, show } = useToast();
  const [likes, setLikes] = useState('');
  const [dislikes, setDislikes] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    try {
      const data = await call<any>('fish.agent.taste.get');
      setLikes(Array.isArray(data?.likes) ? data.likes.join('\n') : '');
      setDislikes(Array.isArray(data?.dislikes) ? data.dislikes.join('\n') : '');
      setNotes(String(data?.notes || ''));
    } catch {
      /* engine may still be booting; focus will retry */
    }
  }, []);
  useEffect(() => {
    void load();
    const focus = () => void load();
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [load]);
  const save = async () => {
    setSaving(true);
    try {
      const split = (text: string) =>
        text
          .split(/[\n,，]/)
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 30);
      await call('fish.agent.taste.set', {
        value: { likes: split(likes), dislikes: split(dislikes), notes: notes.trim() },
      });
      show('口味已保存');
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <PanelFrame title="口味记忆" onClose={onClose}>
      <div className="agent-window-body agent-memory-window">
        <label className="agent-memory-field">
          <span>我喜欢</span>
          <textarea value={likes} onChange={(event) => setLikes(event.target.value)} placeholder="一行一个，例如：Rust、纪录片、长教程" />
        </label>
        <label className="agent-memory-field">
          <span>我不喜欢</span>
          <textarea value={dislikes} onChange={(event) => setDislikes(event.target.value)} placeholder="一行一个，例如：标题党、超过 40 分钟" />
        </label>
        <label className="agent-memory-field">
          <span>备注</span>
          <textarea value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="例如：通勤时看 20 分钟以内；晚上可以看长视频。" />
        </label>
        <p className="agent-memory-hint">保存或不感兴趣时，发现的标签会自动写进口味。</p>
        <button type="button" className="agent-memory-save" onClick={save} disabled={saving}>
          {saving ? '保存中…' : '保存口味'}
        </button>
      </div>
      {toast ? <div className={`toast ${toast.error ? 'toast-error' : ''}`}>{toast.text}</div> : null}
    </PanelFrame>
  );
}

function TracePanel({ onClose }: { onClose: () => void }) {
  const [snapshot, setSnapshot] = useState<any>(null);
  const load = useCallback(async () => {
    try {
      const data = await call<FishState>('fish.state');
      setSnapshot(data?.snapshot || null);
    } catch {
      /* engine may still be booting; focus will retry */
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 1000);
    const focus = () => void load();
    window.addEventListener('focus', focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [load]);
  const activeAgent = (snapshot?.active_agent || null) as FishAgent | null;
  const tokensIn = Number(snapshot?.active_tokens_in || 0);
  const tokensOut = Number(snapshot?.active_tokens_out || 0);
  const tokensCached = Number(snapshot?.active_tokens_cached || 0);
  const cost = Number(snapshot?.active_cost_cny || 0);
  return (
    <PanelFrame title="本轮过程" onClose={onClose}>
      <div className="agent-trace-stats">
        <span>{activeAgent?.model || 'deepseek-v4.1-flash'}</span>
        <span>输入 {formatCount(tokensIn)}</span>
        <span>输出 {formatCount(tokensOut)}</span>
        <span>缓存 {formatCount(tokensCached)}</span>
        <b>{formatCount(tokensIn + tokensOut)} tok · ¥{cost.toFixed(4)}</b>
      </div>
      <div className="agent-trace-body agent-window-trace">
        {activeAgent ? (
          <AgentTrace
            key={`${activeAgent.bvid}-${activeAgent.started_at}`}
            agent={activeAgent}
            full
            systemPrompt={activeAgent.system_prompt}
            userPromptOpen={false}
            rawTools
            startAtTop
            foldAll
          />
        ) : (
          <div className="agent-active-empty">
            <p>还没有过程。</p>
            <p>开启主动巡逻后，每一步工具、系统提示词和 token 都会出现在这里。</p>
          </div>
        )}
      </div>
    </PanelFrame>
  );
}

/// Main-app Agent page. This is the former standalone conversation column,
/// now rendered inside the shell: one header, one transcript, one composer,
/// with tools and inspector panels opening as sheets over the page.
export default function AgentPage() {
  return <AgentChat />;
}

type AgentMode = 'active' | 'chat' | 'rec' | 'lake' | 'knowledge' | 'history' | 'tools';

/// Saved history loads lazily from fish.agent.chats: 20 rows per page and
/// another page is prefetched when the list is within five rows of its end.
const HISTORY_PAGE_SIZE = 20;
const HISTORY_PREFETCH_ROWS = 5;

/// The Agent conversation column now runs inside the main shell. It is still
/// a single flat column: no page chrome, no helper copy, no empty-state
/// instructions. Window chrome lives on the shell, not here.
function AgentChat() {
  const { toast, show } = useToast();
  const [state, setState] = useState<FishState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [chatText, setChatText] = useState('');
  const [sending, setSending] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [info, setInfo] = useState<any>(() => agentInfoCache);
  const [providerStatus, setProviderStatus] = useState<any>(null);
  const [chats, setChats] = useState<FishChatMeta[]>([]);
  const [chatsTotal, setChatsTotal] = useState(0);
  const [chatsHasMore, setChatsHasMore] = useState(false);
  const [chatsLoadingMore, setChatsLoadingMore] = useState(false);
  const [chatsTotals, setChatsTotals] = useState<FishChatList['totals'] | null>(null);
  const [currentChatId, setCurrentChatId] = useState('');
  const [dbView, setDbView] = useState<{ id: string; agent: FishAgent } | null>(null);
  const [switchingChat, setSwitchingChat] = useState(false);
  const [chatsRefreshing, setChatsRefreshing] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState('');
  const [clearConfirm, setClearConfirm] = useState(false);
  const [panel, setPanel] = useState<'inbox' | 'memory' | 'trace' | null>(null);
  const [mode, setMode] = useState<AgentMode>(() => {
    const saved = localStorage.getItem('biibiagent:agent-mode');
    return saved === 'active' ||
      saved === 'rec' ||
      saved === 'lake' ||
      saved === 'knowledge' ||
      saved === 'history' ||
      saved === 'tools'
      ? saved
      : 'chat';
  });
  const [posterId, setPosterId] = useState('');
  const autoSelected = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const historyListRef = useRef<HTMLDivElement | null>(null);
  const currentChatIdRef = useRef(currentChatId);
  const chatsRef = useRef<FishChatMeta[]>([]);
  const chatsHasMoreRef = useRef(false);
  const chatsLoadingMoreRef = useRef(false);
  const modeRef = useRef(mode);
  useEffect(() => {
    currentChatIdRef.current = currentChatId;
  }, [currentChatId]);

  // The chat transcript is a frontend of the SQLite backend: poll only the
  // rows whose revision changed and merge them into the local ordered view.
  useEffect(() => {
    let disposed = false;
    let timer = 0;
    const id = currentChatId;
    let since = 0;
    let order: string[] = [];
    const rows = new Map<string, FishAgentStep>();
    let metaSig = '';
    if (!id) {
      setDbView(null);
      return;
    }
    setDbView(null);
    const poll = async () => {
      if (disposed) return;
      let delay = 550;
      try {
        const res = await call<any>('fish.agent.chat.poll', { id, since });
        if (disposed) return;
        if (!res || res.missing) {
          setDbView(null);
          delay = 700;
        } else {
          if (res.reset) {
            order = [];
            rows.clear();
            metaSig = '';
          }
          let changed = false;
          for (const del of res.deleted || []) {
            if (rows.delete(String(del))) changed = true;
          }
          for (const row of res.upserts || []) {
            if (row && typeof row === 'object' && row.id) {
              rows.set(String(row.id), row as FishAgentStep);
              changed = true;
            }
          }
          const nextOrder: string[] = Array.isArray(res.order) ? res.order.map((value: any) => String(value)) : [];
          if (nextOrder.length !== order.length || nextOrder.some((value, index) => value !== order[index])) {
            order = nextOrder;
            changed = true;
          }
          const meta = res.meta && typeof res.meta === 'object' ? res.meta : {};
          const nextMetaSig = JSON.stringify(meta);
          if (nextMetaSig !== metaSig) {
            metaSig = nextMetaSig;
            changed = true;
          }
          since = Number(res.revision || 0);
          if (changed) {
            const steps = order.map((stepId) => rows.get(stepId)).filter(Boolean) as FishAgentStep[];
            setDbView({ id, agent: { ...(meta as any), steps } as FishAgent });
          }
          delay = Number(meta.busy || 0) > 0 || meta.state === 'running' || changed ? 120 : 550;
        }
      } catch {
        delay = 900;
      }
      if (!disposed) timer = window.setTimeout(poll, delay);
    };
    timer = window.setTimeout(poll, 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [currentChatId]);
  useEffect(() => {
    chatsRef.current = chats;
  }, [chats]);
  useEffect(() => {
    chatsHasMoreRef.current = chatsHasMore;
  }, [chatsHasMore]);
  useEffect(() => {
    chatsLoadingMoreRef.current = chatsLoadingMore;
  }, [chatsLoadingMore]);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  // The player's right-strip AI sidebar can hand a finished poster back to
  // the main Agent window. Whether this page was already mounted or is being
  // navigated to right now, open that exact poster once.
  useEffect(() => {
    const openPoster = (rawId: unknown) => {
      const id = String(rawId || '').trim();
      if (!id) return;
      setMode('lake');
      setPosterId(id);
      try {
        localStorage.setItem('biibiagent:agent-mode', 'lake');
        localStorage.removeItem('biibiagent:open-poster');
      } catch {
        /* mode still applies for this window */
      }
    };
    let pending = '';
    try {
      pending = localStorage.getItem('biibiagent:open-poster') || '';
      if (pending) localStorage.removeItem('biibiagent:open-poster');
    } catch {
      /* ignore storage errors */
    }
    if (pending) openPoster(pending);
    const off = window.biibiagent?.app?.onOpenPoster?.((payload: any) => openPoster(payload?.id));
    return () => {
      if (typeof off === 'function') off();
    };
  }, []);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      setState(await call<FishState>('fish.state'));
      setError('');
    } catch (reason: any) {
      if (!quiet) setError(reason?.message || String(reason));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const apply = (value: any) => {
      if (alive) setProviderStatus(value || null);
    };
    window.biibiagent.provider
      ?.summary?.()
      .then(apply)
      .catch(() => {});
    const off = window.biibiagent.provider?.onChanged?.(apply);
    return () => {
      alive = false;
      if (typeof off === 'function') off();
    };
  }, []);

  const loadInfo = useCallback(async () => {
    if (agentInfoCache) {
      setInfo(agentInfoCache);
      return;
    }
    try {
      const data = await call('fish.agent.info');
      agentInfoCache = data;
      setInfo(data);
    } catch {
      /* engine may still be booting; the next load retries */
    }
  }, []);

  const applyChatPage = useCallback(
    (data: FishChatList, append: boolean) => {
      const incoming = Array.isArray(data?.items) ? data.items : [];
      setChats((previous) => {
        const next = append
          ? (() => {
              const seen = new Set(previous.map((item) => item.id));
              return [...previous, ...incoming.filter((item) => !seen.has(item.id))];
            })()
          : incoming;
        chatsRef.current = next;
        return next;
      });
      const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : incoming.length;
      setChatsTotal(total);
      const hasMore = Boolean(data?.has_more);
      chatsHasMoreRef.current = hasMore;
      setChatsHasMore(hasMore);
      if (data?.totals) setChatsTotals(data.totals);
    },
    [],
  );

  const loadChats = useCallback(async () => {
    try {
      const loaded = chatsRef.current.length;
      const limit = Math.min(200, Math.max(HISTORY_PAGE_SIZE, loaded));
      const data = await call<FishChatList>('fish.agent.chats', { offset: 0, limit });
      const items = Array.isArray(data?.items) ? data.items : [];
      applyChatPage(data, false);
      const nextCurrent = String(data?.current || '');
      currentChatIdRef.current = nextCurrent;
      setCurrentChatId(nextCurrent);
      if (!data?.current && items.length > 0 && !autoSelected.current) {
        autoSelected.current = true;
        await call('fish.agent.chat.select', { id: items[0].id });
        currentChatIdRef.current = items[0].id;
        await load(true);
        setCurrentChatId(items[0].id);
      }
    } catch {
      /* engine may still be booting; the next load retries */
    }
  }, [applyChatPage, load]);

  const loadMoreChats = useCallback(async () => {
    if (chatsLoadingMoreRef.current || !chatsHasMoreRef.current) return;
    const loaded = chatsRef.current.length;
    if (loaded <= 0) return;
    chatsLoadingMoreRef.current = true;
    setChatsLoadingMore(true);
    try {
      const data = await call<FishChatList>('fish.agent.chats', {
        offset: loaded,
        limit: HISTORY_PAGE_SIZE,
      });
      applyChatPage(data, true);
    } catch {
      /* the next scroll or focus event retries */
    } finally {
      chatsLoadingMoreRef.current = false;
      setChatsLoadingMore(false);
    }
  }, [applyChatPage]);

  const refreshChats = useCallback(async () => {
    if (chatsRefreshing) return;
    setChatsRefreshing(true);
    try {
      await loadChats();
    } finally {
      setChatsRefreshing(false);
    }
  }, [chatsRefreshing, loadChats]);

  // The player's AI sidebar can add a conversation while this tab is already
  // open; poll gently and refresh on window focus / visibility so returning
  // from the player shows the newest entry without a restart.
  useEffect(() => {
    if (mode !== 'history') return;
    let alive = true;
    const refresh = () => {
      if (alive) void loadChats();
    };
    const timer = window.setInterval(refresh, 2500);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [mode, loadChats]);

  // If the first page does not fill the history viewport, pull the next page
  // immediately so lazy loading never shows an empty gap.
  useEffect(() => {
    if (mode !== 'history' || !chatsHasMore || chatsLoadingMore) return;
    const node = historyListRef.current;
    if (!node) return;
    if (node.scrollHeight <= node.clientHeight + 72) void loadMoreChats();
  }, [mode, chats.length, chatsHasMore, chatsLoadingMore, loadMoreChats]);

  // The engine pushes `fish:history` after every saved history change: the
  // quick draft, each Agent Loop thinking / tool row, and the final overview.
  // The history list and the live conversation update immediately without
  // clicking 刷新. While the conversation view is showing a generated history
  // entry, follow a newly generated sidebar entry and stream its additions.
  useEffect(() => {
    let disposed = false;
    let busy = false;
    let timer = 0;
    let pendingId = '';
    const schedule = () => {
      if (disposed) return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = 0;
        void flush();
      }, 180);
    };
    const flush = async () => {
      if (disposed || busy) return;
      busy = true;
      const targetId = pendingId;
      pendingId = '';
      try {
        await loadChats();
        if (disposed) return;
        const current = currentChatIdRef.current;
        if (targetId && targetId === current) {
          // The transcript is streamed from the SQLite backend by chat poll.
          return;
        }
        if (
          targetId.startsWith('sidebar-') &&
          modeRef.current === 'chat' &&
          (current ? current.startsWith('sidebar-') : !autoSelected.current)
        ) {
          const previous = current;
          currentChatIdRef.current = targetId;
          try {
            await call('fish.agent.chat.select', { id: targetId });
            if (disposed) return;
            setCurrentChatId(targetId);
            await load(true);
          } catch {
            if (!disposed) currentChatIdRef.current = previous;
          }
        }
      } catch {
        /* engine may be restarting; the next event / poll retries */
      } finally {
        busy = false;
        if (!disposed && pendingId) schedule();
      }
    };
    const off = window.biibiagent?.fish?.onHistory?.((payload: any) => {
      pendingId = String(payload?.id || '');
      schedule();
    });
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      if (typeof off === 'function') off();
    };
  }, [load, loadChats]);

  // The engine is spawned in parallel, so wait for its socket instead of
  // flashing the connection error for the first second.
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const boot = async () => {
      if (!alive) return;
      try {
        const status = await window.biibiagent?.engineStatus?.();
        if (!alive) return;
        if (status && !status.ready) {
          timer = window.setTimeout(boot, 400);
          return;
        }
      } catch {
        /* No preload bridge (plain browser preview); fall through to load. */
      }
      if (alive) {
        load();
        loadInfo();
        loadChats();
      }
    };
    boot();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [load, loadChats, loadInfo]);

  const chatStreamLive = Boolean(
    state?.snapshot?.chat_busy ||
      (state?.snapshot?.agent as FishAgent | null)?.state === 'running',
  );
  useEffect(() => {
    const activeJob = Boolean(state?.snapshot?.active_running);
    const posterJob = Boolean(state?.snapshot?.poster?.running);
    const running =
      state?.snapshot?.state === 'Running' ||
      state?.snapshot?.state === 'Waiting' ||
      activeJob ||
      posterJob;
    // The chat transcript streams from SQLite via chat.poll, so fish.state only
    // needs the slower control/inspector cadence.
    const delay = chatStreamLive ? 800 : running ? 1000 : 3000;
    let stopped = false;
    let timer = 0;
    const tick = async () => {
      if (stopped) return;
      await load(true);
      if (!stopped) timer = window.setTimeout(tick, delay);
    };
    timer = window.setTimeout(tick, delay);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [
    load,
    chatStreamLive,
    state?.snapshot?.state,
    state?.snapshot?.active_running,
    state?.snapshot?.poster?.running,
  ]);

  // No unconditional active.stop: the 主动 tab can now own a legitimate
  // ranking job. A stale patrol from an old build dies with its process.

  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.style.height = '0px';
    node.style.height = `${Math.min(node.scrollHeight, 148)}px`;
  }, [chatText]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menuOpen]);

  const snapshot = state?.snapshot;
  const dbAgent = dbView && dbView.id === currentChatId ? dbView.agent : null;
  const agent = (dbAgent || snapshot?.agent || null) as FishAgent | null;
  const posterJob = snapshot?.poster?.job || null;
  const posterJobId = String(posterJob?.id || '');
  const lastPosterNotice = useRef('');
  useEffect(() => {
    if (!posterJobId || posterJobId === lastPosterNotice.current) return;
    lastPosterNotice.current = posterJobId;
    const created = Number(posterJob?.created_at || 0);
    if (created && Date.now() / 1000 - created > 600) return;
    show(`画报已生成：${posterJob?.title || '赛博画报'}`);
  }, [posterJobId, posterJob?.title, posterJob?.created_at, show]);
  const tokensIn = Number(agent?.tokens_in || 0);
  const tokensOut = Number(agent?.tokens_out || 0);
  const tokensCached = Number(agent?.tokens_cached || 0);
  const tokensTotal = tokensIn + tokensOut;
  const costCny = Number(agent?.cost_cny || 0);
  const chatModelMs = Number(agent?.model_ms || 0);
  const chatTotals = chatsTotals
    ? {
        tokens: Number(chatsTotals.tokens_in || 0) + Number(chatsTotals.tokens_out || 0),
        cost: Number(chatsTotals.cost_cny || 0),
        elapsed: Number(chatsTotals.model_ms || 0),
      }
    : chats.reduce(
        (totals, chat) => ({
          tokens: totals.tokens + Number(chat.tokens_in || 0) + Number(chat.tokens_out || 0),
          cost: totals.cost + Number(chat.cost_cny || 0),
          elapsed: totals.elapsed + chatElapsed(chat),
        }),
        { tokens: 0, cost: 0, elapsed: 0 },
      );
  const usageTitle = tokensTotal > 0 || chatModelMs > 0
    ? `本对话累计：输入 ${tokensIn}（缓存命中 ${tokensCached} / 未命中 ${Math.max(0, tokensIn - tokensCached)}） · 输出 ${tokensOut} · 合计 ${tokensTotal} tokens\n用时 ${usageDuration(chatModelMs)}（模型调用累计）\n按 DeepSeek V4.1 Flash 官网价（峰/闲）估算，未扣法定节假日。`
    : '';
  const name = stateLabel(snapshot?.state);
  const workerAlive = Boolean(snapshot?.worker_alive);
  const isLive = workerAlive && (name === 'Running' || name === 'Waiting');
  const agentWaiting = Boolean(snapshot?.agent_waiting);
  const agentBusy = Boolean(snapshot?.chat_busy || agent?.state === 'running');
  const errorText = stateError(snapshot?.state) || (agent?.state === 'error' ? agent?.note || '' : '');
  const status = mode === 'active'
    ? 'live'
    : agentBusy ? 'running' : agentWaiting ? 'waiting' : isLive ? 'live' : 'idle';
  const sidebarChat = currentChatId.startsWith('sidebar-');
  const systemPrompt = sidebarChat ? '' : String(agent?.system_prompt || info?.system_prompt || '');
  const sidebarBvid = String(agent?.bvid || currentChatId.replace(/^sidebar-/, ''));
  // A sidebar conversation is generated in its own background loop (not the
  // ordinary chat slot), so the owner may keep browsing other chats while it
  // streams; only an ordinary chat turn locks navigation.
  const sidebarRunOnly = sidebarChat && agentBusy && !snapshot?.chat_busy;

  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !agentBusy) void loadChats();
    wasBusy.current = agentBusy;
  }, [agentBusy, loadChats]);

  const sendChat = async () => {
    const text = chatText.trim();
    if (!text || sending || (agentBusy && !sidebarChat)) return;
    setSending(true);
    try {
      if (sidebarChat) {
        if (!sidebarBvid) throw new Error('缺少视频信息');
        await call('ai.sidebar.say', { bvid: sidebarBvid, text });
        setChatText('');
        await load(true);
        await loadChats();
      } else {
        await call('fish.agent.chat', { text });
        setChatText('');
        await load(true);
        await loadChats();
      }
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    } finally {
      setSending(false);
    }
  };

  const switchMode = (next: AgentMode) => {
    if (next === 'lake') setPosterId('');
    setMode(next);
    setMenuOpen(false);
    try {
      localStorage.setItem('biibiagent:agent-mode', next);
    } catch {
      /* mode still applies for this window */
    }
    if (next === 'history') void loadChats();
  };

  const resetChat = async () => {
    if ((agentBusy && !sidebarRunOnly) || switchingChat) return;
    try {
      autoSelected.current = true;
      await call('fish.agent.chat.new');
      setChatText('');
      await load(true);
      await loadChats();
      switchMode('chat');
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    }
  };

  const selectChat = async (id: string) => {
    if (!id || (agentBusy && !sidebarRunOnly) || switchingChat) return;
    setDeleteConfirmId('');
    if (id === currentChatId) {
      switchMode('chat');
      void load(true);
      return;
    }
    setSwitchingChat(true);
    try {
      await call('fish.agent.chat.select', { id });
      setChatText('');
      await load(true);
      await loadChats();
      switchMode('chat');
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    } finally {
      setSwitchingChat(false);
    }
  };

  const deleteChat = async (id: string) => {
    if (!id || agentBusy || switchingChat) return;
    setSwitchingChat(true);
    try {
      await call('fish.agent.chat.delete', { id });
      setChatText('');
      setDeleteConfirmId('');
      await loadChats();
      await load(true);
      show('对话已删除');
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    } finally {
      setSwitchingChat(false);
    }
  };

  const clearChats = async () => {
    if (!chats.length || agentBusy || switchingChat) return;
    setSwitchingChat(true);
    try {
      autoSelected.current = true;
      await call('fish.agent.chat.clear');
      setChatText('');
      setDeleteConfirmId('');
      setClearConfirm(false);
      await loadChats();
      await load(true);
      show('对话记录已清空');
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    } finally {
      setSwitchingChat(false);
    }
  };

  const cancelChat = async () => {
    try {
      await call('fish.agent.cancel');
      await load(true);
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    }
  };

  return (
    <>
      <div className="agent-dev-app agent-dev-embedded">
        <div className="agent-dev-shell">
          <header className="agent-dev-titlebar">
            <span className={`agent-dev-dot ${status}`} aria-hidden="true" />
            <span className="agent-dev-brand">Agent</span>
            <div className="agent-dev-modes" role="tablist" aria-label="Agent 模式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'active'}
                className={mode === 'active' ? 'on' : ''}
                onClick={() => switchMode('active')}
              >
                主动
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'chat'}
                className={mode === 'chat' ? 'on' : ''}
                onClick={() => switchMode('chat')}
              >
                对话
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'rec'}
                className={mode === 'rec' ? 'on' : ''}
                onClick={() => switchMode('rec')}
              >
                统计
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'lake'}
                className={mode === 'lake' ? 'on' : ''}
                onClick={() => switchMode('lake')}
              >
                画报
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'knowledge'}
                className={mode === 'knowledge' ? 'on' : ''}
                onClick={() => switchMode('knowledge')}
              >
                知识库
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'history'}
                className={mode === 'history' ? 'on' : ''}
                onClick={() => switchMode('history')}
              >
                历史记录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'tools'}
                className={mode === 'tools' ? 'on' : ''}
                onClick={() => switchMode('tools')}
              >
                工具
              </button>
            </div>
            {mode === 'chat' && (tokensTotal > 0 || chatModelMs > 0) ? (
              <span className="agent-dev-usage" title={usageTitle}>
                {usageDuration(chatModelMs)} · {formatCount(tokensTotal)} tok · ¥
                {costCny.toFixed(4)}
              </span>
            ) : null}
            <div className="agent-dev-controls">
              {mode === 'active' ? (
                <>
                  <button
                    type="button"
                    className="agent-dev-icon"
                    title="本轮过程"
                    onClick={() => setPanel('trace')}
                  >
                    <TraceIcon />
                  </button>
                  <button
                    type="button"
                    className="agent-dev-icon"
                    title="发现收件箱"
                    onClick={() => setPanel('inbox')}
                  >
                    <HistoryIcon />
                  </button>
                  <button
                    type="button"
                    className="agent-dev-icon"
                    title="口味记忆"
                    onClick={() => setPanel('memory')}
                  >
                    <MemoryIcon />
                  </button>
                </>
              ) : mode === 'chat' ? (
                <button
                  type="button"
                  className="agent-dev-icon"
                  title="新对话"
                  onClick={resetChat}
                  disabled={(agentBusy && !sidebarRunOnly) || switchingChat}
                >
                  <PlusIcon />
                </button>
              ) : null}
            </div>
          </header>

          {mode === 'chat' ? (
            <>
          <main className="agent-dev-main">
            <div className="agent-dev-thread">
              {loading && !state ? (
                <div className="agent-dev-loading" role="status" aria-label="loading"><i /><i /><i /></div>
              ) : error ? (
                <div className="agent-dev-error">
                  <span>{error}</span>
                  <button type="button" className="agent-dev-icon" title="重试" onClick={() => load()}><PlusIcon /></button>
                </div>
              ) : state ? (
                <>
                  {providerStatus && providerStatus.configured === false ? (
                    <div className="agent-provider-empty" role="status">
                      <div>
                        <b>还没有配置模型服务</b>
                        <span>在 设置 → 模型接入 里添加并启用一个 Provider，Agent 对话和 AI 陪看才能开始工作。</span>
                      </div>
                      <button
                        type="button"
                        className="agent-dev-chats-new"
                        onClick={() => window.biibiagent.provider?.openSettings?.()}
                      >
                        配置模型服务
                      </button>
                    </div>
                  ) : null}
                  <AgentTrace key={`agent-${currentChatId || 'live'}`} agent={agent} full parked={agentWaiting} systemPrompt={systemPrompt} rawTools />
                  {errorText ? (
                    <div className="agent-dev-error">
                      <span>{errorText}</span>
                      <button type="button" className="agent-dev-icon" title="复制" onClick={() => navigator.clipboard.writeText(errorText).then(() => show('已复制')).catch(() => show('复制失败', true))}>⧉</button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </main>

          <footer className="agent-dev-composer">
            <button
              type="button"
              className="agent-dev-icon composer-plus"
              title="功能"
              aria-expanded={menuOpen}
              onClick={(event) => { event.stopPropagation(); setMenuOpen((open) => !open); }}
            >
              <PlusIcon />
            </button>
            {menuOpen ? (
              <div className="agent-dev-menu" role="menu" onPointerDown={(event) => event.stopPropagation()}>
                {[
                  ['今日推荐', '从首页推荐里挑 3 个值得看的视频，各给一句话理由。'],
                  ['全站排行', '看看全站排行榜，挑 3 个值得看的视频。'],
                  ['稍后再看', '看看我的稍后再看，按值得看的顺序排列。'],
                  ['我的动态', '看看我关注的人最近发了什么。'],
                  ['整理收藏夹', '帮我审计收藏夹：列出分类和数量，找出重复、失效和长期未分类的视频，先给我整理方案，不要执行。'],
                ].map(([label, prompt]) => (
                  <button
                    key={label}
                    type="button"
                    role="menuitem"
                    onClick={(event) => {
                      event.stopPropagation();
                      setMenuOpen(false);
                      if (agentBusy) return;
                      setChatText(prompt);
                      window.setTimeout(() => inputRef.current?.focus(), 0);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
            <textarea
              ref={inputRef}
              className="agent-dev-input"
              rows={1}
              value={chatText}
              placeholder={sidebarChat ? '随时插话：补充修改要求或提问，Agent 会继续回应并更新速览…' : ''}
              onChange={(event) => setChatText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey) return;
                if (event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (!agentBusy || sidebarChat) void sendChat();
              }}
              onPointerDown={(event) => event.stopPropagation()}
              spellCheck={false}
            />
            {agentBusy && !(sidebarChat && chatText.trim()) ? (
              <button type="button" className="agent-dev-send" title="停止" onClick={cancelChat}>
                <StopIcon />
              </button>
            ) : (
              <button type="button" className="agent-dev-send" title="发送" disabled={!chatText.trim() || sending} onClick={sendChat}>
                <SendIcon />
              </button>
            )}
          </footer>
            </>
          ) : mode === 'history' ? (
            <main
              className="agent-history-page"
              ref={historyListRef}
              onScroll={(event) => {
                const node = event.currentTarget;
                if (chatsLoadingMore || !chatsHasMore) return;
                const remainingRows = Math.ceil(
                  (node.scrollHeight - node.scrollTop - node.clientHeight) / 72,
                );
                if (remainingRows <= HISTORY_PREFETCH_ROWS) void loadMoreChats();
              }}
            >
              <section className="agent-lake-head">
                <div>
                  <h2>历史记录</h2>
                  <p>已保存的对话按更新时间排列，点开即可继续聊；也可以删除单个对话或清空全部记录。</p>
                </div>
                <div className="agent-history-actions">
                  <button
                    type="button"
                    className="agent-dev-chats-new"
                    title="重新读取已保存的对话"
                    onClick={() => void refreshChats()}
                    disabled={chatsRefreshing}
                  >
                    {chatsRefreshing ? '刷新中…' : '刷新'}
                  </button>
                  <button
                    type="button"
                    className="agent-dev-chats-new"
                    onClick={() => void resetChat()}
                    disabled={(agentBusy && !sidebarRunOnly) || switchingChat}
                  >
                    新对话
                  </button>
                  <button
                    type="button"
                    className={`agent-history-clear${clearConfirm ? ' confirm' : ''}`}
                    title={
                      clearConfirm
                        ? '再点一次清空全部对话记录（含工作目录）'
                        : '清空全部对话记录'
                    }
                    disabled={!chats.length || agentBusy || switchingChat}
                    onClick={() => {
                      if (clearConfirm) {
                        void clearChats();
                        return;
                      }
                      setClearConfirm(true);
                      window.setTimeout(() => setClearConfirm(false), 3000);
                    }}
                  >
                    {clearConfirm ? '确认清空' : '清空'}
                  </button>
                </div>
              </section>
              {chats.length ? (
                <div
                  className="agent-dev-chats-summary"
                  title="按每个对话累计的模型调用用时、token 和 DeepSeek 官网价估算"
                >
                  {chatsTotal || chats.length} 个对话 · 用时 {usageDuration(chatTotals.elapsed)} ·{' '}
                  {formatCount(chatTotals.tokens)} tok · ¥{chatTotals.cost.toFixed(4)}
                </div>
              ) : null}
              <div className="agent-history-list">
                {chats.length ? (
                  chats.map((chat) => (
                    <div className="agent-dev-chat-row" key={chat.id}>
                      <button
                        type="button"
                        className={`agent-dev-chat${chat.id === currentChatId ? ' active' : ''}`}
                        onClick={() => selectChat(chat.id)}
                        disabled={(agentBusy && !sidebarRunOnly) || switchingChat}
                      >
                        <span className="agent-dev-chat-title">{chat.title || '新对话'}</span>
                        <span className="agent-dev-chat-meta">
                          {chat.message_count} 条 · {chatTime(chat.updated_at)}
                        </span>
                        <span className="agent-dev-chat-usage" title={chatUsageTitle(chat)}>
                          {usageDuration(chatElapsed(chat))} ·{' '}
                          {formatCount(Number(chat.tokens_in || 0) + Number(chat.tokens_out || 0))}{' '}
                          tok · ¥{Number(chat.cost_cny || 0).toFixed(4)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`agent-dev-chat-delete${deleteConfirmId === chat.id ? ' confirm' : ''}`}
                        title={deleteConfirmId === chat.id ? '再点一次确认删除' : '删除对话'}
                        aria-label={deleteConfirmId === chat.id ? '确认删除对话' : '删除对话'}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (deleteConfirmId === chat.id) {
                            void deleteChat(chat.id);
                            return;
                          }
                          setDeleteConfirmId(chat.id);
                          window.setTimeout(() => {
                            setDeleteConfirmId((current) => (current === chat.id ? '' : current));
                          }, 3000);
                        }}
                        disabled={agentBusy || switchingChat}
                      >
                        {deleteConfirmId === chat.id ? '确认' : <TrashIcon />}
                      </button>
                    </div>
                  ))
                ) : (
                  <div className="agent-dev-chats-empty">还没有对话记录</div>
                )}
                {chats.length && chatsHasMore ? (
                  <button
                    type="button"
                    className="agent-history-more"
                    disabled={chatsLoadingMore}
                    onClick={() => void loadMoreChats()}
                  >
                    {chatsLoadingMore ? '正在加载更多…' : `加载更多（已显示 ${chats.length} / ${chatsTotal}）`}
                  </button>
                ) : null}
              </div>
            </main>
          ) : mode === 'tools' ? (
            <ToolsPane info={info} />
          ) : mode === 'rec' ? (
            <RecRecordsPane
              onAsk={(prompt) => {
                switchMode('chat');
                setChatText(prompt);
                window.setTimeout(() => inputRef.current?.focus(), 0);
              }}
            />
          ) : mode === 'lake' ? (
            posterId ? (
              <PosterPage id={posterId} onBack={() => setPosterId('')} />
            ) : (
              <LakePane onOpen={(id) => setPosterId(id)} status={snapshot?.poster} />
            )
          ) : mode === 'knowledge' ? (
            <KnowledgePane />
          ) : (
            <ActiveLoopPane
              snapshot={snapshot}
              onRefresh={() => void load(true)}
            />
          )}

        </div>

        {panel ? (
          <div
            className="agent-sheet-backdrop"
            onPointerDown={(event) => {
              if (event.target === event.currentTarget) setPanel(null);
            }}
          >
            {panel === 'inbox' ? (
              <InboxPanel
                onClose={() => setPanel(null)}
                onAsk={(prompt) => {
                  setPanel(null);
                  switchMode('chat');
                  setChatText(prompt);
                  window.setTimeout(() => inputRef.current?.focus(), 0);
                }}
              />
            ) : panel === 'memory' ? (
              <MemoryPanel onClose={() => setPanel(null)} />
            ) : (
              <TracePanel onClose={() => setPanel(null)} />
            )}
          </div>
        ) : null}

        {toast ? <div className={`toast ${toast.error ? 'toast-error' : ''}`}>{toast.text}</div> : null}
      </div>
    </>
  );
}

function posterClock(value: number): string {
  const total = Math.max(0, Math.round(Number(value) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function posterDate(value: number): string {
  const seconds = Number(value) || 0;
  if (!seconds) return '';
  return new Date(seconds * 1000).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function posterMediaUrl(path?: string): string {
  const text = String(path || '').trim();
  if (!text) return '';
  if (/^(?:https?|data|blob|biibiagent-media):/i.test(text)) return text;
  const parts = text.replace(/\\/g, '/').split('/');
  return `biibiagent-media://local/${parts
    .map((part, index) => (index === 0 ? part : encodeURIComponent(part)))
    .join('/')}`;
}

type PosterBlock = {
  type: 'text' | 'clip' | 'image';
  title?: string;
  text?: string;
  caption?: string;
  path?: string;
  thumb?: string;
  duration_s?: number;
};

type PosterAction = {
  title?: string;
  note?: string;
  items?: string[];
};

type PosterSummary = {
  id: string;
  bvid?: string;
  title?: string;
  author?: string;
  summary?: string;
  cover?: string;
  tags?: string[];
  content_type?: string;
  value_note?: string;
  take?: string;
  created_at?: number;
  block_count?: number;
  clip_count?: number;
  image_count?: number;
};

type PosterFeedback = {
  verdict?: string;
  rating?: number;
  likes?: string[];
  dislikes?: string[];
  comment?: string;
  created_at?: number;
  updated_at?: number;
};

type PosterProbe = {
  id?: string;
  question?: string;
  options?: string[];
};

type PosterProbeAnswer = {
  question_id?: string;
  question?: string;
  option?: string;
  answered_at?: number;
};

type PosterDetail = PosterSummary & {
  blocks?: PosterBlock[];
  takeaways?: string[];
  actionables?: PosterAction[];
  appreciation?: string;
  next_question?: string;
  next_options?: string[];
  next_choice?: string;
  next_choice_at?: number;
  probe_questions?: PosterProbe[];
  probe_answers?: PosterProbeAnswer[];
  source_url?: string;
  feedback?: PosterFeedback;
};

const CONTENT_TYPE_LABELS: Record<string, string> = {
  knowledge: '知识',
  recipe: '菜谱',
  game: '游戏',
  story: '故事',
  lifestyle: '生活',
  performance: '欣赏',
  news: '资讯',
  other: '画报',
};

function contentLabel(value?: string): string {
  return CONTENT_TYPE_LABELS[String(value || 'other')] || '画报';
}

const FEEDBACK_VERDICTS = [
  { value: 'like', label: '喜欢' },
  { value: 'neutral', label: '一般' },
  { value: 'dislike', label: '不喜欢' },
];

const FEEDBACK_LIKES = ['有信息量', '观点认同', '讲得清楚', '选题感兴趣'];
const FEEDBACK_DISLIKES = ['太啰嗦', '标题党', '观点不认同', '早就知道'];

function feedbackLabel(verdict?: string): string {
  return FEEDBACK_VERDICTS.find((item) => item.value === verdict)?.label || '未评价';
}

type PosterJobStatus = {
  running?: boolean;
  progress?: number;
  note?: string;
  error?: string;
  job?: PosterSummary | null;
};

function PosterText({ text }: { text?: string }) {
  const parts = String(text || '')
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  return (
    <>
      {parts.map((part, index) => (
        <p key={index}>{part}</p>
      ))}
    </>
  );
}

function PosterClip({ block }: { block: PosterBlock }) {
  const [playing, setPlaying] = useState(false);
  const media = posterMediaUrl(block.path);
  const thumb = posterMediaUrl(block.thumb);
  return (
    <figure className="agent-poster-clip">
      <div className="agent-poster-clip-frame">
        {playing && media ? (
          <video
            className="agent-poster-video"
            src={media}
            poster={thumb || undefined}
            controls
            autoPlay
            playsInline
          />
        ) : (
          <button
            type="button"
            className="agent-poster-clip-cover"
            onClick={() => media && setPlaying(true)}
            aria-label="播放关键片段"
          >
            {thumb ? (
              <img src={thumb} alt="" loading="lazy" />
            ) : (
              <span className="agent-poster-clip-blank" />
            )}
            <span className="agent-poster-play" aria-hidden="true">▶</span>
            {block.duration_s ? (
              <span className="agent-poster-duration">{posterClock(block.duration_s)}</span>
            ) : null}
          </button>
        )}
      </div>
      <figcaption>
        {block.title ? <h3>{block.title}</h3> : null}
        {block.text ? <PosterText text={block.text} /> : null}
      </figcaption>
    </figure>
  );
}

function PosterImage({ block }: { block: PosterBlock }) {
  const media = posterMediaUrl(block.path);
  if (!media) return null;
  return (
    <figure className="agent-poster-image">
      <img src={media} alt={block.caption || block.title || '关键画面'} loading="lazy" />
      {block.title || block.caption ? (
        <figcaption>
          {block.title ? <strong>{block.title}</strong> : null}
          {block.caption ? <span>{block.caption}</span> : null}
        </figcaption>
      ) : null}
    </figure>
  );
}

function PosterFeedbackCard({
  poster,
  onSaved,
}: {
  poster: PosterDetail;
  onSaved: (feedback: PosterFeedback) => void;
}) {
  const initial = poster.feedback || {};
  const [verdict, setVerdict] = useState(String(initial.verdict || ''));
  const [rating, setRating] = useState(Number(initial.rating || 0));
  const [likes, setLikes] = useState<string[]>(Array.isArray(initial.likes) ? initial.likes : []);
  const [dislikes, setDislikes] = useState<string[]>(
    Array.isArray(initial.dislikes) ? initial.dislikes : [],
  );
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(
    initial.verdict ? '已记录，可以继续修改。' : '',
  );
  const [error, setError] = useState('');

  const toggle = (setItems: React.Dispatch<React.SetStateAction<string[]>>, tag: string) => {
    setItems((items) =>
      items.includes(tag) ? items.filter((item) => item !== tag) : [...items, tag],
    );
  };

  const submit = async () => {
    if (!verdict || saving) return;
    setSaving(true);
    setError('');
    try {
      const data = await call<{
        feedback?: PosterFeedback;
        facts?: Array<{ title?: string; fact?: string; note?: string }>;
        profile_fact_count?: number;
        video_fact_count?: number;
        warnings?: string[];
      }>(
        'poster.feedback',
        {
          id: poster.id,
          verdict,
          rating,
          likes,
          dislikes,
          comment: '',
        },
      );
      const feedback = data?.feedback || {
        verdict,
        rating,
        likes,
        dislikes,
        comment: '',
        updated_at: Math.floor(Date.now() / 1000),
      };
      onSaved(feedback);
      const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
      const factCount = Array.isArray(data?.facts) ? data.facts.length : 0;
      const profileCount = Number(data?.profile_fact_count || 0);
      const videoCount = Number(data?.video_fact_count || 0);
      const extracted: string[] = [];
      if (profileCount > 0) extracted.push(`${profileCount} 条用户画像知识`);
      if (videoCount > 0) extracted.push(`${videoCount} 条视频知识`);
      if (!extracted.length && factCount > 0) extracted.push(`${factCount} 条事实知识`);
      setNotice(
        warnings.length
          ? `已保存；${warnings.join('；')}`
          : extracted.length
            ? `已记录，并提取了 ${extracted.join('、')}，会用于之后的推荐。`
            : '已记录，会用于之后的推荐。',
      );
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setSaving(false);
    }
  };

  const last = Number(initial.updated_at || 0);
  return (
    <section className="agent-poster-feedback">
      <span className="agent-poster-kicker">评价这份画报</span>
      <h2>这些信息你喜欢吗？</h2>
      <p>全部是选择题，不用打字。你的选择会写进口味记忆，用来调整之后的推荐。</p>
      {last > 0 ? (
        <p className="agent-poster-feedback-last">
          上次评价：{feedbackLabel(initial.verdict)}
          {Number(initial.rating || 0) > 0 ? ` · ${initial.rating} 星` : ''} ·{' '}
          {new Date(last * 1000).toLocaleString('zh-CN', { hour12: false })}
        </p>
      ) : null}

      <div className="agent-poster-feedback-verdicts">
        {FEEDBACK_VERDICTS.map((item) => (
          <button
            key={item.value}
            type="button"
            className={verdict === item.value ? 'on' : ''}
            onClick={() => setVerdict(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="agent-poster-feedback-stars">
        {[1, 2, 3, 4, 5].map((star) => (
          <button
            key={star}
            type="button"
            className={rating >= star ? 'on' : ''}
            aria-label={`${star} 星`}
            onClick={() => setRating(rating === star ? 0 : star)}
          >
            ★
          </button>
        ))}
        <span>{rating > 0 ? `${rating} 星` : '可选评分'}</span>
      </div>

      <div className="agent-poster-feedback-group">
        <span>好在哪里（可多选）</span>
        <div className="agent-poster-feedback-chips">
          {FEEDBACK_LIKES.map((tag) => (
            <button
              key={tag}
              type="button"
              className={likes.includes(tag) ? 'on' : ''}
              onClick={() => toggle(setLikes, tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      </div>

      <div className="agent-poster-feedback-group">
        <span>哪里不好（可多选）</span>
        <div className="agent-poster-feedback-chips">
          {FEEDBACK_DISLIKES.map((tag) => (
            <button
              key={tag}
              type="button"
              className={dislikes.includes(tag) ? 'on' : ''}
              onClick={() => toggle(setDislikes, tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      </div>

      {error ? <div className="agent-lake-error">{error}</div> : null}

      <div className="agent-poster-feedback-foot">
        <button
          type="button"
          className="agent-poster-feedback-submit"
          onClick={() => void submit()}
          disabled={!verdict || saving}
        >
          {saving ? '正在提取知识…' : initial.verdict ? '更新评价' : '保存评价'}
        </button>
        {notice ? <span className="agent-poster-feedback-note">{notice}</span> : null}
      </div>
    </section>
  );
}

function PosterNextQuestion({
  poster,
  onChosen,
}: {
  poster: PosterDetail;
  onChosen: (choice: string) => void;
}) {
  const options = Array.isArray(poster.next_options)
    ? poster.next_options.map((option) => String(option || '').trim()).filter(Boolean)
    : [];
  const [choice, setChoice] = useState(String(poster.next_choice || ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!poster.next_question || !options.length) return null;

  const choose = async (option: string) => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await call('poster.prefer', { id: poster.id, option });
      setChoice(option);
      onChosen(option);
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="agent-poster-next">
      <span className="agent-poster-kicker">下一条推荐</span>
      <h2>{poster.next_question}</h2>
      <div className="agent-poster-next-options">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            className={choice === option ? 'on' : ''}
            onClick={() => void choose(option)}
            disabled={saving}
          >
            {option}
          </button>
        ))}
      </div>
      {choice ? (
        <p className="agent-poster-next-note">已记录：{choice}。下一条会参考这个方向。</p>
      ) : null}
      {error ? <div className="agent-lake-error">{error}</div> : null}
    </section>
  );
}

function PosterProbeCard({
  poster,
  onAnswered,
}: {
  poster: PosterDetail;
  onAnswered: (answer: PosterProbeAnswer) => void;
}) {
  const questions = (Array.isArray(poster.probe_questions) ? poster.probe_questions : [])
    .map((question) => ({
      id: String(question.id || '').trim(),
      question: String(question.question || '').trim(),
      options: (Array.isArray(question.options) ? question.options : [])
        .map((option) => String(option || '').trim())
        .filter(Boolean),
    }))
    .filter((question) => question.id && question.question && question.options.length >= 2);
  const answers = new Map<string, string>(
    (Array.isArray(poster.probe_answers) ? poster.probe_answers : [])
      .map((answer): [string, string] => [
        String(answer.question_id || ''),
        String(answer.option || ''),
      ])
      .filter(([questionId, option]) => questionId && option),
  );
  const [savingId, setSavingId] = useState('');
  const [error, setError] = useState('');
  if (!questions.length) return null;

  const choose = async (questionId: string, option: string) => {
    if (savingId) return;
    setSavingId(questionId);
    setError('');
    try {
      const data = await call<{ answer?: PosterProbeAnswer; warnings?: string[] }>('poster.probe', {
        id: poster.id,
        question_id: questionId,
        option,
      });
      const question = questions.find((item) => item.id === questionId);
      onAnswered(
        data?.answer || {
          question_id: questionId,
          question: question?.question || '',
          option,
          answered_at: Math.floor(Date.now() / 1000),
        },
      );
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setSavingId('');
    }
  };

  return (
    <section className="agent-poster-probe">
      <span className="agent-poster-kicker">旁敲侧击</span>
      <h2>再帮我确认一下你的口味</h2>
      <p>只选，不用打字。选完会记进口味记忆，用来调整下一次推荐。</p>
      {questions.map((question) => {
        const selected = answers.get(question.id) || '';
        return (
          <div className="agent-poster-probe-q" key={question.id}>
            <h3>{question.question}</h3>
            <div className="agent-poster-probe-options">
              {question.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={selected === option ? 'on' : ''}
                  onClick={() => void choose(question.id, option)}
                  disabled={Boolean(savingId)}
                >
                  {option}
                </button>
              ))}
            </div>
            {selected ? <p className="agent-poster-probe-note">已记录：{selected}</p> : null}
          </div>
        );
      })}
      {error ? <div className="agent-lake-error">{error}</div> : null}
    </section>
  );
}

function PosterPage({ id, onBack }: { id: string; onBack: () => void }) {
  const [poster, setPoster] = useState<PosterDetail | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    call<PosterDetail>('poster.get', { id })
      .then((data) => {
        if (alive) setPoster(data);
      })
      .catch((reason: any) => {
        if (alive) setError(reason?.message || String(reason));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [id]);

  const blocks = Array.isArray(poster?.blocks) ? poster.blocks : [];
  const clips = blocks.filter((block) => block.type === 'clip').length;
  const images = blocks.filter((block) => block.type === 'image').length;
  const takeaways = Array.isArray(poster?.takeaways)
    ? poster.takeaways.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const actionables = Array.isArray(poster?.actionables)
    ? poster.actionables.filter((item) => item && (item.title || item.note || item.items?.length))
    : [];
  const appreciation = String(poster?.appreciation || '').trim();

  return (
    <main className="agent-poster">
      <div className="agent-poster-nav">
        <button type="button" className="agent-poster-back" onClick={onBack}>
          ← 返回画报
        </button>
        {poster?.source_url ? (
          <a className="agent-poster-source" href={poster.source_url} target="_blank" rel="noreferrer">
            原视频
          </a>
        ) : null}
      </div>

      {loading ? (
        <div className="agent-poster-loading">正在打开画报…</div>
      ) : error ? (
        <div className="agent-lake-error">{error}</div>
      ) : poster ? (
        <>
          <article className="agent-poster-sheet">
            {poster.cover ? (
              <img className="agent-poster-hero" src={posterMediaUrl(poster.cover)} alt="" />
            ) : (
              <div className="agent-poster-hero agent-poster-hero-empty" />
            )}
            <header className="agent-poster-head">
              <div className="agent-poster-type-row">
                <span className="agent-poster-kicker">赛博画报</span>
                <span className="agent-poster-type">{contentLabel(poster.content_type)}</span>
              </div>
              <h1>{poster.title || '未命名画报'}</h1>
              <p className="agent-poster-byline">
                {[
                  poster.author,
                  posterDate(Number(poster.created_at || 0)),
                  clips ? `${clips} 段视频` : '',
                  images ? `${images} 张图` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              {poster.value_note ? <p className="agent-poster-value-note">{poster.value_note}</p> : null}
              {poster.summary ? <p className="agent-poster-summary">{poster.summary}</p> : null}
              {poster.take ? <blockquote className="agent-poster-take">{poster.take}</blockquote> : null}
              {poster.tags?.length ? (
                <div className="agent-poster-tags">
                  {poster.tags.map((tag, index) => (
                    <span key={`${tag}-${index}`}>{tag}</span>
                  ))}
                </div>
              ) : null}
            </header>

            {takeaways.length ? (
              <section className="agent-poster-takeaways">
                <span className="agent-poster-kicker">关键收获</span>
                <ul>
                  {takeaways.map((item, index) => (
                    <li key={`takeaway-${index}`}>{item}</li>
                  ))}
                </ul>
              </section>
            ) : null}

            {actionables.length ? (
              <section className="agent-poster-actionables">
                <span className="agent-poster-kicker">直接可用</span>
                {actionables.map((action, index) => (
                  <div className="agent-poster-actionable" key={`actionable-${index}`}>
                    <h3>{action.title || '操作清单'}</h3>
                    {action.note ? <p>{action.note}</p> : null}
                    {action.items?.length ? (
                      <ol>
                        {action.items.map((item, itemIndex) => (
                          <li key={`actionable-${index}-${itemIndex}`}>{item}</li>
                        ))}
                      </ol>
                    ) : null}
                  </div>
                ))}
              </section>
            ) : null}

            {appreciation ? (
              <section className="agent-poster-appreciation">
                <span className="agent-poster-kicker">欣赏提示</span>
                <p>{appreciation}</p>
              </section>
            ) : null}

            <div className="agent-poster-body">
              {blocks.map((block, index) => {
                if (block.type === 'clip') {
                  return <PosterClip key={`block-${index}`} block={block} />;
                }
                if (block.type === 'image') {
                  return <PosterImage key={`block-${index}`} block={block} />;
                }
                return (
                  <section className="agent-poster-text" key={`block-${index}`}>
                    {block.title ? <h2>{block.title}</h2> : null}
                    <PosterText text={block.text} />
                  </section>
                );
              })}
            </div>
          </article>
          <div className="agent-poster-tail">
            <PosterFeedbackCard
              poster={poster}
              onSaved={(feedback) =>
                setPoster((current) => (current ? { ...current, feedback } : current))
              }
            />
            <PosterNextQuestion
              poster={poster}
              onChosen={(choice) =>
                setPoster((current) => (current ? { ...current, next_choice: choice } : current))
              }
            />
            <PosterProbeCard
              poster={poster}
              onAnswered={(answer) =>
                setPoster((current) =>
                  current
                    ? {
                        ...current,
                        probe_answers: [
                          ...(current.probe_answers || []).filter(
                            (item) => item.question_id !== answer.question_id,
                          ),
                          answer,
                        ],
                      }
                    : current,
                )
              }
            />
          </div>
        </>
      ) : null}
    </main>
  );
}

function LakePane({ onOpen, status }: { onOpen: (id: string) => void; status?: PosterJobStatus }) {
  const { show } = useToast();
  const [posters, setPosters] = useState<PosterSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [deleteId, setDeleteId] = useState('');
  const [liveJob, setLiveJob] = useState<PosterJobStatus>({});
  const job = liveJob.running
    ? liveJob
    : status?.running
      ? status
      : liveJob.error
        ? liveJob
        : status || liveJob;

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const data = await call<PosterSummary[]>('poster.list');
      setPosters(Array.isArray(data) ? data : []);
      setError('');
    } catch (reason: any) {
      if (!quiet) setError(reason?.message || String(reason));
    } finally {
      if (!quiet) setLoading(false);
    }
    try {
      const live = await call<PosterJobStatus>('poster.status');
      setLiveJob(live || {});
    } catch {
      /* the snapshot fallback can still show the banner */
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(true), 3000);
    return () => window.clearInterval(timer);
  }, [load]);

  const cancel = async () => {
    try {
      await call('poster.cancel');
      await load(true);
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    }
  };

  const remove = async (poster: PosterSummary) => {
    if (deleteId !== poster.id) {
      setDeleteId(poster.id);
      window.setTimeout(() => setDeleteId((current) => (current === poster.id ? '' : current)), 3000);
      return;
    }
    try {
      await call('poster.delete', { id: poster.id });
      setDeleteId('');
      await load(true);
    } catch (reason: any) {
      show(reason?.message || String(reason), true);
    }
  };

  return (
    <main className="agent-lake">
      <section className="agent-lake-head">
        <div>
          <h2>画报</h2>
          <p>Agent 把视频整理成画报收在这里。每份画报单独成页：文字总结里穿插可播放的关键片段和关键画面。</p>
        </div>
        <span className="agent-lake-count">{posters.length} 份</span>
      </section>

      {error ? <div className="agent-lake-error">{error}</div> : null}

      {job.running ? (
        <section className="agent-poster-job">
          <div className="agent-poster-job-head">
            <span>正在生成画报</span>
            <span>{Math.round(Number(job.progress || 0))}%</span>
          </div>
          <div className="agent-poster-job-bar">
            <i style={{ width: `${Math.max(2, Math.min(100, Number(job.progress || 0)))}%` }} />
          </div>
          <div className="agent-poster-job-foot">
            <span>{job.note || '准备素材…'}</span>
            <button type="button" onClick={() => void cancel()}>取消</button>
          </div>
        </section>
      ) : job.error ? (
        <div className="agent-lake-error">{job.error}</div>
      ) : null}

      <section className="agent-lake-list">
        <div className="agent-lake-section-head">
          <span>画报</span>
          <span>{loading ? '读取中…' : `${posters.length} 份`}</span>
        </div>
        {posters.length ? (
          <div className="agent-poster-cards">
            {posters.map((poster) => (
              <article className="agent-poster-card" key={poster.id}>
                <button type="button" className="agent-poster-card-main" onClick={() => onOpen(poster.id)}>
                  <span className="agent-poster-card-cover">
                    {poster.cover ? <img src={posterMediaUrl(poster.cover)} alt="" loading="lazy" /> : null}
                  </span>
                  <span className="agent-poster-card-copy">
                    <span className="agent-poster-card-kicker">
                      {contentLabel(poster.content_type)}
                      {poster.clip_count ? ` · ${poster.clip_count} 段视频` : ''}
                      {poster.image_count ? ` · ${poster.image_count} 张图` : ''}
                    </span>
                    <strong>{poster.title || '未命名画报'}</strong>
                    {poster.value_note || poster.summary ? (
                      <span className="agent-poster-card-summary">
                        {poster.value_note || poster.summary}
                      </span>
                    ) : null}
                    <span className="agent-poster-card-meta">
                      {[poster.author, posterDate(Number(poster.created_at || 0))].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`agent-poster-delete${deleteId === poster.id ? ' confirm' : ''}`}
                  title={deleteId === poster.id ? '确认删除' : '删除画报'}
                  onClick={() => void remove(poster)}
                >
                  {deleteId === poster.id ? '确认' : <TrashIcon />}
                </button>
              </article>
            ))}
          </div>
        ) : (
          <div className="agent-lake-empty">
            <p>还没有画报。</p>
            <p>在对话里让 Agent 把这个视频做成画报，文字总结和关键片段会自动收进来。</p>
          </div>
        )}
      </section>
    </main>
  );
}

function knowledgeValue(value: any): any {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (
    (text.startsWith('{') && text.endsWith('}')) ||
    (text.startsWith('[') && text.endsWith(']'))
  ) {
    try {
      return JSON.parse(text);
    } catch {
      return value;
    }
  }
  return value;
}

function KnowledgeValueView({ value, depth = 0 }: { value: any; depth?: number }) {
  if (depth > 6) return <span className="agent-knowledge-scalar">…</span>;
  if (value === null || value === undefined) {
    return <span className="agent-knowledge-scalar">空</span>;
  }
  if (typeof value === 'string') {
    return <div className="agent-knowledge-text">{value}</div>;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return <span className="agent-knowledge-scalar">{String(value)}</span>;
  }
  if (Array.isArray(value)) {
    return (
      <ul className="agent-knowledge-array">
        {value.map((item, index) => (
          <li key={index}>
            <KnowledgeValueView value={item} depth={depth + 1} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="agent-knowledge-object">
      {Object.entries(value).map(([key, item]) => (
        <div className="agent-knowledge-row" key={key}>
          <span className="agent-knowledge-field">{key}</span>
          <div className="agent-knowledge-value">
            <KnowledgeValueView value={item} depth={depth + 1} />
          </div>
        </div>
      ))}
    </div>
  );
}

type KnowledgeFactView = {
  title: string;
  fact: string;
  note: string;
  posterTitle: string;
};

/// Poster feedback is stored as extracted facts (`type: "fact"`). Render those
/// as title + fact + note cards; older entries still use the generic JSON view.
function knowledgeFact(value: any): KnowledgeFactView | null {
  if (!value || typeof value !== 'object' || value.type !== 'fact') return null;
  const title = String(value.title || '').trim();
  const fact = String(value.fact || '').trim();
  if (!title && !fact) return null;
  return {
    title,
    fact,
    note: String(value.note || '').trim(),
    posterTitle: String(value.poster_title || '').trim(),
  };
}

type KnowledgeScopeKey = 'profile' | 'video';

const KNOWLEDGE_SCOPES: Array<{
  id: KnowledgeScopeKey;
  label: string;
  kicker: string;
  description: string;
  empty: string;
  emptyHint: string;
}> = [
  {
    id: 'profile',
    label: '用户 Profile 知识库',
    kicker: '用户 Profile',
    description:
      '只放用户本人的长期偏好、口味、喜欢 / 不喜欢和推荐注意事项，由 profile_knowledge_* 工具维护。',
    empty: '用户 Profile 知识库还是空的。',
    emptyHint: '在对话里评价画报，或让 Agent 用 profile_knowledge_add 写入用户偏好。',
  },
  {
    id: 'video',
    label: '视频知识库',
    kicker: '视频知识',
    description:
      '只放从视频内容里提炼的可复用事实、步骤和结论，由 video_knowledge_* 工具维护。',
    empty: '视频知识库还是空的。',
    emptyHint: '让 Agent 用 video_knowledge_add 保存从视频里学到的事实、步骤或结论。',
  },
];

/// 养鱼 › 知识库: a read-only, parsed view of the two JSON knowledge files
/// (user Profile and video knowledge). The Agent owns add/update/delete via
/// separate tools; this page never exposes raw JSON.
function KnowledgePane() {
  const [scope, setScope] = useState<KnowledgeScopeKey>('profile');
  const [items, setItems] = useState<Record<KnowledgeScopeKey, any[]>>({
    profile: [],
    video: [],
  });
  const [errors, setErrors] = useState<Record<KnowledgeScopeKey, string>>({
    profile: '',
    video: '',
  });
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    const results = await Promise.allSettled([
      call<any[]>('knowledge.list', { scope: 'profile' }),
      call<any[]>('knowledge.list', { scope: 'video' }),
    ]);
    setItems((current) => ({
      profile:
        results[0].status === 'fulfilled' && Array.isArray(results[0].value)
          ? results[0].value
          : current.profile,
      video:
        results[1].status === 'fulfilled' && Array.isArray(results[1].value)
          ? results[1].value
          : current.video,
    }));
    setErrors({
      profile:
        results[0].status === 'rejected'
          ? results[0].reason?.message || String(results[0].reason)
          : '',
      video:
        results[1].status === 'rejected'
          ? results[1].reason?.message || String(results[1].reason)
          : '',
    });
    if (!quiet) setLoading(false);
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(true), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const activeMeta = KNOWLEDGE_SCOPES.find((entry) => entry.id === scope) || KNOWLEDGE_SCOPES[0];
  const activeItems = items[scope];
  const activeError = errors[scope];
  const totalCount = items.profile.length + items.video.length;
  const term = filter.trim().toLowerCase();
  const visible = term
    ? activeItems.filter((item) => {
        if (String(item.key || '').toLowerCase().includes(term)) return true;
        try {
          return JSON.stringify(item.value || '').toLowerCase().includes(term);
        } catch {
          return false;
        }
      })
    : activeItems;

  return (
    <main className="agent-knowledge">
      <section className="agent-lake-head">
        <div>
          <h2>知识库</h2>
          <p>{activeMeta.description}</p>
        </div>
        <span className="agent-lake-count">{totalCount} 条</span>
      </section>

      <div className="agent-knowledge-scopes" role="tablist" aria-label="知识库分类">
        {KNOWLEDGE_SCOPES.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={scope === entry.id}
            className={scope === entry.id ? 'on' : ''}
            onClick={() => {
              setScope(entry.id);
              setFilter('');
            }}
          >
            <span>{entry.label}</span>
            <em>{items[entry.id].length}</em>
          </button>
        ))}
      </div>

      <section className="agent-knowledge-toolbar">
        <input
          className="input"
          value={filter}
          placeholder="按标题、事实或内容筛选…"
          onChange={(event) => setFilter(event.target.value)}
        />
        <button type="button" onClick={() => void load()}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </section>

      {activeError ? <div className="agent-lake-error">{activeError}</div> : null}

      <section className="agent-knowledge-list">
        {loading && !totalCount && !activeError ? (
          <div className="agent-lake-empty">
            <p>正在读取知识库…</p>
          </div>
        ) : visible.length ? (
          visible.map((item) => {
            const fact = knowledgeFact(item.value);
            const updated = item.updated_at
              ? new Date(Number(item.updated_at) * 1000).toLocaleString('zh-CN', {
                  hour12: false,
                })
              : '';
            if (fact) {
              return (
                <article className="agent-knowledge-card agent-knowledge-fact" key={item.key}>
                  <header>
                    <span className="agent-knowledge-fact-kicker">{activeMeta.kicker}</span>
                    <span>{updated}</span>
                  </header>
                  <h3>{fact.title || fact.fact}</h3>
                  {fact.title && fact.fact ? <p>{fact.fact}</p> : null}
                  {fact.note ? <div className="agent-knowledge-fact-note">{fact.note}</div> : null}
                  {fact.posterTitle ? (
                    <span className="agent-knowledge-fact-source">来源：{fact.posterTitle}</span>
                  ) : null}
                </article>
              );
            }
            return (
              <article className="agent-knowledge-card" key={item.key}>
                <header>
                  <code>{item.key}</code>
                  <span>{updated}</span>
                </header>
                <div className="agent-knowledge-body">
                  <KnowledgeValueView value={knowledgeValue(item.value)} />
                </div>
              </article>
            );
          })
        ) : (
          <div className="agent-lake-empty">
            <p>{term ? '没有匹配的知识。' : activeMeta.empty}</p>
            <p>{term ? '换个关键词试试。' : activeMeta.emptyHint}</p>
          </div>
        )}
      </section>
    </main>
  );
}

/// 养鱼 › 统计: just the four numbers of the home-stream statistics. The
/// detailed watch records and taste analysis are chat tools, reachable from
/// the two buttons below the values.
function RecRecordsPane({ onAsk }: { onAsk: (prompt: string) => void }) {
  const [data, setData] = useState<{ summary: RecSummary } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const result = await call<{ summary: RecSummary }>('fish.rec.stats');
      setData(result);
      setError('');
    } catch (reason: any) {
      if (!quiet) setError(reason?.message || String(reason));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 5000);
    const focus = () => void load(true);
    window.addEventListener('focus', focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [load]);

  const summary = data?.summary;
  const pending = loading && !data;
  const total = Number(summary?.items || 0);
  const opened = Number(summary?.opened || 0);
  const rate = total > 0 ? Math.round((opened / total) * 100) : 0;

  return (
    <main className="rec-page rec-page-stats">
      <section className="agent-lake-head">
        <div>
          <h2>首页视频流统计</h2>
          <p>首页每次加载一块视频就记录一批，点击首页卡片记一次「已点开」；数据库只保留最近 50 批。</p>
        </div>
        <span className="agent-lake-count">最近 50 批</span>
      </section>

      {error ? <div className="agent-lake-error">{error}</div> : null}

      <div className="rec-summary rec-summary-four">
        <div className="rec-stat">
          <span>加载批次</span>
          <b>{pending ? '—' : summary?.groups ?? 0}</b>
          <em>每次加载一块记一组</em>
        </div>
        <div className="rec-stat">
          <span>加载视频</span>
          <b>{pending ? '—' : total}</b>
          <em>所有批次累计</em>
        </div>
        <div className="rec-stat">
          <span>已点开</span>
          <b>{pending ? '—' : opened}</b>
          <em>点开过的首页卡片</em>
        </div>
        <div className="rec-stat">
          <span>点开率</span>
          <b>{pending ? '—' : `${rate}%`}</b>
          <em>已点开 / 加载视频</em>
        </div>
      </div>

      <div className="rec-entry-actions">
        <button
          type="button"
          className="rec-entry"
          onClick={() =>
            onAsk('调用 analyze_taste 工具：输入最近所有批次的首页视频流视频信息，并标记、汇总所有已打开观看的视频，先说明样本够不够，再给我可以测试的偏好方向。')
          }
        >
          <span>在对话里分析偏好</span>
          <em>调用 analyze_taste · 查看 AI 输入与回答</em>
        </button>
        <button
          type="button"
          className="rec-entry"
          onClick={() =>
            onAsk('看看我最近在首页视频流里点开了哪些视频、各看了多久。')
          }
        >
          <span>在对话里看观看统计</span>
          <em>调用 watch_stats · 点开视频的观看时长与进度</em>
        </button>
      </div>
    </main>
  );
}

/// 工具 tab: only the tool catalogue, no page header or settings block. The
/// parent Agent page preloads `fish.agent.info` (also warmed at boot), so
/// opening this tab paints the complete list immediately with no loading state.
function ToolsPane({ info }: { info: any }) {
  const tools: any[] = Array.isArray(info?.tools) ? info.tools : [];
  const schema: any[] = Array.isArray(info?.schema) ? info.schema : [];
  const schemaFor = (name: string) => schema.find((item) => item?.function?.name === name)?.function;

  return (
    <main className="agent-tools-page">
      <div className="agent-dev-tool-list agent-tools-list">
        {tools.map((tool) => {
          const functionSchema = schemaFor(tool.name);
          return (
            <div className="agent-tool-row" key={tool.name}>
              <details className="agent-dev-tool">
                <summary>
                  <span className="agent-dev-tool-label">{tool.label || tool.name}</span>
                  <code>{tool.name}</code>
                </summary>
                <p>{tool.description}</p>
                {functionSchema ? (
                  <pre>{JSON.stringify(functionSchema.parameters || {}, null, 2)}</pre>
                ) : null}
              </details>
            </div>
          );
        })}
      </div>
    </main>
  );
}
