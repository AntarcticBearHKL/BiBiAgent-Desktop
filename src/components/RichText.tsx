import React from 'react';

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
export function RichText({ text, streaming = false }: { text: string; streaming?: boolean }) {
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
