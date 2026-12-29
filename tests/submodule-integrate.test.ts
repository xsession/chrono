// Merging or rebasing the same-named branch in several submodules at once:
// the plan, the preview, and what is left behind in each case (fast-forward,
// merge commit, conflict undone or kept, missing branch, uncommitted changes).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-subint-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
const { integratePlan, integrateBranches } = await import("../server/src/submoduleIntegrate.ts");

const ALLOW = ["-c", "protocol.file.allow=always"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...ALLOW, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
const commit = (dir: string, file: string, text: string, message: string) => { write(dir, file, text); git(dir, "add", file); git(dir, "commit", "-qm", message); };

/** A superproject with five submodules that each carry (or lack) a branch `work`. */
function world(name: string) {
  const base = path.join(temp, name);
  fs.mkdirSync(path.join(base, "remotes"), { recursive: true });
  for (const [sub, main] of [["a", "main"], ["b", "master"], ["c", "main"], ["d", "main"], ["e", "main"]]) {
    const dir = path.join(base, "remotes", sub);
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", main);
    commit(dir, "f.txt", "base\n", "base"); commit(dir, "other.txt", "keep\n", "other");
  }
  const top = path.join(base, "super");
  fs.mkdirSync(top);
  git(top, "init", "-q", "-b", "main");
  for (const sub of "abcde") git(top, "submodule", "add", "-q", path.join(base, "remotes", sub), `subs/${sub}`);
  git(top, "commit", "-qm", "add submodules");
  const at = (sub: string) => path.join(top, "subs", sub);
  // a: only ahead (fast-forward). b: diverged without conflict, main line called master.
  git(at("a"), "switch", "-qc", "work"); commit(at("a"), "f.txt", "base\nw1\n", "w1"); commit(at("a"), "f.txt", "base\nw1\nw2\n", "w2");
  git(at("b"), "switch", "-qc", "work"); commit(at("b"), "f.txt", "base\nw\n", "w"); git(at("b"), "switch", "-q", "master"); commit(at("b"), "other.txt", "keep\nm\n", "m"); git(at("b"), "switch", "-q", "work");
  // c: both sides changed the same line. d: no branch `work`. e: an uncommitted change.
  git(at("c"), "switch", "-qc", "work"); commit(at("c"), "f.txt", "work\n", "w"); git(at("c"), "switch", "-q", "main"); commit(at("c"), "f.txt", "main\n", "m"); git(at("c"), "switch", "-q", "work");
  git(at("e"), "switch", "-qc", "work"); commit(at("e"), "f.txt", "base\nw\n", "w"); write(at("e"), "other.txt", "keep\ndirty\n");
  return { top, at };
}
const targets = ["subs/a", "subs/b", "subs/c", "subs/d", "subs/e"];
const byPath = <T extends { path: string }>(rows: T[]) => Object.fromEntries(rows.map((row) => [row.path.slice(5), row])) as Record<string, T>;
const branch = (dir: string) => git(dir, "branch", "--show-current");
const log = (dir: string) => git(dir, "log", "--format=%s").split("\n");

// ---- 1. Plan and preview ------------------------------------------------------
let { top, at } = world("merge");
const plan = byPath(await integratePlan(top, targets));
ok(plan.a.current === "work" && plan.a.defaultBranch === "main" && plan.a.branches.join() === "main,work", "the plan lists each submodule's branches and where it is");
ok(plan.b.defaultBranch === "master" && plan.d.branches.join() === "main", "a main line called master is found; a submodule without the branch shows that");

let rows = byPath(await integrateBranches(top, { targets, mode: "merge", source: "work", target: "", preview: true }));
ok(rows.a.status === "ok" && /2 commits into main · fast-forward/.test(rows.a.message), `preview: a fast-forward is announced (${rows.a.message})`);
ok(rows.b.status === "ok" && /1 commit into master · merge commit/.test(rows.b.message), "preview: each submodule merges into its own default branch");
ok(rows.c.status === "conflict" && rows.c.conflicts?.join() === "f.txt", "preview: a conflict is predicted, with its files");
ok(rows.d.status === "skipped" && /no branch work/.test(rows.d.message), "preview: a submodule without the branch is skipped");
ok(rows.e.status === "skipped" && /uncommitted/.test(rows.e.message), "preview: uncommitted changes are a reason to skip");
ok(branch(at("a")) === "work" && log(at("a")).length === 4 && git(top, "diff", "--cached", "--name-only") === "", "the preview changes nothing");

// ---- 2. Merge -----------------------------------------------------------------
rows = byPath(await integrateBranches(top, { targets, mode: "merge", source: "work", target: "", record: true }));
ok(rows.a.status === "ok" && branch(at("a")) === "main" && log(at("a"))[0] === "w2", "a is fast-forwarded and left on main");
ok(rows.b.status === "ok" && branch(at("b")) === "master" && /^Merge branch 'work' into master/.test(log(at("b"))[0]), "b gets a merge commit on master");
ok(rows.c.status === "conflict" && /undone/.test(rows.c.message) && branch(at("c")) === "work" && git(at("c"), "status", "--porcelain") === "", "a conflicting merge is undone: c is back on work, clean");
ok(branch(at("e")) === "work" && git(at("e"), "status", "--porcelain").includes("other.txt"), "e keeps its uncommitted change untouched");
const staged = git(top, "diff", "--cached", "--name-only").split("\n");
ok(staged.join() === "subs/a,subs/b", "the new commits of the merged ones are staged in the superproject, on request");
rows = byPath(await integrateBranches(top, { targets, mode: "merge", source: "work", target: "" }));
ok(rows.a.status === "skipped" && /already has all of work/.test(rows.a.message), "merging again finds nothing left to do");

// ---- 3. Rebase, and conflicts left open ---------------------------------------
({ top, at } = world("rebase"));
rows = byPath(await integrateBranches(top, { targets, mode: "rebase", source: "work", target: "", keepConflicts: true }));
ok(rows.a.status === "skipped" && /already on top of main/.test(rows.a.message), "a branch that is already on top needs no rebase");
ok(rows.b.status === "ok" && branch(at("b")) === "work" && log(at("b")).join() === "w,m,other,base", "b's work is replayed on top of master");
ok(rows.c.status === "conflict" && /resolve/.test(rows.c.message) && git(at("c"), "status", "--porcelain").startsWith("UU f.txt"), "with conflicts left open, c stays in its rebase");
rows = byPath(await integrateBranches(top, { targets: ["subs/c"], mode: "rebase", source: "work", target: "" }));
ok(rows.c.status === "skipped" && /rebase is in progress/.test(rows.c.message), "a submodule in the middle of an operation is not touched again");
git(at("c"), "rebase", "--abort");

// ---- 4. A target by name, and bad input ----------------------------------------
rows = byPath(await integrateBranches(top, { targets, mode: "merge", source: "work", target: "master", preview: true }));
ok(rows.b.status === "ok" && rows.a.status === "skipped" && /no branch master/.test(rows.a.message), "a named target applies where that branch exists");
await assert.rejects(integrateBranches(top, { targets, mode: "merge", source: "--force", target: "" }), /invalid source branch/); checks += 1;
await assert.rejects(integrateBranches(top, { targets: ["../elsewhere"], mode: "merge", source: "work", target: "" }), /invalid submodule path/); checks += 1;
console.log("  ok  option-like branch names and paths outside the repository are refused");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`\n${checks} submodule merge/rebase checks passed`);
process.exit(0);
