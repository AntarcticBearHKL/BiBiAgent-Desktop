import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { call, formatCount } from '../api';
import type { FishAgent, FishAgentImage, FishAgentStep, RecGroup } from '../types';
import { RecGroupCard } from './RecGroupCard';

/// Load one contact sheet only when its row is on screen. The snapshot carries
/// a key, not megabytes of base64, so a one-second poll stays small.
function AgentShot({ image }: { image: FishAgentImage }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    setFailed(false);
    setSrc('');
    setOpen(false);
    call<{ data_url: string }>('fish.agent.image', { key: image.key })
      .then((result) => {
        if (alive) setSrc(result?.data_url || '');
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => { alive = false; };
  }, [image.key]);

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open]);

  return (
    <>
      <figure className="agent-shot">
        {src ? (
          <button
            type="button"
            className="agent-shot-open"
            title="点开看大图"
            onClick={() => setOpen(true)}
          >
            <img src={src} alt={image.label} loading="lazy" />
          </button>
        ) : (
          <div className="agent-shot-placeholder">
            {failed ? '画面已过期' : '正在读取拼接画面…'}
          </div>
        )}
        <figcaption>{image.label}</figcaption>
      </figure>
      {open && src
        ? createPortal(
            <div
              className="agent-shot-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label={image.label}
              onClick={() => setOpen(false)}
            >
              <button
                type="button"
                className="agent-shot-lightbox-close"
                title="关闭"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(false);
                }}
              >
                ×
              </button>
              <img src={src} alt={image.label} onClick={(event) => event.stopPropagation()} />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function parseJson(text?: string): any {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function listOf(value: any): any[] {
  return Array.isArray(value) ? value : [];
}

function textOf(value: any, max = 260): string {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatValue(value: any): string {
  if (value == null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) {
    if (!value.length) return '—';
    if (value.every((item) => item == null || typeof item !== 'object')) {
      return value.map((item) => String(item)).join('、');
    }
    return `${value.length} 项`;
  }
  if (typeof value === 'object') return `${Object.keys(value).length} 项`;
  return textOf(value, 140);
}

const ARG_LABELS: Record<string, string> = {
  bvid: '视频',
  limit: '数量',
  start_s: '开始',
  end_s: '结束',
  interval_s: '间隔',
  focus: '关注',
  source: '来源',
  score: '评分',
  verdict: '结论',
  one_line: '一句话',
  reasons: '理由',
  tags: '标签',
  quote: '原话',
  note: '说明',
};

/// Inline Markdown for model prose: **bold**, *italic*, ~~strike~~, `code` and
/// http(s) links. Everything is a text node, so a model reply can never inject
/// markup.
function inlineText(text: string): React.ReactNode[] {
  const token = /(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`|~~[^~\n]+~~|\*[^*\s\n](?:[^*\n]*[^*\s\n])?\*)/g;
  return text.split(token).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('~~') && part.endsWith('~~') && part.length > 4) {
      return <s key={index}>{part.slice(2, -2)}</s>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    const link = part.match(/^\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) {
      return <a key={index} href={link[2]} target="_blank" rel="noreferrer noopener">{link[1]}</a>;
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return <em key={index}>{part.slice(1, -1)}</em>;
    }
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

function tableCells(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = tableCells(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, '')));
}

/// A small Markdown renderer for model reasoning and replies: paragraphs,
/// headings, bullet/numbered lists, quotes, GFM tables, fenced code, links and
/// inline emphasis. It deliberately renders text nodes instead of HTML.
function RichText({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let code: string[] | null = null;
  let key = 0;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push(<p key={`p-${key++}`}>{inlineText(paragraph.join('\n'))}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((item, index) => <li key={`li-${index}`}>{inlineText(item)}</li>);
    blocks.push(list.ordered
      ? <ol key={`ol-${key++}`}>{items}</ol>
      : <ul key={`ul-${key++}`}>{items}</ul>);
    list = null;
  };
  const flushCode = () => {
    if (!code) return;
    blocks.push(
      <pre className="agent-rich-code" key={`code-${key++}`}>
        <code>{code.join('\n')}</code>
      </pre>,
    );
    code = null;
  };
  const flush = () => { flushParagraph(); flushList(); };

  let index = 0;
  while (index < lines.length) {
    const raw = lines[index];
    if (raw.trim().startsWith('```')) {
      if (code) flushCode();
      else { flush(); code = []; }
      index += 1;
      continue;
    }
    if (code) { code.push(raw); index += 1; continue; }
    const line = raw.trimEnd();
    if (!line.trim()) { flush(); index += 1; continue; }
    if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      const header = tableCells(line);
      const rows: string[][] = [];
      let next = index + 2;
      while (next < lines.length) {
        const rowLine = lines[next];
        if (!rowLine.trim() || !rowLine.includes('|')) break;
        if (isTableSeparator(rowLine)) { next += 1; continue; }
        rows.push(tableCells(rowLine));
        next += 1;
      }
      if (rows.length) {
        flush();
        blocks.push(
          <div className="agent-rich-table-wrap" key={`table-${key++}`}>
            <table>
              <thead>
                <tr>{header.map((cell, cellIndex) => <th key={cellIndex}>{inlineText(cell)}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {header.map((_, cellIndex) => <td key={cellIndex}>{inlineText(row[cellIndex] || '')}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        index = next;
        continue;
      }
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push(<hr key={`hr-${key++}`} />);
      index += 1;
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      flush();
      blocks.push(<h4 key={`h-${key++}`}>{inlineText(heading[1])}</h4>);
      index += 1;
      continue;
    }
    const bullet = line.match(/^\s*[-*•]\s+(.+)$/);
    if (bullet) {
      flushParagraph();
      if (list && list.ordered) flushList();
      if (!list) list = { ordered: false, items: [] };
      list.items.push(bullet[1]);
      index += 1;
      continue;
    }
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ordered) {
      flushParagraph();
      if (list && !list.ordered) flushList();
      if (!list) list = { ordered: true, items: [] };
      list.items.push(ordered[1]);
      index += 1;
      continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flush();
      blocks.push(<blockquote key={`q-${key++}`}>{inlineText(quote[1])}</blockquote>);
      index += 1;
      continue;
    }
    flushList();
    paragraph.push(line);
    index += 1;
  }
  flushCode();
  flush();
  if (!blocks.length) return null;
  return <div className={`agent-rich${streaming ? ' streaming' : ''}`}>{blocks}</div>;
}

function FactList({ data }: { data: any }) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return <div className="agent-tool-empty">{textOf(data, 600)}</div>;
  }
  const entries = Object.entries(data).filter(([, value]) => value != null && value !== '');
  if (!entries.length) return null;
  return (
    <div className="agent-facts">
      {entries.map(([key, value]) => (
        <div className="agent-fact" key={key}>
          <span>{ARG_LABELS[key] || key}</span>
          <b>{formatValue(value)}</b>
        </div>
      ))}
    </div>
  );
}

/// One menu row inside the Agent transcript. Every evidence block, prompt and
/// tool detail uses this same chevron/header so the page reads as a stack of
/// foldable sections instead of one long wall of text.
function AgentFold({
  title,
  meta,
  defaultOpen = false,
  className = '',
  children,
}: {
  title: React.ReactNode;
  meta?: React.ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={`agent-fold ${open ? 'open' : ''}${className ? ` ${className}` : ''}`}>
      <button
        className="agent-fold-head"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="agent-fold-dot" />
        <span className="agent-fold-title">{title}</span>
        {meta ? <span className="agent-fold-meta">{meta}</span> : null}
        <Chevron open={open} />
      </button>
      {open ? <div className="agent-fold-body">{children}</div> : null}
    </section>
  );
}

/// A parsed answer to rate_video. The arguments carry the model's written
/// judgement (score, verdict, reasons, tags and quote); the result only says it
/// was accepted, so read both and paint the model's side.
function RatePreview({ step }: { step: FishAgentStep }) {
  const args = parseJson(step.arguments) || {};
  const data = parseJson(step.output) || {};
  const score = Number(args.score ?? data.score);
  const verdict = String(args.verdict ?? data.verdict ?? '也许');
  const oneLine = String(args.one_line ?? data.one_line ?? '').trim();
  const reasons = listOf(args.reasons).map((reason) => String(reason)).filter(Boolean);
  const tags = listOf(args.tags).map((tag) => String(tag)).filter(Boolean);
  const quote = String(args.quote ?? '').trim();
  const tone = verdict === '看' ? 'ok' : verdict === '不看' ? 'no' : 'maybe';
  return (
    <div className="agent-tool-preview">
      <div className={`agent-rate ${tone}`}>
        <span className="agent-rate-score">{Number.isFinite(score) ? Math.round(score) : '—'}</span>
        <div className="agent-rate-copy">
          <div className="agent-rate-verdict">
            {verdict}
            <span> / 10</span>
          </div>
          {oneLine ? <div className="agent-rate-line">{oneLine}</div> : null}
        </div>
      </div>
      {reasons.length ? (
        <ul className="agent-rate-reasons">
          {reasons.map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}
        </ul>
      ) : null}
      {quote ? <div className="agent-rate-quote">“{quote}”</div> : null}
      {tags.length ? (
        <div className="agent-rate-tags">
          {tags.map((tag) => <span className="agent-chip" key={tag}>{tag}</span>)}
        </div>
      ) : null}
    </div>
  );
}

/// What a tool actually saw, painted inline instead of hiding it behind a JSON
/// blob. This is the part the owner reads to audit the agent.
/// The raw tool response, pretty-printed just enough to scan. No cards, no
/// per-tool layout: the exact JSON the model received.
function RawToolResult({ step }: { step: FishAgentStep }) {
  const text = String(step.output || '').trim();
  let raw = text;
  if (text) {
    try {
      raw = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* keep the original text */
    }
  }
  return (
    <div className="agent-tool-preview">
      {raw ? (
        <pre className="agent-raw-output">{raw}</pre>
      ) : step.state === 'running' ? (
        <div className="agent-tool-empty">等待工具返回…</div>
      ) : (
        <div className="agent-tool-empty">{step.detail || '工具没有返回内容'}</div>
      )}
      {step.images?.length ? (
        <div className="agent-raw-images">
          {step.images.map((image) => (
            <AgentShot image={image} key={image.key} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/// Arguments of one tool call, shown inside its own 工具调用 block.
function ToolCallBody({ step, raw = false }: { step: FishAgentStep; raw?: boolean }) {
  const text = String(step.arguments || '').trim();
  if (!text) {
    return (
      <div className="agent-tool-preview">
        <div className="agent-tool-empty">没有调用参数</div>
      </div>
    );
  }
  let parsed: any = null;
  let pretty = text;
  try {
    parsed = JSON.parse(text);
    pretty = JSON.stringify(parsed, null, 2);
  } catch {
    /* keep the raw arguments */
  }
  const simple =
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every(
      (value) =>
        value == null || ['string', 'number', 'boolean'].includes(typeof value),
    );
  if (raw || !simple) {
    return (
      <div className="agent-tool-preview">
        <pre className="agent-raw-output">{pretty}</pre>
      </div>
    );
  }
  return (
    <div className="agent-tool-preview">
      <FactList data={parsed} />
    </div>
  );
}

function ToolPreview({ step, expanded, raw = false }: { step: FishAgentStep; expanded: boolean; raw?: boolean }) {
  if (raw) return <RawToolResult step={step} />;
  const data = parseJson(step.output);

  if (!data) {
    if (step.state === 'running') {
      return <div className="agent-tool-preview"><div className="agent-tool-empty">等待工具返回…</div></div>;
    }
    return step.detail
      ? <div className="agent-tool-preview"><div className="agent-tool-empty">{step.detail}</div></div>
      : null;
  }

  if (data.error) {
    return (
      <div className="agent-tool-preview">
        <div className="agent-tool-error">{textOf(data.error, 600)}</div>
      </div>
    );
  }

  if (step.tool === 'list_videos') {
    const all = listOf(data.videos);
    const videos = all.slice(0, 30);
    if (!videos.length) {
      return <div className="agent-tool-preview"><div className="agent-tool-empty">{textOf(data.note || '候选列表为空')}</div></div>;
    }
    return (
      <div className="agent-tool-preview">
        <AgentFold
          title={`候选 · ${data.label || data.source || '视频列表'}`}
          meta={`${data.count ?? all.length} 条`}
          className="agent-evidence-fold"
        >
          <div className="agent-candidates">
            {videos.map((video: any, index: number) => (
              <div className="agent-candidate" key={video.bvid || index}>
                <span className="agent-candidate-index">{index + 1}</span>
                <div className="agent-candidate-copy">
                  <div className="agent-candidate-title">{video.title}</div>
                  <div className="agent-candidate-meta">
                    {[video.up_name, video.duration, video.view ? `${formatCount(video.view)} 播放` : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </AgentFold>
      </div>
    );
  }

  if (step.tool === 'open_video') {
    const allComments = listOf(data.comments);
    const comments = allComments.slice(0, expanded ? 60 : 3);
    return (
      <div className="agent-tool-preview">
        <AgentFold title="视频信息" meta={step.detail || undefined} className="agent-evidence-fold">
          <div className="agent-video-facts">
            <div className="agent-video-fact-main">
              <span className="agent-video-fact-title">{data.title || step.detail}</span>
              <span className="agent-video-fact-sub">
                {[
                  data.up_name,
                  data.duration,
                  data.view ? `${formatCount(data.view)} 播放` : '',
                  data.tname,
                ].filter(Boolean).join(' · ')}
              </span>
            </div>
            <span className="agent-chip">
              评论 {data.comments_total ?? allComments.length} 条
            </span>
            <span className="agent-chip">
              字幕 {data.subtitle_cues ?? 0} 句
            </span>
          </div>
          {data.desc ? <div className="agent-desc">{textOf(data.desc, 1600)}</div> : null}
        </AgentFold>
        {comments.length ? (
          <AgentFold
            title="评论 · 按点赞"
            meta={`${data.comments_total ?? allComments.length} 条`}
            className="agent-evidence-fold"
          >
            <div className="agent-comments">
              {comments.map((comment: any, index: number) => (
                <div className="agent-comment" key={`${comment.user}-${index}`}>
                  <span className="agent-comment-like">{formatCount(comment.like || 0)}</span>
                  <div className="agent-comment-copy">
                    <div className="agent-comment-user">{comment.user || '匿名'}</div>
                    <div className="agent-comment-text">{textOf(comment.text, 500)}</div>
                  </div>
                </div>
              ))}
            </div>
          </AgentFold>
        ) : null}
      </div>
    );
  }

  if (step.tool === 'watch_clip') {
    const subtitles = listOf(data.subtitles);
    const danmaku = listOf(data.danmaku);
    return (
      <div className="agent-tool-preview">
        {step.images?.length ? (
          <AgentFold
            title="画面拼图"
            meta={`每 ${data.interval_s ?? 1} 秒一帧 · ${data.frame_count ?? 0} 帧 · ${step.images.length} 张`}
            className="agent-evidence-fold"
          >
            <div className="agent-shots">
              {step.images.map((image) => (
                <AgentShot image={image} key={image.key} />
              ))}
            </div>
          </AgentFold>
        ) : null}
        <AgentFold
          title="字幕"
          meta={`${subtitles.length} 句${data.subtitle_source === 'none' ? ' · 没有字幕' : ''}`}
          defaultOpen={subtitles.length === 0}
          className="agent-evidence-fold"
        >
          {subtitles.length ? (
            <div className="agent-subtitle-list">
              {subtitles.slice(0, 40).map((line: any, index: number) => (
                <div className="agent-subtitle-line" key={`s-${index}`}>
                  <span>{line.at || ''}</span>
                  <p>{textOf(line.text, 300)}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="agent-tool-empty">这一段没有字幕，只能看画面和评论。</div>
          )}
        </AgentFold>
        <AgentFold
          title="弹幕"
          meta={`${data.danmaku_total ?? danmaku.length} 条`}
          defaultOpen={danmaku.length === 0}
          className="agent-evidence-fold"
        >
          {danmaku.length ? (
            <div className="agent-danmaku-list">
              {danmaku.slice(0, 60).map((line: any, index: number) => (
                <span className="agent-danmaku" key={`d-${index}`} title={line.text}>
                  <em>{line.at_s != null ? `${Math.round(Number(line.at_s))}s` : ''}</em>
                  {textOf(line.text, 80)}
                </span>
              ))}
            </div>
          ) : (
            <div className="agent-tool-empty">这一段没有弹幕。</div>
          )}
        </AgentFold>
        {data.focus ? <div className="agent-focus">关注：{data.focus}</div> : null}
      </div>
    );
  }

  if (step.tool === 'rate_video') {
    return <RatePreview step={step} />;
  }

  return (
    <div className="agent-tool-preview">
      <FactList data={data} />
    </div>
  );
}

/// The arguments of a tool call, in plain language instead of raw JSON.
function AgentArgs({ step }: { step: FishAgentStep }) {
  const data = parseJson(step.arguments);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const entries = Object.entries(data)
    .filter(([, value]) => value != null && value !== '' && !(Array.isArray(value) && !value.length))
    .filter(([key]) => key !== 'bvid');
  if (!entries.length) return null;
  return (
    <AgentFold title="调用参数" meta={`${entries.length} 项`} className="agent-evidence-fold">
      <div className="agent-args">
        {entries.map(([key, value]) => (
          <span className="agent-arg" key={key}>
            <em>{ARG_LABELS[key] || key}</em>
            <b>{formatValue(value)}</b>
          </span>
        ))}
      </div>
    </AgentFold>
  );
}

/// One conversational bubble. User text stays plain; the Agent's answer is a
/// foldable card so long replies collapse into the same header style as the
/// system prompt. Only elapsed time is shown, not a clock timestamp.
function ChatMessage({
  step,
  index,
  defaultOpen = false,
  foldAll = false,
}: {
  step: FishAgentStep;
  index: number;
  defaultOpen?: boolean;
  foldAll?: boolean;
}) {
  const user = step.kind === 'user';
  const text = String(step.thinking || step.detail || '').trim();
  if (!user) {
    return (
      <div className="agent-chat-msg assistant" data-step-index={index}>
        <AgentReplyFold
          step={step}
          defaultOpen={defaultOpen}
          foldAll={foldAll}
        />
      </div>
    );
  }
  return (
    <div className="agent-chat-msg user" data-step-index={index}>
      <div className="agent-chat-msg-stack">
        <div className="agent-chat-bubble">{text}</div>
      </div>
    </div>
  );
}

/// The Agent's reply as a fold: dot, title, character count and chevron. The
/// latest reply opens; while it streams the block stays open with a blinking
/// cursor at the end of the text.
function AgentReplyFold({
  step,
  defaultOpen,
  foldAll = false,
}: {
  step: FishAgentStep;
  defaultOpen: boolean;
  foldAll?: boolean;
}) {
  const running = step.state === 'running';
  const text = String(step.thinking || step.detail || '').trim();
  const autoOpen = defaultOpen || (running && !foldAll);
  const [open, setOpen] = useState(autoOpen);
  const wasAuto = useRef(autoOpen);
  useEffect(() => {
    if (autoOpen && !wasAuto.current) setOpen(true);
    if (!autoOpen && wasAuto.current) setOpen(false);
    wasAuto.current = autoOpen;
  }, [autoOpen]);
  return (
    <section className={`agent-fold agent-reply-fold ${open ? 'open' : ''}${running ? ' streaming' : ''}`}>
      <button
        className="agent-fold-head"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`agent-fold-dot${running ? ' running' : ''}`} />
        <span className="agent-fold-title">{step.title || 'Agent'}</span>
        {running ? <span className="agent-fold-state">正在生成</span> : null}
        <span className="agent-fold-meta">{text.length} 字符</span>
        {step.ms ? <span className="agent-timing" title="花费时间">{formatMs(step.ms)}</span> : null}
        <Chevron open={open} />
      </button>
      {open ? (
        <div className="agent-fold-body">
          {running && !text ? (
            <div className="agent-stream-wait">
              <span>正在生成回复…</span>
              <span className="agent-cursor" />
            </div>
          ) : (
            <RichText text={text || '（空回复）'} streaming={running} />
          )}
        </div>
      ) : null}
    </section>
  );
}

/// A real input prompt row: collapsed it still shows the prompt title and a
/// preview of the actual text; opening it reveals the complete prompt the
/// model received for this round.
function PromptStepRow({
  step,
  index,
}: {
  step: FishAgentStep;
  index: number;
}) {
  const text = String(step.thinking || step.detail || '').trim();
  const title = step.title || '输入提示词';
  const meta = step.meta || `${text.length} 字符`;
  const [open, setOpen] = useState(false);
  return (
    <div className={`agent-card agent-step prompt ${open ? 'open' : ''}`} data-step-index={index}>
      <button
        className="agent-card-head"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="agent-dot prompt ok" />
        <span className="agent-title">{title}</span>
        <span className="agent-badge ok">已输入</span>
        {!open ? <span className="agent-preview">{step.detail || text.slice(0, 180)}</span> : null}
        <span className="agent-tail">
          <span className="agent-usage">{meta}</span>
          <Chevron open={open} />
        </span>
      </button>
      {open ? (
        <div className="agent-prompt-text">{text || '（空提示词）'}</div>
      ) : null}
    </div>
  );
}

function AgentStepRow(props: {
  step: FishAgentStep;
  index: number;
  rawTools?: boolean;
  foldAll?: boolean;
}) {
  if (props.step.kind === 'prompt') {
    return <PromptStepRow step={props.step} index={props.index} />;
  }
  return <AgentStepContentRow {...props} />;
}

/// One thinking, tool-call, tool-result or error block. Thinking is painted as
/// streaming prose; a tool call prints its arguments and its result sits in a
/// separate block with its own elapsed time.
function AgentStepContentRow({
  step,
  index,
  rawTools = false,
  foldAll = false,
}: {
  step: FishAgentStep;
  index: number;
  rawTools?: boolean;
  foldAll?: boolean;
}) {
  const state = STATE_LABEL[step.state] || STATE_LABEL.running;
  const thinking = step.kind === 'thinking';
  const error = step.kind === 'error';
  const call = step.kind === 'tool_call';
  const result = step.kind === 'tool_result';
  const running = step.state === 'running';
  const thought = String(step.thinking || (thinking ? step.detail : '') || '').trim();
  const errorText = step.thinking || step.detail || '未知错误';
  // Errors and live blocks (thinking / tool result) open themselves unless
  // the caller asks every block to stay folded. Once opened they stay open so
  // the finished answer does not vanish the moment streaming stops.
  const autoOpen = !foldAll && (error || (running && (thinking || result)));
  const [open, setOpen] = useState(autoOpen);
  const wasAuto = useRef(autoOpen);

  useEffect(() => {
    if (autoOpen && !wasAuto.current) setOpen(true);
    wasAuto.current = autoOpen;
  }, [autoOpen]);

  const label = step.title || step.tool || '';
  const rawOutput = String(step.output || '').trim();
  let rawOutputPretty = rawOutput;
  if (rawOutput) {
    try {
      rawOutputPretty = JSON.stringify(JSON.parse(rawOutput), null, 2);
    } catch {
      /* keep the raw response text */
    }
  }

  if (!thinking && !error && step.tool === 'recommend_videos' && step.state === 'ok') {
    const data = parseJson(step.output);
    const groupId = Number(data?.id || 0);
    if (groupId > 0) {
      return (
        <div className="agent-rec-row" data-step-index={index}>
          <RecGroupCard groupId={groupId} initial={data as RecGroup} polling />
        </div>
      );
    }
  }

  if (error) {
    return (
      <div className={`agent-card agent-step agent-error failed ${open ? 'open' : ''}`} data-step-index={index}>
        <button
          className="agent-card-head"
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
        >
          <span className="agent-dot failed" />
          <span className="agent-title">{step.title || '运行出错'}</span>
          <span className="agent-badge failed">失败</span>
          {!open ? <span className="agent-preview">{textOf(errorText, 180)}</span> : null}
          <span className="agent-tail">
            {step.ms ? <span className="agent-timing" title="花费时间">{formatMs(step.ms)}</span> : null}
            <Chevron open={open} />
          </span>
        </button>
        {open ? (
          <div className="agent-error-card">
            <div className="agent-error-text">{errorText}</div>
          </div>
        ) : null}
      </div>
    );
  }

  const titleText = thinking
    ? step.title || '思考'
    : call
      ? `${step.id.startsWith('side-tool-') ? '应用预取' : '工具调用'}：${label}`
      : result
        ? `${step.id.startsWith('side-tool-') ? '应用预取结果' : '工具调用结果'}：${label}`
        : `工具调用：${step.tool || label}`;

  return (
    <div className={`agent-card agent-step ${step.kind} ${step.state} ${open ? 'open' : ''}`} data-step-index={index}>
      <button
        className="agent-card-head"
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className={`agent-dot ${step.kind} ${step.state}`} />
        <span className="agent-title">{titleText}</span>
        <span className={`agent-badge ${state.tone}`}>{state.label}</span>
        {thinking
          ? step.meta && step.meta !== state.label
            ? <span className="agent-meta">{step.meta}</span>
            : null
          : call || result
            ? <span className="agent-meta">{step.tool || step.title || step.id}</span>
            : <span className="agent-meta">{step.title || step.id}</span>}
        {!open ? (
          <span className="agent-preview">
            {thinking
              ? textOf(thought || (running ? '正在思考…' : '（这一轮没有思考文本）'), 180)
              : step.detail}
          </span>
        ) : null}
        <span className="agent-tail">
          {step.ms ? <span className="agent-timing" title="花费时间">{formatMs(step.ms)}</span> : null}
          {step.bytes ? <span className="agent-usage">{formatBytes(step.bytes)}</span> : null}
          {step.tokens ? <span className="agent-usage">{formatCount(step.tokens)} tok</span> : null}
        </span>
        <Chevron open={open} />
      </button>

      {open ? (
        thinking ? (
          <div className="agent-thinking-body">
            {running && !thought ? (
              <div className="agent-stream-wait">
                <span>{step.detail || '正在思考…'}</span>
                <span className="agent-cursor" />
              </div>
            ) : (
              <RichText text={thought || '（这一轮没有思考文本）'} streaming={running} />
            )}
            {rawOutput ? (
              <div className="agent-model-raw">
                <div className="agent-model-raw-label">模型原始响应</div>
                <pre className="agent-raw-output">{rawOutputPretty}</pre>
              </div>
            ) : null}
          </div>
        ) : call ? (
          <ToolCallBody step={step} raw={rawTools} />
        ) : result ? (
          running && !step.output ? (
            <div className="agent-tool-preview">
              <div className="agent-tool-empty agent-stream-wait">
                <span>{step.detail || '等待工具返回…'}</span>
                <span className="agent-cursor" />
              </div>
            </div>
          ) : (
            <ToolPreview step={step} expanded raw={rawTools} />
          )
        ) : (
          <>
            <ToolPreview step={step} expanded raw={rawTools} />
            {step.tool !== 'rate_video' ? (
              <div className="agent-step-extra">
                <AgentArgs step={step} />
              </div>
            ) : null}
          </>
        )
      ) : null}
    </div>
  );
}

/// The exact prompt text in a foldable block. Every prompt starts collapsed;
/// the owner expands only the instructions they want to read.
function PromptBlock({ title, text, defaultOpen = false }: { title: string; text: string; defaultOpen?: boolean }) {
  if (!text.trim()) return null;
  return (
    <AgentFold
      title={title}
      meta={`${text.length} 字符`}
      defaultOpen={defaultOpen}
      className="agent-prompt-fold"
    >
      <div className="agent-prompt-text">{text}</div>
    </AgentFold>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <span className={`agent-chevron ${open ? 'open' : ''}`}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    </span>
  );
}

const STATE_LABEL: Record<string, { label: string; tone: string }> = {
  running: { label: '运行中', tone: 'running' },
  waiting: { label: '等待投喂', tone: 'running' },
  ok: { label: '完成', tone: 'ok' },
  skipped: { label: '跳过', tone: 'skipped' },
  failed: { label: '失败', tone: 'failed' },
  done: { label: '已完成', tone: 'ok' },
  cancelled: { label: '已取消', tone: 'skipped' },
  error: { label: '出错', tone: 'failed' },
};

function formatMs(ms: number): string {
  if (!ms) return '';
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '';
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function rawArgsPreview(text?: string): string {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  return compact.length > 180 ? `${compact.slice(0, 179)}…` : compact;
}

type RenderRow = { key: string; step: FishAgentStep; index: number };

type TranscriptBlock =
  | { kind: 'process'; key: string; rows: RenderRow[] }
  | { kind: 'single'; key: string; row: RenderRow };

/// All consecutive thinking / tool-call / tool-result / error rows live under
/// one top-level fold. Every row inside is a collapsed second-level directory
/// entry, so long tool loops stay compact until the owner drills in.
function AgentProcessGroup({
  rows,
  rawTools = false,
}: {
  rows: RenderRow[];
  rawTools?: boolean;
}) {
  const totalMs = rows.reduce((sum, row) => sum + Number(row.step.ms || 0), 0);
  const failed = rows.some(
    (row) => row.step.state === 'failed' || row.step.kind === 'error',
  );
  const running = rows.some((row) => row.step.state === 'running');
  return (
    <AgentFold
      title="思考与工具调用"
      meta={`${rows.length} 项${totalMs > 0 ? ` · ${formatMs(totalMs)}` : ''}`}
      defaultOpen={running}
      className={`agent-process-group${running ? ' running' : ''}${failed ? ' failed' : ''}`}
    >
      <div className="agent-process-list">
        {rows.map(({ key, step, index }) => (
          <AgentStepRow
            key={key}
            step={step}
            index={index}
            rawTools={rawTools}
            foldAll
          />
        ))}
      </div>
    </AgentFold>
  );
}

/// Split legacy combined tool rows (`kind: "tool"` carrying both arguments and
/// output) into a 工具调用 block and a 工具调用结果 block so old saved chats and
/// the legacy watch transcript read the same as new streaming turns.
function expandTranscriptSteps(steps: FishAgentStep[]): RenderRow[] {
  const rows: RenderRow[] = [];
  steps.forEach((step, index) => {
    if (step.kind === 'tool') {
      const callStep: FishAgentStep = {
        ...step,
        id: `${step.id}-call`,
        kind: 'tool_call',
        state: 'ok',
        detail: rawArgsPreview(step.arguments),
        output: '',
        images: [],
        ms: 0,
        bytes: 0,
        tokens: 0,
      };
      rows.push({ key: callStep.id, step: callStep, index });
      const resultStep: FishAgentStep = {
        ...step,
        id: `${step.id}-result`,
        kind: 'tool_result',
        images: step.images || [],
      };
      rows.push({ key: resultStep.id, step: resultStep, index });
      return;
    }
    rows.push({ key: step.id, step, index });
  });
  return rows;
}

/// 养鱼 · Agent 看片过程.
///
/// A flat transcript: each model turn is readable prose, each tool call paints
/// the evidence it returned. The thread follows the tail only while the reader
/// stays at the bottom.
export function AgentTrace({
  agent,
  full = false,
  parked = false,
  systemPrompt,
  userPrompt,
  promptsOpen = false,
  userPromptOpen = promptsOpen,
  rawTools = false,
  startAtTop = false,
  foldAll = false,
}: {
  agent: FishAgent | null;
  full?: boolean;
  parked?: boolean;
  systemPrompt?: string;
  userPrompt?: string;
  promptsOpen?: boolean;
  userPromptOpen?: boolean;
  rawTools?: boolean;
  /// Open at the prompt instead of the latest message. Used by the patrol
  /// inspector, where the system prompt is the first thing to read.
  startAtTop?: boolean;
  /// Keep every row folded, including errors and the latest reply. Every
  /// transcript surface uses this so nothing opens before the owner asks.
  foldAll?: boolean;
}) {
  const threadRef = useRef<HTMLDivElement>(null);
  const stick = useRef(!startAtTop);
  const seen = useRef(0);
  const parkedAt = useRef(0);

  const steps = agent?.steps || [];
  const lastAssistant = steps.reduce(
    (last, step, index) => (step.kind === 'assistant' ? index : last),
    -1,
  );
  // Sidebar AI 陪看 histories are generated by two standalone prompt stages:
  // they never show a top-level system prompt / starting message block.
  const sidebarTrace = steps.some((step) => step.id.startsWith('side-'));
  const systemText = sidebarTrace ? '' : agent?.system_prompt || systemPrompt || '';
  const userText = sidebarTrace ? '' : agent?.user_prompt || userPrompt || '';
  const rows = expandTranscriptSteps(steps);
  const blocks: TranscriptBlock[] = [];
  let pending: RenderRow[] = [];
  const flushPending = () => {
    if (!pending.length) return;
    blocks.push({ kind: 'process', key: `process:${pending[0].key}`, rows: pending });
    pending = [];
  };
  for (const row of rows) {
    if (
      row.step.kind === 'user' ||
      row.step.kind === 'assistant' ||
      row.step.kind === 'prompt'
    ) {
      flushPending();
      blocks.push({ kind: 'single', key: row.key, row });
    } else {
      pending.push(row);
    }
  }
  flushPending();
  const hasLiveBlock = rows.some(
    (row) =>
      row.step.state === 'running' &&
      (row.step.kind === 'thinking' ||
        row.step.kind === 'assistant' ||
        row.step.kind === 'tool_result'),
  );
  const waiting = Boolean(agent && (agent.state === 'running' || agent.state === 'waiting'));
  // A cheap signature that changes when a row's state/detail/text moves, so
  // the tail keeps following while the model streams into a block.
  const signature = steps
    .map(
      (step) =>
        `${step.id}:${step.state}:${step.detail}:${step.ms}:${step.thinking?.length || 0}:${step.output?.length || 0}:${step.images?.length || 0}`,
    )
    .join('|');

  useEffect(() => {
    const node = threadRef.current;
    if (!node) return;
    const previous = seen.current;
    seen.current = steps.length;
    if (steps.length < previous) parkedAt.current = 0;
    // When the turn parks at the gate, anchor the transcript at that turn's
    // thinking row. The reader then starts with the model's reasoning and
    // scrolls down into the tools, instead of landing past both.
    if (parked && steps.length > parkedAt.current && steps.length > 0) {
      parkedAt.current = steps.length;
      let index = -1;
      for (let at = steps.length - 1; at >= 0; at -= 1) {
        if (steps[at].kind === 'thinking') { index = at; break; }
      }
      const row = index >= 0 ? node.querySelector<HTMLElement>(`[data-step-index="${index}"]`) : null;
      if (row) {
        const delta = row.getBoundingClientRect().top - node.getBoundingClientRect().top;
        node.scrollTop = Math.max(0, node.scrollTop + delta - 2);
        return;
      }
    }
    if (!stick.current) return;
    node.scrollTop = node.scrollHeight;
  }, [agent?.updated_at, steps.length, agent?.state, signature, parked]);

  return (
    <div className={`agent-chat ${full ? 'full' : ''}`}>
      <div
        className="agent-thread"
        ref={threadRef}
        onScroll={() => {
          const node = threadRef.current;
          if (!node) return;
          stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
        }}
      >
        {systemText || userText ? (
          <div className="agent-prompts">
            <PromptBlock
              title="系统提示词"
              text={systemText}
              defaultOpen={foldAll ? false : promptsOpen}
            />
            <PromptBlock
              title="起始消息"
              text={userText}
              defaultOpen={foldAll ? false : userPromptOpen}
            />
          </div>
        ) : null}
        {blocks.map((block) => {
          if (block.kind === 'process') {
            return (
              <AgentProcessGroup
                key={block.key}
                rows={block.rows}
                rawTools={rawTools}
              />
            );
          }
          const { key, step, index } = block.row;
          if (step.kind === 'prompt') {
            return <PromptStepRow key={key} step={step} index={index} />;
          }
          const generatedRound =
            step.title === 'Agent 初稿' || step.title === 'Agent 定稿';
          return step.kind === 'user' || step.kind === 'assistant' ? (
            <ChatMessage
              key={key}
              step={step}
              index={index}
              defaultOpen={foldAll ? false : generatedRound || index === lastAssistant}
              foldAll={foldAll}
            />
          ) : (
            <AgentStepRow
              key={key}
              step={step}
              index={index}
              rawTools={rawTools}
              foldAll={foldAll}
            />
          );
        })}
        {waiting && !hasLiveBlock ? (
          <div className="agent-waiting">
            <span className="agent-dot thinking running" />
            <span className="agent-waiting-text">{agent?.note || '正在思考…'}</span>
            <span className="agent-cursor" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
