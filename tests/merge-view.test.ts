// Issue #20: line diffs for the merge center.
import assert from "node:assert/strict";
import { parseConflictBlocks, replaceConflictBlock } from "../src/conflictMarkers.ts";
import { pickRows, pickedText, baseMarks, changedSpan, diffLines, resultOrigins, sideMarks, splitLines } from "../src/mergeView.ts";

let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };

// The diff is a valid edit script of minimal length (checked against LCS).
const lcs = (a: string[], b: string[]) => {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  return table[0][0];
};
let seed = 7;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
let allValid = true;
for (let round = 0; round < 300; round++) {
  const a = Array.from({ length: Math.floor(random() * 25) }, () => "abcde"[Math.floor(random() * 5)]);
  const b = Array.from({ length: Math.floor(random() * 25) }, () => "abcde"[Math.floor(random() * 5)]);
  const ops = diffLines(a, b);
  const rebuiltA = ops.filter((op) => op.kind !== "insert").map((op) => a[(op as { a: number }).a]);
  const rebuiltB = ops.filter((op) => op.kind !== "delete").map((op) => b[(op as { b: number }).b]);
  const equal = ops.filter((op) => op.kind === "equal").length;
  if (rebuiltA.join() !== a.join() || rebuiltB.join() !== b.join() || equal !== lcs(a, b) || ops.some((op) => op.kind === "equal" && a[op.a] !== b[op.b])) { allValid = false; break; }
}
eq(allValid, true, "300 random diffs are valid and keep the most lines (longest common subsequence)");
eq(splitLines("a\r\nb\n"), ["a", "b"], "lines split, CRLF and the last newline handled");
eq(changedSpan("const timeout = 30;", "const timeout = 45;"), { from: 16, to: 18 }, "the changed characters inside a line");
eq(changedSpan("same", "same"), null, "an unchanged line has no span");

const base = splitLines("one\ntwo\nthree\nfour\n");
const current = splitLines("one\nTWO\nthree\nfour\nfive\n");
const incoming = splitLines("one\ntwo\nfour\n");
eq(sideMarks(base, current).map((mark) => mark.kind), ["same", "changed", "same", "same", "added"], "yours: a changed line and an added one");
eq(sideMarks(base, current)[1].span, { from: 0, to: 3 }, "with the changed characters");
eq(baseMarks(base, current, incoming).map((mark) => mark.by ?? mark.kind), ["same", "current", "incoming", "same"], "base lines each side replaced or removed");

const result = splitLines("one\nTWO\nfour\nfive\nhand edit\n<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n");
eq(resultOrigins(base, current, incoming, result), ["base", "current", "base", "current", "edited", "marker", "conflict", "marker", "conflict", "marker"], "where every result line comes from");
eq(resultOrigins(["a"], ["a", "b"], ["a", "b"], ["a", "b"]), ["base", "both"], "a line both sides added the same way");

const big = Array.from({ length: 20000 }, (_, index) => `line ${index}`);
const started = Date.now();
const changed = [...big.slice(0, 10000), "inserted", ...big.slice(10001)];
const ops = diffLines(big, changed);
eq([ops.filter((op) => op.kind !== "equal").length, Date.now() - started < 2000], [2, true], "20 000 lines with one change diff quickly");
const rewritten = diffLines(Array.from({ length: 6000 }, (_, i) => `a${i}`), Array.from({ length: 6000 }, (_, i) => `b${i}`));
eq(rewritten.filter((op) => op.kind === "delete").length, 6000, "a complete rewrite is reported as replaced without freezing");
// Picking single lines of a conflict.
{
  const text = "top\n<<<<<<< ours\na\nours 1\nours 2\nz\n||||||| base\nold\n=======\na\ntheirs 1\nz\ntheirs 2\n>>>>>>> theirs\nend\n";
  const [block] = parseConflictBlocks(text);
  const rows = pickRows(block.current, block.incoming);
  eq(rows.map((row) => `${row.from}:${row.text.trim()}`), ["both:a", "current:ours 1", "current:ours 2", "incoming:theirs 1", "both:z", "incoming:theirs 2"], "both sides lined up, shared lines once");
  eq(pickRows(block.current, block.incoming, true).map((row) => row.text.trim()), ["a", "theirs 1", "ours 1", "ours 2", "z", "theirs 2"], "the other side first");
  const picked = new Set([rows[0], rows[2], rows[3], rows[4]]);
  eq(replaceConflictBlock(text, 0, { text: pickedText(rows, picked) }), "top\na\nours 2\ntheirs 1\nz\nend\n", "only the picked lines replace the conflict");
  eq(replaceConflictBlock(text, 0, { text: pickedText(rows, new Set()) }), "top\nend\n", "no line picked leaves all out");
  const side = (from: string) => pickedText(rows, new Set(rows.filter((row) => row.from === "both" || row.from === from)));
  eq([side("current"), side("incoming")], [block.current, block.incoming], "all lines of a side give that side exactly");
  const crlf = pickRows("x\r\ny\r\n", "x\r\n$& $1\r\n");
  eq(pickedText(crlf, new Set(crlf)), "x\r\ny\r\n$& $1\r\n", "line endings and special characters are kept");
}
console.log(`merge view: ${checks} checks passed`);
// The same highlighting in ordinary diff views (DiffHunks and friends).
{
  const { hunkSpans } = await import("../src/mergeView.ts");
  const spans = hunkSpans([
    { kind: "ctx", text: "a" },
    { kind: "del", text: "const timeout = 30;" },
    { kind: "del", text: "retries(3)" },
    { kind: "add", text: "const timeout = 45;" },
    { kind: "add", text: "completely different text here" },
    { kind: "add", text: "extra" },
  ]);
  assert.deepEqual(spans, [null, { from: 16, to: 18 }, null, { from: 16, to: 18 }, null, null]);
  console.log("  ok  diff views mark changed characters of paired lines, not unrelated ones");
}
