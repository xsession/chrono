// Line diffs for the merge center (issue #20): which lines each side changed
// against the common base, the changed characters inside a changed line,
// and where every line of the merged result comes from.
//
// diffLines is Myers' O((N+M)·D) algorithm after trimming the common prefix
// and suffix; past MAX_EDIT differences it stops and treats the rest as
// replaced, so a huge rewrite cannot freeze the window.

import { parseConflictBlocks, replaceConflictBlock } from "./conflictMarkers.ts";

export type DiffOp = { kind: "equal"; a: number; b: number } | { kind: "delete"; a: number } | { kind: "insert"; b: number };

const MAX_EDIT = 4000;

export function splitLines(text: string | null | undefined): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(a: string[], b: string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const ops: DiffOp[] = [];
  for (let index = 0; index < start; index++) ops.push({ kind: "equal", a: index, b: index });
  ops.push(...middle(a, b, start, endA, start, endB));
  for (let offset = 0; offset < a.length - endA; offset++) ops.push({ kind: "equal", a: endA + offset, b: endB + offset });
  return ops;
}

function middle(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number): DiffOp[] {
  const n = a1 - a0;
  const m = b1 - b0;
  if (!n) return Array.from({ length: m }, (_, index) => ({ kind: "insert" as const, b: b0 + index }));
  if (!m) return Array.from({ length: n }, (_, index) => ({ kind: "delete" as const, a: a0 + index }));
  const max = Math.min(n + m, MAX_EDIT);
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) {
    // Too different: everything in the middle is replaced.
    return [
      ...Array.from({ length: n }, (_, index) => ({ kind: "delete" as const, a: a0 + index })),
      ...Array.from({ length: m }, (_, index) => ({ kind: "insert" as const, b: b0 + index })),
    ];
  }
  // Walk the trace back from the end.
  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d]; // V before step d, indexes k = -d .. d+1 stored from offset - d
    const at = (k: number) => previous[k + d];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; ops.push({ kind: "equal", a: a0 + x, b: b0 + y }); }
    if (down) { y--; ops.push({ kind: "insert", b: b0 + y }); }
    else { x--; ops.push({ kind: "delete", a: a0 + x }); }
  }
  while (x > 0 && y > 0) { x--; y--; ops.push({ kind: "equal", a: a0 + x, b: b0 + y }); }
  return ops.reverse();
}

/** The part of a changed line that differs from the line it replaced. */
export type Span = { from: number; to: number };

export function changedSpan(before: string, after: string): Span | null {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const to = after.length - end;
  return to > start ? { from: start, to } : null;
}

export type LineMark = { kind: "same" | "added" | "changed" | "removed"; span?: Span | null; by?: "current" | "incoming" | "both" };

/** Marks for one side against the base: added and changed lines, with the changed characters. */
export function sideMarks(base: string[], side: string[]): LineMark[] {
  const marks: LineMark[] = side.map(() => ({ kind: "same" }));
  const ops = diffLines(base, side);
  for (let index = 0; index < ops.length;) {
    if (ops[index].kind === "equal") { index++; continue; }
    const deleted: number[] = [];
    const inserted: number[] = [];
    while (index < ops.length && ops[index].kind !== "equal") {
      const op = ops[index];
      if (op.kind === "delete") deleted.push(op.a); else if (op.kind === "insert") inserted.push(op.b);
      index++;
    }
    inserted.forEach((line, position) => {
      const replaced = deleted[position];
      marks[line] = replaced === undefined ? { kind: "added" } : { kind: "changed", span: changedSpan(base[replaced], side[line]) };
    });
  }
  return marks;
}

