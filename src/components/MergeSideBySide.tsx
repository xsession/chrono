// The merge center's side-by-side view: yours | result | theirs, as in Meld.
// Every place where a side and the result differ is joined across the gap by
// a band, with buttons on it that put the side's lines into the result. The
// result in the middle stays a plain text field: anything can be typed there.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { replaceConflictBlock } from "../conflictMarkers";
import { lineSigns, linkChunks, mapLine, markerBlockRanges, pairLines, pickLine, spliceLines, type LineSign, type LinkChunk } from "../mergeView";

/** Height of a line and the space above the first, in px, the same in all
 *  three panes (set in CSS too): the bands are drawn from line numbers. */
const LINE = 17;
const PAD = 6;
/** How far down a pane the lines that are kept side by side sit. */
const ANCHOR = 0.4;

type Region = "current" | "incoming" | "base" | "marker" | null;
type Where = "left" | "right";
export type MergeEdit = "typing" | "conflict" | "change";
const SIGN: Record<LineSign, { text: string; title: string } | null> = {
  none: null,
  add: { text: "+", title: "Add this line to the result" },
  remove: { text: "−", title: "Take this line out of the result" },
};

type Props = {
  labels: { current: string; incoming: string; currentRef?: string | null; incomingRef?: string | null };
  current: string[];
  incoming: string[];
  text: string;
  resultLines: string[];
  /** which part of a conflict block each line of the result is in */
  regions: Region[];
  /** the conflict being worked on, -1 for none */
  active: number;
  /** changes when the panes should show the active conflict */
  jump: number;
  sync: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onActive: (conflict: number) => void;
  onChange: (text: string, edit: MergeEdit) => void;
  onCaret: () => void;
};

const SidePane = memo(function SidePane({ lines, marks, signs, paneRef, onScroll, onClick }: { lines: string[]; marks: string[]; signs: LineSign[]; paneRef: RefObject<HTMLPreElement | null>; onScroll: () => void; onClick: (event: ReactMouseEvent<HTMLPreElement>) => void }) {
  return (
    <pre className="ux-sbs-pane" ref={paneRef} onScroll={onScroll} onClick={onClick}>
      <span className="ux-sbs-inner">
        {lines.map((line, index) => {
          const sign = SIGN[signs[index] ?? "none"];
          return <div key={index} className={`${marks[index] ?? ""}${sign ? ` is-${signs[index]}` : ""}` || undefined}>{sign && <b className="ux-sbs-sign" role="button" title={sign.title} aria-label={`${sign.title}: line ${index + 1}`}>{sign.text}</b>}<i>{index + 1}</i>{line || " "}</div>;
        })}
        {!lines.length && <div className="ux-sbs-none">(nothing on this side)</div>}
      </span>
    </pre>
  );
});

const Backdrop = memo(function Backdrop({ lines, marks, backdropRef }: { lines: string[]; marks: string[]; backdropRef: RefObject<HTMLPreElement | null> }) {
  return (
    <pre className="ux-sbs-backdrop" aria-hidden="true" ref={backdropRef}>
      <span className="ux-sbs-inner">
        {lines.map((line, index) => <div key={index} className={marks[index] || undefined}><i>{index + 1}</i>{line || " "}</div>)}
      </span>
    </pre>
  );
});

const count = (lines: number) => `${lines} line${lines === 1 ? "" : "s"}`;

