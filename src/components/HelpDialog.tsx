import { useEffect, useMemo, useRef, useState } from "react";

export type HelpDoc = "guide" | "tutorial" | "theory";

export const HELP_DOCS: Array<{ id: HelpDoc; label: string; hint: string }> = [
  { id: "guide", label: "User guide", hint: "Every feature, view by view" },
  { id: "tutorial", label: "Tutorial", hint: "A first session, step by step" },
  { id: "theory", label: "How Chrono works", hint: "Theory of operation" },
];
export const PROJECT_URL = "https://github.com/xsession/chrono";

// The documents are those of the repository, built into the app (each in its
// own chunk, loaded when first opened), so that Help works offline.
const SOURCES: Record<HelpDoc, () => Promise<{ default: string }>> = {
  guide: () => import("../../README.md?raw"),
  tutorial: () => import("../../docs/TUTORIAL.md?raw"),
  theory: () => import("../../docs/THEORY_OF_OPERATION.md?raw"),
};

const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const slug = (heading: string) => heading.toLowerCase().replace(/`/g, "").replace(/[^\p{L}\p{N} _-]/gu, "").trim().replace(/ /g, "-");

function inline(value: string): string {
  const code: string[] = [];
  let text = escapeHtml(value).replace(/`([^`]+)`/g, (_, body: string) => { code.push(body); return `\u0000${code.length - 1}\u0000`; });
  text = text
    // Pictures are not built in: their description stands for them.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt ? `<em class="help-figure">${alt}</em>` : ""))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\[([^\]]+)\]\(#([^)\s]+)\)/g, '<a href="#$2" data-anchor="$2">$1</a>')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // a file of the repository: its name is enough
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/(^|[\s(])_([^_\s][^_]*)_(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
  return text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => `<code>${code[Number(index)]}</code>`);
}

/** The Markdown these documents use: headings, lists, tables, code, quotes. */
export function renderHelp(source: string): string {
  const lines = source.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: "ul" | "ol" | null = null;
  const flush = () => { if (paragraph.length) { out.push(`<p>${inline(paragraph.join(" "))}</p>`); paragraph = []; } };
  const endList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush(); endList();
      const body: string[] = [];
      for (index++; index < lines.length && !lines[index].trim().startsWith(fence[1]); index++) body.push(lines[index]);
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,5})\s+(.*?)\s*#*$/.exec(line);
    if (heading) { flush(); endList(); const level = heading[1].length; out.push(`<h${level} id="help-${slug(heading[2])}">${inline(heading[2])}</h${level}>`); continue; }
    if (/^\s*\|/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[index + 1] ?? "")) {
      flush(); endList();
      const head = cells(line);
      const rows: string[][] = [];
      for (index += 2; index < lines.length && /^\s*\|/.test(lines[index]); index++) rows.push(cells(lines[index]));
      index--;
      const header = head.some(Boolean) ? `<thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join("")}</tr></thead>` : "";
      out.push(`<div class="help-table"><table>${header}<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); endList(); out.push("<hr>"); continue; }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const kind = /\d/.test(item[2]) ? "ol" : "ul";
      if (list !== kind) { endList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li${item[1].length >= 2 ? ' class="is-nested"' : ""}>${inline(item[3].replace(/^\[( |x)\]\s+/i, ""))}</li>`);
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) { out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, ` ${inline(line.trim())}</li>`); continue; }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) { flush(); endList(); out.push(`<blockquote>${inline(quote[1])}</blockquote>`); continue; }
    if (/^\s*<[^>]+>\s*$/.test(line) || /^\s*<\/?(p|div|img|a|br|picture|source|details|summary|table|tr|td|th|h\d)\b/i.test(line)) continue; // layout written in HTML
    if (!line.trim()) { flush(); endList(); continue; }
    endList();
    paragraph.push(line.trim());
  }
  flush(); endList();
  return out.join("\n");
}

type Props = { doc: HelpDoc | null; onDoc: (doc: HelpDoc) => void; onClose: () => void };

/** The documentation of Chrono, readable inside the app. */
export function HelpDialog({ doc, onDoc, onClose }: Props) {
  const [texts, setTexts] = useState<Partial<Record<HelpDoc, string>>>({});
  const [failed, setFailed] = useState(false);
  const body = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!doc || texts[doc] !== undefined) return;
    let cancelled = false;
    setFailed(false);
    SOURCES[doc]().then((loaded) => { if (!cancelled) setTexts((current) => ({ ...current, [doc]: loaded.default })); }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [doc, texts]);
  useEffect(() => {
    if (!doc) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [doc, onClose]);
  const text = doc ? texts[doc] : undefined;
  const html = useMemo(() => (text === undefined ? "" : renderHelp(text)), [text]);
  const contents = useMemo(() => [...html.matchAll(/<h2 id="([^"]+)">(.*?)<\/h2>/g)].map((match) => ({ id: match[1], label: match[2].replace(/<[^>]+>/g, "") })), [html]);
  useEffect(() => { body.current?.scrollTo({ top: 0 }); }, [doc]);
  if (!doc) return null;
  const jump = (id: string) => body.current?.querySelector(`#${CSS.escape(id)}`)?.scrollIntoView({ block: "start" });
  return (
    <div className="ux-modal-backdrop" onClick={onClose}>
      <div className="ux-dialog help-dialog" role="dialog" aria-modal="true" aria-label="Chrono help" onClick={(event) => event.stopPropagation()}>
        <header>
          <div className="help-tabs" role="tablist" aria-label="Documents">
            {HELP_DOCS.map((entry) => <button key={entry.id} type="button" role="tab" aria-selected={doc === entry.id} className={doc === entry.id ? "is-active" : ""} title={entry.hint} onClick={() => onDoc(entry.id)}>{entry.label}</button>)}
          </div>
          <button type="button" className="ux-button compact" onClick={onClose}>Close</button>
        </header>
        <div className="help-layout">
          {contents.length > 1 && (
            <nav className="help-contents" aria-label="Contents">
              {contents.map((entry) => <button key={entry.id} type="button" onClick={() => jump(entry.id)}>{entry.label}</button>)}
            </nav>
          )}
          <div
            ref={body}
            className="help-body"
            tabIndex={0}
            onClick={(event) => {
              // Links to a heading of the same document stay inside the dialog.
              const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-anchor]");
              if (anchor) { event.preventDefault(); jump(`help-${anchor.dataset.anchor}`); }
            }}
          >
            {failed ? <p>This document could not be loaded.</p> : text === undefined ? <p><i className="ux-spinner" /> Loading…</p> : <div dangerouslySetInnerHTML={{ __html: html }} />}
          </div>
        </div>
      </div>
    </div>
  );
}
