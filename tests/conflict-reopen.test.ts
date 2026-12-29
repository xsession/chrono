// The merge center's safety net: the list of files already resolved, taking a
// resolution back (the conflict returns with Git's markers), and the commits
// of each side that changed a conflicted file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-reopen-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
const { repositoryConflicts, resolveConflict, resolvedConflicts, reopenConflict, conflictHistory, conflictDetail, parseSuggestion, suggestResolution } = await import("../server/src/conflictCenter.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const tryGit = (cwd: string, ...args: string[]) => { try { git(cwd, ...args); return true; } catch { return false; } };
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const commit = (dir: string, message: string) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", message); };

/** main and feature both changed a.txt and b.txt; main deleted gone.txt that feature changed. */
function world(name: string) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, "a.txt", "one\ntwo\nthree\n"); write(dir, "b.txt", "x\n"); write(dir, "gone.txt", "old\n"); write(dir, "calm.txt", "calm\n");
  commit(dir, "base");
  git(dir, "checkout", "-qb", "feature");
  write(dir, "a.txt", "one\ntwo feature\nthree\n"); commit(dir, "feature: a first");
  write(dir, "a.txt", "one\ntwo feature again\nthree\n"); write(dir, "b.txt", "x feature\n"); write(dir, "gone.txt", "old, changed\n"); commit(dir, "feature: a second, b, gone");
  write(dir, "calm.txt", "calm feature\n"); commit(dir, "feature: calm only");
  git(dir, "checkout", "-q", "main");
  write(dir, "a.txt", "one\ntwo main\nthree\n"); write(dir, "b.txt", "x main\n"); fs.rmSync(path.join(dir, "gone.txt")); commit(dir, "main: a, b, gone deleted");
  return dir;
}

// --- a merge ---
const merge = world("merge");
eq(await resolvedConflicts(merge), [], "nothing is listed as resolved when no operation is going on");
ok(!tryGit(merge, "merge", "feature"), "the merge stops with conflicts");
const paths = async (dir: string) => (await repositoryConflicts(dir)).map((item) => item.path).sort();
eq(await paths(merge), ["a.txt", "b.txt", "gone.txt"], "three files are in conflict");
eq(await resolvedConflicts(merge), [], "and none is resolved yet");

const why = await conflictHistory(merge, "a.txt");
eq([why.currentCount, why.incomingCount], [1, 2], "the file was changed by one commit of ours and two of theirs");
eq(why.current.map((item) => item.subject), ["main: a, b, gone deleted"], "ours is named");
eq(why.incoming.map((item) => item.subject), ["feature: a second, b, gone", "feature: a first"], "theirs are named, newest first, without the commit that left the file alone");

await resolveConflict(merge, { file: "a.txt", strategy: "incoming" });
eq(await paths(merge), ["b.txt", "gone.txt"], "taking theirs for a.txt resolves it");
eq(await resolvedConflicts(merge), ["a.txt"], "and it is listed as resolved");
eq(read(merge, "a.txt"), "one\ntwo feature again\nthree\n", "with their text in the file");

await reopenConflict(merge, "a.txt");
eq(await paths(merge), ["a.txt", "b.txt", "gone.txt"], "reopening brings the conflict back");
eq(await resolvedConflicts(merge), [], "and takes it off the resolved list");
ok(/^<<<<<<< /m.test(read(merge, "a.txt")) && read(merge, "a.txt").includes("two main") && read(merge, "a.txt").includes("two feature again"), "the file has Git's markers with both sides again");

// Start over: a half-edited file that is still in conflict.
write(merge, "b.txt", "a mess I typed\n");
await reopenConflict(merge, "b.txt");
ok(/^<<<<<<< /m.test(read(merge, "b.txt")) && read(merge, "b.txt").includes("x main") && read(merge, "b.txt").includes("x feature"), "starting over replaces a half-edited file with Git's markers");
eq((await conflictDetail(merge, "b.txt")).workingText, read(merge, "b.txt"), "and that is what the center shows");