/** The gap between a side and the result: a band for every chunk, and the buttons that push it. */
function Gutter({ where, chunks, sideTop, resultTop, height, active, sideWord, onPush, onPick }: {
  where: Where; chunks: LinkChunk[]; sideTop: number; resultTop: number; height: number; active: number; sideWord: string;
  onPush: (chunk: LinkChunk, mode: "replace" | "add") => void; onPick: (chunk: LinkChunk) => void;
}) {
  const WIDTH = 52;
  const y = (line: number, top: number) => PAD + line * LINE - top;
  const visible = chunks.map((chunk) => {
    const s0 = y(chunk.side.from, sideTop);
    const s1 = Math.max(y(chunk.side.to, sideTop), s0 + 2);
    const r0 = y(chunk.result.from, resultTop);
    const r1 = Math.max(y(chunk.result.to, resultTop), r0 + 2);
    return { chunk, s0, s1, r0, r1 };
  }).filter((item) => Math.max(item.s1, item.r1) > 0 && Math.min(item.s0, item.r0) < height);
  // x of the side's edge and of the result's edge
  const sx = where === "left" ? 0 : WIDTH;
  const rx = where === "left" ? WIDTH : 0;
  const mid = WIDTH / 2;
  return (
    <div className={`ux-sbs-gutter is-${where}`}>
      <svg width={WIDTH} height={Math.max(height, 0)} aria-hidden="true">
        {visible.map(({ chunk, s0, s1, r0, r1 }) => {
          const conflict = chunk.conflicts.length > 0;
          return <path key={`${chunk.side.from}:${chunk.result.from}`} className={`${conflict ? "is-conflict" : "is-change"}${conflict && chunk.conflicts.includes(active) ? " is-active" : ""}`}
            d={`M${sx},${s0} C${mid},${s0} ${mid},${r0} ${rx},${r0} L${rx},${r1} C${mid},${r1} ${mid},${s1} ${sx},${s1} Z`}
            onClick={() => onPick(chunk)} />;
        })}
      </svg>
      {visible.map(({ chunk, s0, s1 }) => {
        const top = Math.min(Math.max(s0, 1), Math.max(s1 - 17, s0));
        if (top < -8 || top > height - 10) return null;
        const conflict = chunk.conflicts.length > 0;
        const lines = chunk.side.to - chunk.side.from;
        const arrow = where === "left" ? "→" : "←";
        const pushTitle = conflict ? `Use ${sideWord} here (${count(lines)})`
          : lines ? `Put ${sideWord} here instead: replaces ${count(chunk.result.to - chunk.result.from)} of the result with ${count(lines)}`
          : `Remove ${count(chunk.result.to - chunk.result.from)} from the result: ${sideWord} does not have them`;
        const addTitle = conflict ? `Keep both, ${sideWord} first` : `Add ${sideWord} below, keeping what the result has`;
        return (
          <span key={`${chunk.side.from}:${chunk.result.from}`} className={`ux-sbs-push${conflict ? " is-conflict" : ""}`} style={{ top }}>
            <button type="button" title={pushTitle} aria-label={pushTitle} onClick={() => onPush(chunk, "replace")}>{lines || conflict ? arrow : "×"}</button>
            {(conflict || lines > 0) && <button type="button" title={addTitle} aria-label={addTitle} onClick={() => onPush(chunk, "add")}>+</button>}
          </span>
        );
      })}
    </div>
  );
}