/** Base lines each side removed or replaced. */
export function baseMarks(base: string[], current: string[], incoming: string[]): LineMark[] {
  const removedBy = (side: string[]) => new Set(diffLines(base, side).filter((op): op is Extract<DiffOp, { kind: "delete" }> => op.kind === "delete").map((op) => op.a));
  const byCurrent = removedBy(current);
  const byIncoming = removedBy(incoming);
  return base.map((_, line) => {
    const current = byCurrent.has(line);
    const incoming = byIncoming.has(line);
    return current || incoming ? { kind: "removed", by: current && incoming ? "both" : current ? "current" : "incoming" } : { kind: "same" };
  });
}

export type Origin = "base" | "current" | "incoming" | "both" | "edited" | "conflict" | "marker";

/** Where each line of the merged result comes from. */
export function resultOrigins(base: string[], current: string[], incoming: string[], result: string[]): Origin[] {
  const matched = (side: string[]) => {
    const set = new Set<number>();
    for (const op of diffLines(side, result)) if (op.kind === "equal") set.add(op.b);
    return set;
  };
  const fromBase = matched(base);
  const fromCurrent = matched(current);
  const fromIncoming = matched(incoming);
  let inConflict = false;
  return result.map((line, index) => {
    if (/^<<<<<<< ?/.test(line)) { inConflict = true; return "marker"; }
    if (inConflict && (/^=======$/.test(line) || /^\|\|\|\|\|\|\| ?/.test(line))) return "marker";
    if (inConflict && /^>>>>>>> ?/.test(line)) { inConflict = false; return "marker"; }
    if (inConflict) return "conflict";
    const c = fromCurrent.has(index);
    const i = fromIncoming.has(index);
    if (fromBase.has(index) && (c || i)) return c && i ? "base" : c ? "current" : "incoming";
    if (c && i) return "both";
    if (c) return "current";
    if (i) return "incoming";
    return fromBase.has(index) ? "base" : "edited";
  });
}

/** Changed characters for the lines of a unified-diff hunk: in each run of
 *  removed lines followed by added lines, the i-th removed line is paired
 *  with the i-th added one. Pairs with little in common get no span (the
 *  whole line is the change). */
export function hunkSpans(lines: Array<{ kind: "add" | "del" | "ctx"; text: string }>): Array<Span | null> {
  const spans: Array<Span | null> = lines.map(() => null);
  for (let index = 0; index < lines.length;) {
    if (lines[index].kind !== "del") { index++; continue; }
    const deleted: number[] = [];
    while (index < lines.length && lines[index].kind === "del") deleted.push(index++);
    const added: number[] = [];
    while (index < lines.length && lines[index].kind === "add") added.push(index++);
    for (let pair = 0; pair < Math.min(deleted.length, added.length); pair++) {
      const before = lines[deleted[pair]].text;
      const after = lines[added[pair]].text;
      const inAfter = changedSpan(before, after);
      const inBefore = changedSpan(after, before);
      const common = after.length - (inAfter ? inAfter.to - inAfter.from : 0);
      if (common < Math.min(before.length, after.length) * 0.3) continue;
      spans[added[pair]] = inAfter;
      spans[deleted[pair]] = inBefore;
    }
  }
  return spans;
}

/** One line of a whole-file view: unchanged, added or removed, with its line
 *  number on each side it exists on. */
export type FileRow = { kind: "ctx" | "add" | "del"; text: string; old?: number; new?: number };

/** Both sides lined up: unchanged lines once, and in each changed block the
 *  removed lines first, then the added ones (so they pair up for
 *  character-level marks). */
export function fileRows(before: string | null, after: string | null): FileRow[] {
  const a = splitLines(before);
  const b = splitLines(after);
  const rows: FileRow[] = [];
  let dels: FileRow[] = [];
  let adds: FileRow[] = [];
  const flush = () => { rows.push(...dels, ...adds); dels = []; adds = []; };
  for (const op of diffLines(a, b)) {
    if (op.kind === "equal") { flush(); rows.push({ kind: "ctx", text: b[op.b], old: op.a + 1, new: op.b + 1 }); }
    else if (op.kind === "delete") dels.push({ kind: "del", text: a[op.a], old: op.a + 1 });
    else adds.push({ kind: "add", text: b[op.b], new: op.b + 1 });
  }
  flush();
  return rows;
}

