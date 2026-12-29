// Issue #20: line diffs for the merge center.
import assert from "node:assert/strict";
import { parseConflictBlocks, replaceConflictBlock } from "../src/conflictMarkers.ts";
import { pickLine, lineSigns, pairLines, linkChunks, mapLine, spliceLines, conflictPlaces, emptyHistory, recordChange, stepHistory, pickRows, pickedText, baseMarks, changedSpan, diffLines, resultOrigins, sideMarks, splitLines } from "../src/mergeView.ts";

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

// Where a conflict sits in each of the three versions, so every pane can show it.
{
  const b = splitLines("a\nb\nc\nd\ne\nf\ng\n");
  const ours = splitLines("a\nB1\nB2\nc\nd\ne\ng\n");        // changed b into two lines, deleted f
  const theirs = splitLines("top\na\nb-theirs\nc\nd\ne\nF\ng\n"); // added a line on top, changed b and f
  const merged = splitLines("top\na\n<<<<<<< ours\nB1\nB2\n=======\nb-theirs\n>>>>>>> theirs\nc\nd\ne\n<<<<<<< ours\n=======\nF\n>>>>>>> theirs\ng\n");
  const places = conflictPlaces(b, ours, theirs, merged);
  eq(places.length, 2, "both conflicts of the text are found");
  eq(places[0], { result: { from: 2, to: 8 }, base: { from: 1, to: 2 }, current: { from: 1, to: 3 }, incoming: { from: 2, to: 3 } }, "a conflict's lines in the result, the base, yours and theirs");
  eq(places[1].current, { from: 6, to: 6 }, "a side that deleted the lines gets the place they were at");
  eq([places[1].base, places[1].incoming], [{ from: 5, to: 6 }, { from: 6, to: 7 }], "and the other versions their one line");
  eq(conflictPlaces(b, ours, theirs, splitLines("a\nb\n")), [], "a text without conflicts has no places");
  eq(conflictPlaces(b, ours, theirs, splitLines("a\n<<<<<<< ours\nx\n")), [], "an unfinished marker is not a conflict");
}

// Undo history: commands are one step each, quick typing is one step in all.
{
  const history = emptyHistory();
  recordChange(history, "v0", false, 1000);            // a command: v0 -> v1
  recordChange(history, "v1", true, 2000);             // typing starts: v1 -> v1a
  recordChange(history, "v1a", true, 2300);            // still typing: v1a -> v1ab
  recordChange(history, "v1ab", true, 5000);           // typing after a pause: v1ab -> v2
  eq(history.past, ["v0", "v1", "v1ab"], "typing without a pause is one undo step");
  eq(stepHistory(history, "v2", "undo"), "v1ab", "undo goes one step back");
  eq(stepHistory(history, "v1ab", "undo"), "v1", "and back over the whole typing run");
  eq(stepHistory(history, "v1", "redo"), "v1ab", "redo goes forward again");
  recordChange(history, "v1ab", false, 9000);
  eq(stepHistory(history, "x", "redo"), null, "a new change drops what could be redone");
  eq(stepHistory(emptyHistory(), "x", "undo"), null, "nothing to undo at the start");
}

// Side by side: a side lined up with the result, chunk by chunk.
{
  const ours = splitLines("a\nB1\nB2\nc\nd\ne\ng\n");
  const theirs = splitLines("top\na\nb-theirs\nc\nd\ne\nF\ng\n");
  const merged = splitLines("top\na\n<<<<<<< ours\nB1\nB2\n=======\nb-theirs\n>>>>>>> theirs\nc\nd\ne\n<<<<<<< ours\n=======\nF\n>>>>>>> theirs\ng\n");
  const left = linkChunks(ours, merged);
  eq(left, [
    { side: { from: 0, to: 0 }, result: { from: 0, to: 1 }, conflicts: [] },
    { side: { from: 1, to: 3 }, result: { from: 2, to: 8 }, conflicts: [0] },
    { side: { from: 6, to: 6 }, result: { from: 11, to: 15 }, conflicts: [1] },
  ], "yours next to the result: theirs' added line, then both conflicts with their marker blocks whole");
  const right = linkChunks(theirs, merged);
  eq(right.map((chunk) => [chunk.side, chunk.conflicts]), [[{ from: 2, to: 3 }, [0]], [{ from: 6, to: 7 }, [1]]], "theirs next to the result: only the conflicts differ");
  // A side's own lines repeated inside the block do not pair with it.
  eq(linkChunks(["x", "y"], splitLines("<<<<<<< a\nx\ny\n=======\nz\n>>>>>>> b\n")), [{ side: { from: 0, to: 2 }, result: { from: 0, to: 6 }, conflicts: [0] }], "a block is one unit");
  // Resolved: taking yours leaves a difference on theirs' side only.
  const taken = splitLines("top\na\nB1\nB2\nc\nd\ne\ng\n");
  eq(linkChunks(ours, taken), [{ side: { from: 0, to: 0 }, result: { from: 0, to: 1 }, conflicts: [] }], "after taking yours, yours differs only where theirs added a line");
  eq(linkChunks(theirs, taken).map((chunk) => chunk.result), [{ from: 2, to: 4 }, { from: 7, to: 7 }], "and theirs differs where yours was taken");
  eq(linkChunks(ours, ours), [], "equal texts have no chunks");
  // Scrolling: lines map across chunks of unequal size.
  eq([mapLine(left, 0, "result"), mapLine(left, 1, "result"), mapLine(left, 2, "result"), mapLine(left, 3, "result"), mapLine(left, 6, "result")], [1, 2, 5, 8, 15], "a line of yours to the line of the result next to it");
  eq([mapLine(left, 0, "side"), mapLine(left, 1, "side"), mapLine(left, 5, "side"), mapLine(left, 8, "side"), mapLine(left, 15, "side")], [0, 0, 2, 3, 6], "and back");
  eq(mapLine([], 7, "result"), 7, "without chunks a line maps to itself");
}