export function MergeSideBySide({ labels, current, incoming, text, resultLines, regions, active, jump, sync, textareaRef, onActive, onChange, onCaret }: Props) {
  const leftRef = useRef<HTMLPreElement | null>(null);
  const rightRef = useRef<HTMLPreElement | null>(null);
  const backdropRef = useRef<HTMLPreElement | null>(null);
  const left = useMemo(() => linkChunks(current, resultLines), [current, resultLines]);
  const right = useMemo(() => linkChunks(incoming, resultLines), [incoming, resultLines]);
  const blocks = useMemo(() => markerBlockRanges(resultLines), [resultLines]);

  // Colours: a side's lines that differ from the result, and where each line of the result comes from.
  const sideMarks = (chunks: LinkChunk[], size: number) => {
    const marks = new Array<string>(size).fill("");
    for (const chunk of chunks) {
      const mark = chunk.conflicts.length ? (chunk.conflicts.includes(active) ? "is-conflict is-active" : "is-conflict") : "is-change";
      for (let line = chunk.side.from; line < chunk.side.to; line++) marks[line] = mark;
      if (chunk.side.to === chunk.side.from && chunk.side.from < size) marks[chunk.side.from] += " has-gap";
    }
    return marks;
  };
  // Line by line: a green plus on lines the result does not have, a red minus on lines it took from this side.
  const leftPairs = useMemo(() => pairLines(current, resultLines), [current, resultLines]);
  const rightPairs = useMemo(() => pairLines(incoming, resultLines), [incoming, resultLines]);
  const leftSigns = useMemo(() => lineSigns(current.length, left, leftPairs, right, resultLines.length), [current.length, left, leftPairs, right, resultLines.length]);
  const rightSigns = useMemo(() => lineSigns(incoming.length, right, rightPairs, left, resultLines.length), [incoming.length, right, rightPairs, left, resultLines.length]);
  const leftMarks = useMemo(() => sideMarks(left, current.length), [left, current.length, active]);
  const rightMarks = useMemo(() => sideMarks(right, incoming.length), [right, incoming.length, active]);
  const resultMarks = useMemo(() => {
    const differs = (chunks: LinkChunk[]) => {
      const flags = new Uint8Array(resultLines.length);
      for (const chunk of chunks) if (!chunk.conflicts.length) flags.fill(1, chunk.result.from, chunk.result.to);
      return flags;
    };
    const notYours = differs(left);
    const notTheirs = differs(right);
    const focus = active >= 0 ? blocks[active] : undefined;
    return resultLines.map((_, index) => {
      const region = regions[index];
      const mark = region ? (region === "marker" ? "is-marker" : `side-${region}`)
        : notYours[index] && notTheirs[index] ? "from-neither" : notYours[index] ? "from-incoming" : notTheirs[index] ? "from-current" : "";
      return focus && index >= focus.from && index < focus.to ? `${mark} is-focus` : mark;
    });
  }, [left, right, regions, resultLines, blocks, active]);

  // What is on screen: where each pane is scrolled to, and how tall they are.
  const [view, setView] = useState({ left: 0, result: 0, right: 0, height: 0 });
  const frame = useRef(0);
  const timer = useRef(0);
  const measure = useCallback(() => {
    if (frame.current) return;
    const run = () => {
      cancelAnimationFrame(frame.current);
      window.clearTimeout(timer.current);
      frame.current = 0;
      const result = textareaRef.current;
      if (!result) return;
      const next = { left: leftRef.current?.scrollTop ?? 0, result: result.scrollTop, right: rightRef.current?.scrollTop ?? 0, height: result.clientHeight };
      setView((now) => (now.left === next.left && now.result === next.result && now.right === next.right && now.height === next.height ? now : next));
    };
    // With the next frame; the timer is for a window that draws no frames (minimised, covered).
    frame.current = requestAnimationFrame(run);
    timer.current = window.setTimeout(run, 80);
  }, [textareaRef]);
  useEffect(() => () => { cancelAnimationFrame(frame.current); window.clearTimeout(timer.current); frame.current = 0; }, []);
  useEffect(() => {
    const result = textareaRef.current;
    if (!result || typeof ResizeObserver === "undefined") { measure(); return; }
    const observer = new ResizeObserver(measure);
    observer.observe(result);
    return () => observer.disconnect();
  }, [measure, textareaRef]);
  useEffect(measure, [resultLines, measure]);

  // Scrolling one pane moves the others so that the same code stays side by
  // side. `known` is where each pane was last seen: a pane this code has just
  // moved reports a scroll too, and must not move the others back.
  const known = useRef(new WeakMap<HTMLElement, number>());
  const moveTo = (pane: HTMLElement | null, line: number) => {
    if (!pane) return;
    const top = Math.max(0, Math.min(PAD + line * LINE - pane.clientHeight * ANCHOR, pane.scrollHeight - pane.clientHeight));
    known.current.set(pane, top);
    if (Math.abs(pane.scrollTop - top) >= 1) pane.scrollTop = top;
  };
  const follow = (from: "left" | "result" | "right", force = false) => {
    const result = textareaRef.current;
    const pane = from === "left" ? leftRef.current : from === "right" ? rightRef.current : result;
    if (!pane || !result) return;
    if (from === "result" && backdropRef.current) { backdropRef.current.scrollTop = pane.scrollTop; backdropRef.current.scrollLeft = pane.scrollLeft; }
    for (const other of [leftRef.current, rightRef.current, result]) if (sync && other && other !== pane && other.scrollLeft !== pane.scrollLeft) other.scrollLeft = pane.scrollLeft;
    const moved = Math.abs(pane.scrollTop - (known.current.get(pane) ?? 0)) > 1.5;
    known.current.set(pane, pane.scrollTop);
    measure();
    if (!sync || (!moved && !force)) return;
    const line = (pane.scrollTop + pane.clientHeight * ANCHOR - PAD) / LINE;
    const resultLine = from === "left" ? mapLine(left, line, "result") : from === "right" ? mapLine(right, line, "result") : line;
    if (from !== "result") { moveTo(result, resultLine); if (backdropRef.current) backdropRef.current.scrollTop = result.scrollTop; }
    if (from !== "left") moveTo(leftRef.current, mapLine(left, resultLine, "side"));
    if (from !== "right") moveTo(rightRef.current, mapLine(right, resultLine, "side"));
  };
  const onLeftScroll = useCallback(() => follow("left"), [left, right, sync]);
  const onRightScroll = useCallback(() => follow("right"), [left, right, sync]);

  // Show the conflict being worked on, a few lines below the top.
  useEffect(() => {
    const result = textareaRef.current;
    const block = active >= 0 ? blocks[active] : undefined;
    if (!result || !block) { follow("result", true); return; }
    result.scrollTop = Math.max(0, PAD + (block.from - 3) * LINE);
    follow("result", true);
    // Then each side so that its lines of this conflict start level with the result's.
    const level = (pane: HTMLElement | null, chunks: LinkChunk[]) => {
      const chunk = chunks.find((item) => item.conflicts.includes(active));
      if (!pane || !chunk) return;
      const top = Math.max(0, Math.min((chunk.side.from - chunk.result.from) * LINE + result.scrollTop, pane.scrollHeight - pane.clientHeight));
      known.current.set(pane, top);
      pane.scrollTop = top;
    };
    level(leftRef.current, left);
    level(rightRef.current, right);
    measure();
  }, [jump]);

  const push = (where: Where, chunk: LinkChunk, mode: "replace" | "add") => {
    if (chunk.conflicts.length) {
      const choice = mode === "replace" ? (where === "left" ? "current" : "incoming") : where === "left" ? "bothCurrent" : "bothIncoming";
      let next = text;
      for (const conflict of [...chunk.conflicts].reverse()) next = replaceConflictBlock(next, conflict, choice);
      onChange(next, "conflict");
      return;
    }
    const lines = (where === "left" ? current : incoming).slice(chunk.side.from, chunk.side.to);
    onChange(spliceLines(text, chunk.result, lines, mode), "change");
  };
  const pick = (chunk: LinkChunk) => { if (chunk.conflicts.length) onActive(chunk.conflicts[0]); };
  const lineClicked = (chunks: LinkChunk[], where: Where) => (event: ReactMouseEvent<HTMLPreElement>) => {
    const pane = event.currentTarget;
    const line = Math.floor((event.clientY - pane.getBoundingClientRect().top + pane.scrollTop - PAD) / LINE);
    if ((event.target as HTMLElement).closest(".ux-sbs-sign")) {
      const sign = (where === "left" ? leftSigns : rightSigns)[line];
      if (sign && sign !== "none") onChange(pickLine(text, where === "left" ? current : incoming, line, where, chunks, where === "left" ? leftPairs : rightPairs, sign), "change");
      return;
    }
    const chunk = chunks.find((item) => item.conflicts.length && line >= item.side.from && line < Math.max(item.side.to, item.side.from + 1));
    if (chunk) pick(chunk);
  };
  const onLeftClick = useCallback(lineClicked(left, "left"), [left, leftSigns, leftPairs, text, onActive, onChange]);
  const onRightClick = useCallback(lineClicked(right, "right"), [right, rightSigns, rightPairs, text, onActive, onChange]);

  // The strip on the right: the whole file at a glance.
  const total = Math.max(resultLines.length, 1);
  const overview = useMemo(() => {
    const marks: Array<{ from: number; to: number; kind: string }> = blocks.map((block, index) => ({ ...block, kind: index === active ? "is-conflict is-active" : "is-conflict" }));
    for (const chunk of left) if (!chunk.conflicts.length) marks.push({ ...chunk.result, kind: "from-incoming" });
    for (const chunk of right) if (!chunk.conflicts.length) marks.push({ ...chunk.result, kind: "from-current" });
    return marks;
  }, [blocks, left, right, active]);
  const overviewClicked = (event: ReactMouseEvent<HTMLDivElement>) => {
    const result = textareaRef.current;
    if (!result) return;
    const box = event.currentTarget.getBoundingClientRect();
    const line = ((event.clientY - box.top) / Math.max(box.height, 1)) * total;
    result.scrollTop = Math.max(0, PAD + line * LINE - result.clientHeight / 2);
    follow("result", true);
  };

  const yoursCount = left.filter((chunk) => !chunk.conflicts.length).length;
  const theirsCount = right.filter((chunk) => !chunk.conflicts.length).length;
  return (
    <div className="ux-sbs" aria-label="Yours, the result and theirs side by side">
      <header className="ux-sbs-head side-current" title={labels.currentRef ?? undefined}><i className="ux-side-dot" /><strong>{labels.current}</strong><em className="ux-side-word">yours</em>{labels.currentRef && <small>{labels.currentRef}</small>}</header>
      <span className="ux-sbs-head is-gap" />
      <header className="ux-sbs-head is-result">
        <strong>Result</strong>
        <small>{blocks.length ? `${blocks.length} conflict${blocks.length === 1 ? "" : "s"} to decide` : "no conflict left"}</small>
        <span className="ux-sbs-legend" title="Where the lines of the result come from. Lines without a colour are the same on both sides.">
          <b className="from-current"><i />yours {theirsCount}</b><b className="from-incoming"><i />theirs {yoursCount}</b><b className="is-conflict"><i />conflict {blocks.length}</b>
        </span>
      </header>
      <span className="ux-sbs-head is-gap" />
      <header className="ux-sbs-head side-incoming" title={labels.incomingRef ?? undefined}><i className="ux-side-dot" /><strong>{labels.incoming}</strong><em className="ux-side-word">theirs</em>{labels.incomingRef && <small>{labels.incomingRef}</small>}</header>
      <span className="ux-sbs-head is-gap" />

      <div className="ux-sbs-cell side-current"><SidePane lines={current} marks={leftMarks} signs={leftSigns} paneRef={leftRef} onScroll={onLeftScroll} onClick={onLeftClick} /></div>
      <Gutter where="left" chunks={left} sideTop={view.left} resultTop={view.result} height={view.height} active={active} sideWord="yours" onPush={(chunk, mode) => push("left", chunk, mode)} onPick={pick} />
      <div className="ux-sbs-editor">
        <Backdrop lines={resultLines} marks={resultMarks} backdropRef={backdropRef} />
        <textarea
          ref={textareaRef}
          aria-label="Merged result"
          value={text}
          spellCheck={false}
          wrap="off"
          onScroll={() => follow("result")}
          onChange={(event) => onChange(event.target.value, "typing")}
          onSelect={onCaret}
        />
      </div>
      <Gutter where="right" chunks={right} sideTop={view.right} resultTop={view.result} height={view.height} active={active} sideWord="theirs" onPush={(chunk, mode) => push("right", chunk, mode)} onPick={pick} />
      <div className="ux-sbs-cell side-incoming"><SidePane lines={incoming} marks={rightMarks} signs={rightSigns} paneRef={rightRef} onScroll={onRightScroll} onClick={onRightClick} /></div>
      <div className="ux-sbs-overview" title="The whole file: click to go there" onClick={overviewClicked}>
        {overview.map((mark, index) => <i key={index} className={mark.kind} style={{ top: `${(mark.from / total) * 100}%`, height: `${((mark.to - mark.from) / total) * 100}%` }} />)}
        {view.height > 0 && <b style={{ top: `${Math.max(0, ((view.result - PAD) / LINE / total) * 100)}%`, height: `${Math.min(100, (view.height / LINE / total) * 100)}%` }} />}
      </div>
    </div>
  );
}