/** One line of a conflict block to take or leave. `text` keeps its line ending. */
export type PickRow = { from: "both" | "current" | "incoming"; text: string };

/** The two sides of a conflict block lined up: lines both have once, and in
 *  each place where they differ one side's lines, then the other's. */
export function pickRows(current: string, incoming: string, incomingFirst = false): PickRow[] {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(current);
  const b = lines(incoming);
  const rows: PickRow[] = [];
  let ours: PickRow[] = [];
  let theirs: PickRow[] = [];
  const flush = () => { rows.push(...(incomingFirst ? [...theirs, ...ours] : [...ours, ...theirs])); ours = []; theirs = []; };
  for (const op of diffLines(a, b)) {
    if (op.kind === "equal") { flush(); rows.push({ from: "both", text: a[op.a] }); }
    else if (op.kind === "delete") ours.push({ from: "current", text: a[op.a] });
    else theirs.push({ from: "incoming", text: b[op.b] });
  }
  flush();
  return rows;
}

/** The text the picked rows make, in the order they are shown. */
export function pickedText(rows: PickRow[], picked: ReadonlySet<PickRow>): string {
  return rows.filter((row) => picked.has(row)).map((row) => row.text).join("");
}

/** Lines `from` up to (not including) `to`. Empty when a side has nothing there. */
export type LineRange = { from: number; to: number };

/** Where one conflict of the merged text sits: its lines in the text itself
 *  (markers included) and the lines it stands for in each of the three versions. */
export type ConflictPlace = { result: LineRange; base: LineRange; current: LineRange; incoming: LineRange };

/** Finds every conflict of `result` in the three versions, so all panes can
 *  show the same spot. Each version is lined up with the text around the
 *  conflict: the nearest unchanged line above and below it. */
export function conflictPlaces(base: string[], current: string[], incoming: string[], result: string[]): ConflictPlace[] {
  const blocks = markerBlockRanges(result);
  if (!blocks.length) return [];
  const inBlock = new Uint8Array(result.length);
  for (const block of blocks) inBlock.fill(1, block.from, block.to);
  // For each version: the line of it that every line of the text outside a conflict is.
  const mapped = (side: string[]) => {
    const lines = new Int32Array(result.length).fill(-1);
    for (const op of diffLines(side, result)) if (op.kind === "equal" && !inBlock[op.b]) lines[op.b] = op.a;
    return lines;
  };
  const maps = { base: mapped(base), current: mapped(current), incoming: mapped(incoming) };
  const sizes = { base: base.length, current: current.length, incoming: incoming.length };
  const range = (side: "base" | "current" | "incoming", block: LineRange): LineRange => {
    const lines = maps[side];
    let from = 0;
    for (let index = block.from - 1; index >= 0; index--) if (lines[index] >= 0) { from = lines[index] + 1; break; }
    let to = sizes[side];
    for (let index = block.to; index < result.length; index++) if (lines[index] >= 0) { to = lines[index]; break; }
    return { from, to: Math.max(from, to) };
  };
  return blocks.map((block) => ({ result: block, base: range("base", block), current: range("current", block), incoming: range("incoming", block) }));
}

/** Undo history for a text that changes both by typing and by commands.
 *  Typing within a short time counts as one step. */
export type TextHistory = { past: string[]; future: string[]; typedAt: number };

export const emptyHistory = (): TextHistory => ({ past: [], future: [], typedAt: 0 });

const HISTORY_STEPS = 200;
const TYPING_PAUSE = 700;

/** Records that the text is about to change from `before`. */
export function recordChange(history: TextHistory, before: string, typing: boolean, now: number): void {
  const joined = typing && history.typedAt > 0 && now - history.typedAt < TYPING_PAUSE && history.past.length > 0;
  if (!joined) {
    history.past.push(before);
    if (history.past.length > HISTORY_STEPS) history.past.shift();
  }
  history.typedAt = typing ? now : 0;
  history.future = [];
}

