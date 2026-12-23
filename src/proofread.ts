// Turns a proofread text into single corrections to accept or ignore. What a
// model must not touch (code, paths, issue references, trailers, the type of
// a conventional commit) is left out here, whatever the model did with it.
import { diffLines } from "./mergeView.ts";

export type Correction = { start: number; end: number; before: string; after: string; kind: "spelling" | "grammar" | "punctuation" };

type Token = { text: string; start: number; fixed: boolean };

const TRAILER = /^(?:[A-Z][A-Za-z]*(?:-[A-Za-z]+)+|Refs|Fixes|Closes|Resolves|See|Bug|Issue): \S/;
const CONVENTIONAL = /^[a-z]+(?:\([^)\n]*\))?!?: /;
// Digits, separators, camelCase and all-capitals are names, not words.
const NAME = /[\p{N}@#\\/_=<>{}$|~^*+]|[\p{L}\p{N}][.:][\p{L}\p{N}]|\p{Ll}\p{Lu}|^\p{Lu}{2,}$|^--?\p{L}|^\.\p{L}/u;

function tokens(text: string): Token[] {
  const found: Token[] = [];
  let at = 0;
  text.split(/(?<=\n)/).forEach((line, index) => {
    const lineFixed = TRAILER.test(line);
    const prefix = index === 0 ? CONVENTIONAL.exec(line)?.[0].length ?? 0 : 0;
    for (const match of line.matchAll(/`[^`\n]*`|\r?\n|[^\S\n]+|\S+/g)) {
      const start = at + match.index;
      const add = (part: string, offset: number, fixed: boolean) => { if (part) found.push({ text: part, start: start + offset, fixed: fixed || lineFixed || match.index + offset < prefix }); };
      if (/^\s/.test(match[0])) { add(match[0], 0, false); continue; }
      if (match[0].length > 1 && match[0].startsWith("`") && match[0].endsWith("`")) { add(match[0], 0, true); continue; }
      // Punctuation around a word is a token of its own, so that only it is replaced.
      const [, open, word, close] = /^([("'“„«‘¿¡[]*)(.*?)([)"'”“»’\].,;:!?…]*)$/u.exec(match[0]) ?? ["", "", match[0], ""];
      add(open, 0, false);
      add(word, open.length, NAME.test(word));
      add(close, open.length + word.length, false);
    }
    at += line.length;
  });
  return found;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

function kindOf(before: string, after: string): Correction["kind"] {
  const letters = (text: string) => text.replace(/[^\p{L}\p{M}\p{N}]/gu, "");
  if (letters(before) === letters(after) && /\s/.test(before) === /\s/.test(after)) return "punctuation";
  if (!/\s/.test(before + after) && distance(before.toLowerCase(), after.toLowerCase()) <= Math.max(2, before.length / 3)) return "spelling";
  return "grammar";
}

/** The corrections that turn `text` into `corrected`, in order. Null when the
 *  answer is not a correction of the text but a different one. */
export function corrections(text: string, corrected: string): Correction[] | null {
  // Models add and drop blank lines. With as many lines of text on both sides,
  // each is compared with its own and the breaks between them stay.
  const filled = (value: string) => value.split("\n").filter((line) => line.trim());
  const theirs = filled(corrected);
  if (theirs.length === filled(text).length) {
    let line = 0;
    corrected = text.split("\n").map((own) => (own.trim() ? theirs[line++] : own)).join("\n");
  }
  const a = tokens(text);
  const b = tokens(corrected);
  const isWord = (token: Token) => /[\p{L}\p{N}]/u.test(token.text);
  const result: Correction[] = [];
  const kept = new Set<number>();
  const ops = diffLines(a.map((token) => token.text), b.map((token) => token.text));
  let next = 0; // the token of `a` that comes next
  let free = 0; // tokens before this one belong to an earlier correction
  for (let index = 0; index < ops.length;) {
    if (ops[index].kind === "equal") { kept.add(next); next++; index++; continue; }
    let from = next;
    let added = "";
    while (index < ops.length && ops[index].kind !== "equal") {
      const op = ops[index++];
      if (op.kind === "insert") added += b[op.b].text; else next++;
    }
    let to = next;
    if (a.slice(from, to).some((token) => token.fixed)) continue;
    let before = a.slice(from, to).map((token) => token.text).join("");
    const breaks = (value: string) => value.split("\n").length;
    if (breaks(before) !== breaks(added)) continue;
    // Something only added or only removed: show it with a neighbouring word.
    if (!before.trim() || !added.trim()) {
      let first = from;
      while (first > free && !a[first - 1].text.includes("\n")) { first--; if (isWord(a[first])) break; }
      if (first < from && isWord(a[first])) {
        const lead = a.slice(first, from).map((token) => token.text).join("");
        from = first; before = lead + before; added = lead + added;
      } else {
        let last = to;
        while (last < a.length && !a[last].text.includes("\n") && ops[index + last - to]?.kind === "equal") { last++; if (isWord(a[last - 1])) break; }
        const tail = a.slice(to, last).map((token) => token.text).join("");
        to = last; before += tail; added += tail;
        index += last - next; next = last;
      }
    }
    if (from === to || before === added) continue;
    free = to;
    let start = a[from].start;
    // Spaces both have at the ends are not part of the correction.
    while (before.length > 1 && added.length > 1 && /\s/.test(before[0]) && before[0] === added[0]) { before = before.slice(1); added = added.slice(1); start++; }
    while (before.length > 1 && added.length > 1 && /\s$/.test(before) && before.at(-1) === added.at(-1)) { before = before.slice(0, -1); added = added.slice(0, -1); }
    result.push({ start, end: start + before.length, before, after: added, kind: kindOf(before, added) });
  }
  const counts = (token: Token) => isWord(token) && !token.fixed;
  const words = a.filter(counts).length;
  const same = [...kept].filter((index) => counts(a[index])).length;
  return words >= 6 && same < words * 0.4 ? null : result;
}

export function applyCorrections(text: string, list: Correction[]): string {
  return [...list].sort((x, y) => y.start - x.start).reduce((value, item) => value.slice(0, item.start) + item.after + value.slice(item.end), text);
}