// Pushing a chunk of a side into the result.
{
  const text = "a\nb\nc\n";
  eq(spliceLines(text, { from: 1, to: 2 }, ["X", "Y"], "replace"), "a\nX\nY\nc\n", "replace lines of the result with the side's");
  eq(spliceLines(text, { from: 1, to: 2 }, ["X"], "add"), "a\nb\nX\nc\n", "add the side's lines below");
  eq(spliceLines(text, { from: 1, to: 2 }, [], "replace"), "a\nc\n", "an empty side removes the lines");
  eq(spliceLines(text, { from: 3, to: 3 }, ["Z"], "replace"), "a\nb\nc\nZ\n", "insert at the end");
  eq(spliceLines(text, { from: 0, to: 0 }, ["Z"], "replace"), "Z\na\nb\nc\n", "insert at the start");
  eq(spliceLines("a\r\nb\r\n", { from: 1, to: 2 }, ["X"], "replace"), "a\r\nX\r\n", "Windows line endings are kept");
  eq(spliceLines("a\nb", { from: 1, to: 2 }, ["X"], "replace"), "a\nX", "a file without a final newline stays that way");
  eq(spliceLines("a\nb", { from: 2, to: 2 }, ["X"], "add"), "a\nb\nX", "adding after a last line without newline");
  eq(spliceLines("", { from: 0, to: 0 }, ["X"], "replace"), "X\n", "into an empty text");
}

// Line by line: which lines of a side can be added to the result, which taken out.
{
  const ours = splitLines("a\nA1\nA2\nz\n");
  const theirs = splitLines("a\nB1\nz\n");
  const signsFor = (text: string) => {
    const result = splitLines(text);
    const left = linkChunks(ours, result);
    const right = linkChunks(theirs, result);
    return [lineSigns(ours.length, left, pairLines(ours, result), right, result.length), lineSigns(theirs.length, right, pairLines(theirs, result), left, result.length)];
  };
  eq(signsFor("a\n<<<<<<< o\nA1\nA2\n=======\nB1\n>>>>>>> t\nz\n"), [["none", "add", "add", "none"], ["none", "add", "none"]], "in an open conflict every line of both sides can be added");
  eq(signsFor("a\nA2\nz\n"), [["none", "add", "remove", "none"], ["none", "add", "none"]], "a line that was added can be taken out again; the rest can still be added");
  eq(signsFor("a\nA1\nA2\nB1\nz\n"), [["none", "remove", "remove", "none"], ["none", "remove", "none"]], "with both sides in, every line can be taken out");
  eq(signsFor("a\nz\n"), [["none", "add", "add", "none"], ["none", "add", "none"]], "with nothing in, every line can be added");
  eq([...pairLines(ours, splitLines("a\n<<<<<<< o\nA1\nA2\n=======\nB1\n>>>>>>> t\nz\n"))], [0, -1, -1, 7], "lines inside a conflict block pair with nothing");
}

// Clicking the signs: building a resolution line by line.
{
  const ours = splitLines("a\nA1\nA2\nz\n");
  const theirs = splitLines("a\nB1\nB2\nz\n");
  const click = (text: string, where: "left" | "right", line: number) => {
    const side = where === "left" ? ours : theirs;
    const result = splitLines(text);
    const mine = linkChunks(side, result);
    const pairs = pairLines(side, result);
    const sign = lineSigns(side.length, mine, pairs, linkChunks(where === "left" ? theirs : ours, result), result.length)[line];
    return pickLine(text, side, line, where, mine, pairs, sign);
  };
  let text = "a\n<<<<<<< o\nA1\nA2\n=======\nB1\nB2\n>>>>>>> t\nz\n";
  text = click(text, "right", 2);
  eq(text, "a\nB2\nz\n", "the first line added settles the conflict with that line alone");
  text = click(text, "left", 2);
  eq(text, "a\nA2\nB2\nz\n", "a line of yours goes above theirs");
  text = click(text, "left", 1);
  eq(text, "a\nA1\nA2\nB2\nz\n", "yours keep their own order, whatever order they were clicked in");
  text = click(text, "right", 1);
  eq(text, "a\nA1\nA2\nB1\nB2\nz\n", "and so do theirs");
  text = click(text, "left", 1);
  eq(text, "a\nA2\nB1\nB2\nz\n", "a minus takes the line out again");
  eq(click(text, "left", 0), text, "a line both sides share has no sign: nothing happens");
  eq(click("a\r\n<<<<<<< o\r\nA1\r\n=======\r\nB1\r\n>>>>>>> t\r\nz\r\n", "left", 1), "a\r\nA1\r\nz\r\n", "Windows line endings are kept");
}

}