/** The text one step back (or forward), or null when there is none. */
export function stepHistory(history: TextHistory, now: string, direction: "undo" | "redo"): string | null {
  const [from, to] = direction === "undo" ? [history.past, history.future] : [history.future, history.past];
  const text = from.pop();
  if (text === undefined) return null;
  to.push(now);
  history.typedAt = 0;
  return text;
}

// --- Side by side: one side next to the result, linked chunk by chunk -------

/** The lines of each conflict block in `result`, markers included. */
export function markerBlockRanges(result: string[]): LineRange[] {
  const blocks: LineRange[] = [];
  let open = -1;
  let middle = false;
  result.forEach((line, index) => {
    if (line.startsWith("<<<<<<<")) { open = index; middle = false; }
    else if (open >= 0 && line.startsWith("=======")) middle = true;
    else if (open >= 0 && middle && line.startsWith(">>>>>>>")) { blocks.push({ from: open, to: index + 1 }); open = -1; }
  });
  return blocks;
}

/** A place where one side and the result differ: the side's lines, the
 *  result's lines, and the conflicts (by number) the result has there. With
 *  no conflict it is a difference only: the result has the other side's
 *  change there, or something typed by hand. */
export type LinkChunk = { side: LineRange; result: LineRange; conflicts: number[] };

/** Lines one side up with the result. A conflict block counts as one unit
 *  that never equals a line of the side, so the side's own lines repeated
 *  inside the block do not confuse the pairing. */
function foldBlocks(result: string[]): { folded: string[]; start: number[]; blockOf: number[] } {
  const blocks = markerBlockRanges(result);
  const folded: string[] = [];
  const start: number[] = []; // result line each folded line starts at
  const blockOf: number[] = [];
  for (let line = 0, block = 0; line < result.length;) {
    start.push(line);
    if (block < blocks.length && blocks[block].from === line) { folded.push(`\u0000conflict ${block}`); blockOf.push(block); line = blocks[block].to; block += 1; }
    else { folded.push(result[line]); blockOf.push(-1); line += 1; }
  }
  start.push(result.length);
  return { folded, start, blockOf };
}

/** For every line of a side, the line of the result that is that line (-1:
 *  the result does not have it). Lines inside a conflict block pair with nothing. */
export function pairLines(side: string[], result: string[]): Int32Array {
  const { folded, start } = foldBlocks(result);
  const pairs = new Int32Array(side.length).fill(-1);
  for (const op of diffLines(side, folded)) if (op.kind === "equal") pairs[op.a] = start[op.b];
  return pairs;
}

export function linkChunks(side: string[], result: string[]): LinkChunk[] {
  const { folded, start, blockOf } = foldBlocks(result);
  const chunks: LinkChunk[] = [];
  let a = 0;
  let b = 0;
  let open: { a: number; b: number } | null = null;
  const close = () => {
    if (!open) return;
    const conflicts: number[] = [];
    for (let index = open.b; index < b; index++) if (blockOf[index] >= 0) conflicts.push(blockOf[index]);
    chunks.push({ side: { from: open.a, to: a }, result: { from: start[open.b], to: start[b] }, conflicts });
    open = null;
  };
  for (const op of diffLines(side, folded)) {
    if (op.kind === "equal") { close(); a = op.a + 1; b = op.b + 1; continue; }
    open ??= { a, b };
    if (op.kind === "delete") a = op.a + 1; else b = op.b + 1;
  }
  close();
  return chunks;
}

/** The line of the other text that `line` is next to: `to: "result"` takes a
 *  line of the side, `to: "side"` a line of the result. Fractions are kept, so
 *  scrolling one pane moves the other smoothly through chunks of unequal size. */
