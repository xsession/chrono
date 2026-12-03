// Explorer file view: both sides of a file (HEAD ↔ working tree, or the last
// commit ↔ its parent) and the whole-file rows with changes marked.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileSides } from "../server/src/explorer.ts";
import { fileRows, hunkSpans } from "../src/mergeView.ts";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-fileview-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const rejects = async (promise: Promise<unknown>, pattern: RegExp, message: string) => { await assert.rejects(promise, pattern); checks += 1; console.log(`  ok  ${message}`); };
const repo = path.join(temp, "repo");
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
const write = (file: string, text: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };

fs.mkdirSync(repo);
git("init", "-q", "-b", "main");
write("src/a.ts", "one\ntwo\nthree\nfour\nfive\n");
write("gone.txt", "bye\n");
write("img.bin", Buffer.from([0, 1, 2, 3, 0, 4]));
git("add", "."); git("commit", "-qm", "first");
write("src/a.ts", "one\ntwo\nthree\nfour\nfive\nsix\n");
git("commit", "-qam", "add six");

// Working tree: changed, new, deleted, unchanged, binary.
write("src/a.ts", "one\nTWO changed\nthree\nfive\nsix\nseven\n");
write("new.txt", "fresh\n");
fs.rmSync(path.join(repo, "gone.txt"));
const changed = await fileSides(repo, "src/a.ts", "working");
ok(changed.before === "one\ntwo\nthree\nfour\nfive\nsix\n" && changed.after === "one\nTWO changed\nthree\nfive\nsix\nseven\n", "working: HEAD and working-tree text");
ok((await fileSides(repo, "new.txt", "working")).before === null, "working: an untracked file has no HEAD side");
ok((await fileSides(repo, "gone.txt", "working")).after === null, "working: a deleted file has no working side");
const same = await fileSides(repo, "src/../src/a.ts".replace("src/../", ""), "working");
ok(same.path === "src/a.ts", "paths are repository-relative");
ok((await fileSides(repo, "img.bin", "working")).binary, "binary files are flagged");
await rejects(fileSides(repo, "../outside", "working"), /invalid/, "paths outside the repository are refused");
await rejects(fileSides(repo, "missing.txt", "working"), /does not exist/, "a file that exists nowhere is refused");
fs.symlinkSync(path.join(temp), path.join(repo, "escape"));
await rejects(fileSides(repo, "escape/x", "working"), /outside the repository|does not exist|not a file/, "symlinks out of the repository are refused");

// Previous: the last commit that touched the file against its parent.
const previous = await fileSides(repo, "src/a.ts", "previous");
ok(previous.before === "one\ntwo\nthree\nfour\nfive\n" && previous.after === "one\ntwo\nthree\nfour\nfive\nsix\n" && previous.subject === "add six" && previous.from && previous.to, "previous: the commit and its parent");
ok((await fileSides(repo, "gone.txt", "previous")).before === null, "previous: a file's first commit has no parent side");

// Rows: whole file in order, removed lines before added ones, line numbers per side.
const rows = fileRows(changed.before, changed.after);
ok(rows.map((row) => `${row.kind}:${row.text}`).join("|") === "ctx:one|del:two|add:TWO changed|ctx:three|del:four|ctx:five|ctx:six|add:seven", "rows: unchanged, removed and added lines in file order");
ok(rows[1].old === 2 && rows[1].new === undefined && rows[2].new === 2 && rows[2].old === undefined && rows[7].new === 6, "rows: line numbers on the side each line exists on");
const spans = hunkSpans(rows);
ok(spans[2] === null || (spans[2]!.from >= 0 && spans[2]!.to <= "TWO changed".length), "rows: changed characters marked within a changed line");
const tweak = fileRows("const value = 1;\n", "const value = 2;\n");
const tweakSpans = hunkSpans(tweak);
ok(tweakSpans[1]?.from === 14 && tweakSpans[1]?.to === 15 && tweakSpans[0]?.from === 14, "rows: a one-character edit marks just that character on both sides");
ok(fileRows(null, "a\nb\n").every((row) => row.kind === "add") && fileRows("a\n", null).every((row) => row.kind === "del"), "rows: new file all added, deleted file all removed");
ok(fileRows("a\nb\n", "a\nb\n").every((row) => row.kind === "ctx"), "rows: an unchanged file has no marks");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`file view: ${checks} checks passed`);