// A file one side deleted: resolved as deleted, then brought back.
await resolveConflict(merge, { file: "gone.txt", strategy: "current" });
ok(!fs.existsSync(path.join(merge, "gone.txt")), "accepting our deletion removes the file");
eq(await resolvedConflicts(merge), ["gone.txt"], "and lists it as resolved");
await reopenConflict(merge, "gone.txt");
eq(await paths(merge), ["a.txt", "b.txt", "gone.txt"], "a deleted file's conflict can be reopened too");

await assert.rejects(() => reopenConflict(merge, "calm.txt"), /no conflict to bring back/, "a file that never conflicted cannot be reopened");
checks += 1; console.log("  ok  a file that never conflicted cannot be reopened");
await assert.rejects(() => reopenConflict(merge, "../outside.txt"), /not a safe/, "a path outside the repository is refused");
checks += 1; console.log("  ok  a path outside the repository is refused");

// After the commit Git has dropped the kept versions.
for (const file of ["a.txt", "b.txt"]) await resolveConflict(merge, { file, strategy: "current" });
await resolveConflict(merge, { file: "gone.txt", strategy: "current" });
eq((await resolvedConflicts(merge)).length, 3, "all three are listed as resolved before the commit");
git(merge, "commit", "-qm", "merged");
eq(await resolvedConflicts(merge), [], "after the commit nothing is listed any more");

// --- a rebase ---
const rebase = world("rebase");
git(rebase, "checkout", "-q", "feature");
ok(!tryGit(rebase, "rebase", "main"), "the rebase stops with conflicts");
ok((await paths(rebase)).includes("a.txt"), "a.txt is in conflict");
const rebaseWhy = await conflictHistory(rebase, "a.txt");
eq(rebaseWhy.incoming.map((item) => item.subject), ["feature: a first"], "in a rebase, theirs is the commit being replayed");
eq(rebaseWhy.current.map((item) => item.subject), ["main: a, b, gone deleted"], "and ours the commits it is replayed onto");
await resolveConflict(rebase, { file: "a.txt", strategy: "merged", content: "one\ntwo both\nthree\n" });
eq(await resolvedConflicts(rebase), ["a.txt"], "a file resolved by hand is listed");
await reopenConflict(rebase, "a.txt");
ok(/^<<<<<<< /m.test(read(rebase, "a.txt")), "and can be reopened during a rebase as well");

// --- reading the AI assistant's suggestion ---
eq(parseSuggestion("CONFIDENCE: high\nEXPLANATION: Yours adds an offset, theirs a factor.\nBoth are kept.\nRESOLUTION:\n```ts\n  return (10 + offset) * factor;\n```\n"),
  { resolution: "  return (10 + offset) * factor;\n", explanation: "Yours adds an offset, theirs a factor. Both are kept.", confidence: "high" }, "a full answer: lines with their indentation, explanation on one line, confidence");
eq(parseSuggestion("Confidence: Medium\nExplanation: x\nResolution:\na\nb\n")?.resolution, "a\nb\n", "lines without a code fence are taken too");
eq(parseSuggestion("EXPLANATION: x\nRESOLUTION:\n```\na\n```\nHope this helps!")?.confidence, "low", "no stated confidence counts as low, and chatter after the lines is dropped");
eq(parseSuggestion("CONFIDENCE: certain\nRESOLUTION:\n```\na\n```")?.confidence, "low", "an unknown confidence counts as low");
eq(parseSuggestion("CONFIDENCE: low\nEXPLANATION: both removed\nRESOLUTION:\n```\n```\n")?.resolution, "", "an empty resolution removes both sides' lines");
eq(parseSuggestion("I think you should keep yours."), null, "an answer without a resolution is not used");
eq(parseSuggestion("CONFIDENCE: high\nRESOLUTION:\n```\n<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n```"), null, "an answer that still has conflict markers is not used");
await assert.rejects(() => suggestResolution(temp, "big.txt", { current: "x".repeat(20_000), incoming: "y".repeat(5_000) }), /too large for a suggestion/); checks += 1; console.log("  ok  a very large conflict is not sent to the assistant");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`conflict reopen: ${checks} checks passed`);
