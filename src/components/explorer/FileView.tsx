import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { fileRows, hunkSpans, type FileRow as Row } from "../../mergeView";
import type { FileSides } from "../../types";
import { DiffText } from "../DiffText";
import { Icon } from "../Icon";
import { WrapToggle } from "../WrapToggle";

// The explorer's file view: the whole file with what changed marked (added
// and changed lines, the changed characters inside them, removed lines in
// place), or only the changes with a little context. "working" compares HEAD
// with the working tree, "previous" the last commit that touched the file
// with its parent.

export type FileViewMode = "working" | "previous";
export type FileViewLayout = "full" | "changes";

type Shown = { type: "row"; row: Row; index: number } | { type: "gap"; count: number; key: string };

const CONTEXT = 3;
const LAYOUT_KEY = "chrono.explorer.fileView";

export function FileView({ repositoryPath, file, mode, layout: initialLayout, onSubtitle }: {
  repositoryPath: string;
  file: string;
  mode: FileViewMode;
  layout?: FileViewLayout;
  onSubtitle?: (text: string) => void;
}) {
  const [sides, setSides] = useState<FileSides | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [layout, setLayout] = useState<FileViewLayout>(() => initialLayout ?? (localStorage.getItem(LAYOUT_KEY) === "changes" ? "changes" : "full"));
  const [showRemoved, setShowRemoved] = useState(true);
  const [current, setCurrent] = useState(-1);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSides(null);
    setError(null);
    setCurrent(-1);
    api.explorerFileSides(repositoryPath, file, mode).then(setSides).catch((reason) => setError(String(reason).replace(/^Error: /, "")));
  }, [repositoryPath, file, mode]);

  const rows = useMemo(() => (sides && !sides.binary ? fileRows(sides.before, sides.after) : []), [sides]);
  const spans = useMemo(() => hunkSpans(rows), [rows]);
  const additions = rows.filter((row) => row.kind === "add").length;
  const deletions = rows.filter((row) => row.kind === "del").length;
  /** First row of every changed block. */
  const blocks = useMemo(() => rows.flatMap((row, index) => (row.kind !== "ctx" && (index === 0 || rows[index - 1].kind === "ctx") ? [index] : [])), [rows]);

  useEffect(() => {
    if (!sides) return;
    const what = sides.before === null ? "new file" : sides.after === null ? (mode === "working" ? "deleted in the working tree" : "deleted in this commit") : rows.length && !additions && !deletions ? "unchanged" : `+${additions} −${deletions}`;
    const where = mode === "previous" && sides.from && sides.to ? `${sides.from.slice(0, 8)} → ${sides.to.slice(0, 8)} · ${sides.subject ?? ""}` : "HEAD ↔ working tree";
    onSubtitle?.(`${where} · ${what}`);
  }, [sides, rows, additions, deletions, mode, onSubtitle]);

  const shown = useMemo<Shown[]>(() => {
    const visible = (row: Row) => showRemoved || layout === "changes" || row.kind !== "del";
    if (layout === "full") return rows.flatMap((row, index) => (visible(row) ? [{ type: "row" as const, row, index }] : []));
    const near = new Array<boolean>(rows.length).fill(false);
    rows.forEach((row, index) => {
      if (row.kind === "ctx") return;
      for (let at = Math.max(0, index - CONTEXT); at <= Math.min(rows.length - 1, index + CONTEXT); at++) near[at] = true;
    });
    const out: Shown[] = [];
    let skipped = 0;
    rows.forEach((row, index) => {
      if (near[index]) {
        if (skipped) { out.push({ type: "gap", count: skipped, key: `gap-${index}` }); skipped = 0; }
        out.push({ type: "row", row, index });
      } else skipped += 1;
    });
    if (skipped && out.length) out.push({ type: "gap", count: skipped, key: "gap-end" });
    return out;
  }, [rows, layout, showRemoved]);

  const switchLayout = (next: FileViewLayout) => { setLayout(next); localStorage.setItem(LAYOUT_KEY, next); };

  const go = (step: 1 | -1) => {
    if (!blocks.length) return;
    const next = current < 0 ? (step === 1 ? 0 : blocks.length - 1) : (current + step + blocks.length) % blocks.length;
    setCurrent(next);
    // Removed lines may be hidden: aim at the first visible row of the block.
    const start = blocks[next];
    let target = start;
    while (target < rows.length && rows[target].kind === "del" && !showRemoved && layout === "full") target += 1;
    bodyRef.current?.querySelector<HTMLElement>(`[data-row="${target}"]`)?.scrollIntoView({ block: "center" });
  };

  // Start at the first change of a changed file.
  useEffect(() => {
    if (!rows.length || !blocks.length || current >= 0) return;
    const id = requestAnimationFrame(() => go(1));
    return () => cancelAnimationFrame(id);
  }, [rows, blocks]); // eslint-disable-line react-hooks/exhaustive-deps

  const openOnHost = async () => {
    try { await api.explorerOpen(repositoryPath, file, "open"); } catch (reason) { setError(String(reason).replace(/^Error: /, "")); }
  };

  const activeBlock = current >= 0 ? blocks[current] : -1;
  const activeEnd = activeBlock >= 0 ? (() => { let end = activeBlock; while (end + 1 < rows.length && rows[end + 1].kind !== "ctx") end += 1; return end; })() : -1;

  return (
    <div className="fv-view">
      <div className="fv-toolbar">
        <div className="fv-seg" role="group" aria-label="Show">
          <button type="button" className={layout === "full" ? "is-active" : ""} aria-pressed={layout === "full"} onClick={() => switchLayout("full")}>Full file</button>
          <button type="button" className={layout === "changes" ? "is-active" : ""} aria-pressed={layout === "changes"} onClick={() => switchLayout("changes")}>Changes only</button>
        </div>
        {layout === "full" && <label className="tg-inline"><input type="checkbox" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} />Removed lines</label>}
        <span className="fv-nav">
          <button type="button" className="ux-icon-button" disabled={!blocks.length} onClick={() => go(-1)} title="Previous change (Shift+F7)" aria-label="Previous change"><Icon name="chevronLeft" /></button>
          <span>{blocks.length ? `${current >= 0 ? current + 1 : "–"} / ${blocks.length} change${blocks.length === 1 ? "" : "s"}` : "no changes"}</span>
          <button type="button" className="ux-icon-button" disabled={!blocks.length} onClick={() => go(1)} title="Next change (F7)" aria-label="Next change"><Icon name="chevronRight" /></button>
        </span>
        {sides && !sides.binary && <small className="fv-counts"><b>+{additions}</b> <i>−{deletions}</i></small>}
        <span className="tg-spacer" />
        <WrapToggle />
        <button type="button" className="ux-button compact" onClick={() => void openOnHost()} disabled={mode === "working" && sides?.after === null} title="Open the working-tree file in its default application">
          <Icon name="external" /> Open in default app
        </button>
      </div>
      {error ? <div className="ux-empty-state compact"><Icon name="warning" />{error}</div>
        : !sides ? <div className="gk-empty"><i className="ux-spinner" />Loading {file}…</div>
        : sides.binary ? <div className="gk-empty">Binary file — open it in its default application to see it.</div>
        : (
          <>
            {sides.truncated && <div className="ux-inline-warning"><Icon name="warning" /><span>The file is larger than 2 MB; only its beginning is shown.</span></div>}
            <div
              className="ux-commit-diff-body fv-body"
              ref={bodyRef}
              tabIndex={0}
              role="document"
              aria-label={`${file}: ${rows.length} lines, ${blocks.length} changes. F7 for the next change.`}
              onKeyDown={(event) => { if (event.key === "F7") { event.preventDefault(); go(event.shiftKey ? -1 : 1); } }}
            >
              {shown.length === 0 && <div className="gk-empty">{rows.length ? "No differences." : "Empty file."}</div>}
              {shown.map((item) => item.type === "gap"
                ? <div key={item.key} className="fv-gap">⋯ {item.count.toLocaleString()} unchanged line{item.count === 1 ? "" : "s"}</div>
                : (
                  <div key={item.index} data-row={item.index} className={`ux-diff-line ux-diff-line--${item.row.kind}${item.index >= activeBlock && item.index <= activeEnd ? " is-current" : ""}`}>
                    <span className="ux-diff-no ux-diff-no--old">{item.row.old ?? ""}</span>
                    <span className="ux-diff-no ux-diff-no--new">{item.row.new ?? ""}</span>
                    <span className="ux-diff-mark" aria-label={item.row.kind === "add" ? "added" : item.row.kind === "del" ? "removed" : undefined}>{item.row.kind === "add" ? "+" : item.row.kind === "del" ? "−" : " "}</span>
                    <DiffText text={item.row.text} span={spans[item.index]} />
                  </div>
                ))}
            </div>
          </>
        )}
    </div>
  );
}
