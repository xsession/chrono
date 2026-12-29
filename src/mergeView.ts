// Line diffs for the merge center (issue #20): which lines each side changed
// against the common base, the changed characters inside a changed line,
// and where every line of the merged result comes from.
//
// diffLines is Myers' O((N+M)·D) algorithm after trimming the common prefix
// and suffix; past MAX_EDIT differences it stops and treats the rest as
// replaced, so a huge rewrite cannot freeze the window.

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
  const blocks: LineRange[] = [];
  let open = -1;
  let middle = false;
  result.forEach((line, index) => {
    if (line.startsWith("<<<<<<<")) { open = index; middle = false; }
    else if (open >= 0 && line.startsWith("=======")) middle = true;
    else if (open >= 0 && middle && line.startsWith(">>>>>>>")) { blocks.push({ from: open, to: index + 1 }); open = -1; }
  });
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