export function mapLine(chunks: LinkChunk[], line: number, to: "result" | "side"): number {
  let fromEnd = 0;
  let toEnd = 0;
  for (const chunk of chunks) {
    const from = to === "result" ? chunk.side : chunk.result;
    const target = to === "result" ? chunk.result : chunk.side;
    if (line < from.from) break;
    if (line < from.to) return target.from + ((line - from.from) / (from.to - from.from)) * (target.to - target.from);
    fromEnd = from.to;
    toEnd = target.to;
  }
  return toEnd + (line - fromEnd);
}

/** Puts lines of a side into the result text: in place of the result's lines
 *  `range`, or (`mode: "add"`) below them. Line endings follow the text. */
export function spliceLines(text: string, range: LineRange, lines: string[], mode: "replace" | "add"): string {
  const starts = [0];
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  if (starts[starts.length - 1] === text.length && text.length) starts.pop(); // no empty last line after a final newline
  const at = (line: number) => (line >= starts.length ? text.length : starts[line]);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const from = mode === "add" ? at(range.to) : at(range.from);
  const to = at(range.to);
  let before = text.slice(0, from);
  const after = text.slice(to);
  if (lines.length && before && !before.endsWith("\n")) before += eol;
  let middle = lines.map((line) => line + eol).join("");
  if (!after && lines.length && text.length && !text.endsWith("\n")) middle = middle.slice(0, -eol.length); // keep "no newline at end"
  return before + middle + after;
}

/** What clicking a line of a side does in the result: "add" puts it in (the
 *  result does not have it), "remove" takes it out again (the result has it
 *  from this side only), "none" for lines both sides share or that are not there. */
export type LineSign = "none" | "add" | "remove";

/** The sign of every line of a side. `otherChunks` are the other side's chunks
 *  against the same result: a result line inside one of them (and outside a
 *  conflict) is not the other side's, so it can be taken out. */
export function lineSigns(sideSize: number, chunks: LinkChunk[], pairs: Int32Array, otherChunks: LinkChunk[], resultSize: number): LineSign[] {
  const signs = new Array<LineSign>(sideSize).fill("none");
  for (const chunk of chunks) for (let line = chunk.side.from; line < chunk.side.to; line++) signs[line] = "add";
  const notOthers = new Uint8Array(resultSize);
  for (const chunk of otherChunks) if (!chunk.conflicts.length) notOthers.fill(1, chunk.result.from, chunk.result.to);
  for (let line = 0; line < sideSize; line++) if (pairs[line] >= 0 && notOthers[pairs[line]]) signs[line] = "remove";
  return signs;
}

/** The result after a click on the sign of line `line` of a side. Adding a
 *  line of an open conflict settles that conflict with this one line: the
 *  other lines of both sides can then be added one by one. Added lines keep
 *  the side's own order, yours above theirs. */
export function pickLine(text: string, sideLines: string[], line: number, where: "left" | "right", chunks: LinkChunk[], pairs: Int32Array, sign: LineSign): string {
  if (sign === "remove") return pairs[line] >= 0 ? spliceLines(text, { from: pairs[line], to: pairs[line] + 1 }, [], "replace") : text;
  const chunk = chunks.find((item) => line >= item.side.from && line < item.side.to);
  if (sign !== "add" || !chunk) return text;
  if (!chunk.conflicts.length) {
    const at = where === "left" ? chunk.result.from : chunk.result.to;
    return spliceLines(text, { from: at, to: at }, [sideLines[line]], "replace");
  }
  // Which of the chunk's conflicts the line is in: their lines of this side follow one another.
  const blocks = parseConflictBlocks(text);
  let conflict = chunk.conflicts[chunk.conflicts.length - 1];
  let offset = line - chunk.side.from;
  for (const index of chunk.conflicts) {
    const size = splitLines(where === "left" ? blocks[index]?.current : blocks[index]?.incoming).length;
    if (offset < size) { conflict = index; break; }
    offset -= size;
  }
  return replaceConflictBlock(text, conflict, { text: sideLines[line] + (text.includes("\r\n") ? "\r\n" : "\n") });
}
