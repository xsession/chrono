// Conflict solver: conflicts of merges and rebases in superprojects, three
// submodule levels deep, built with real git. What has one answer is solved
// and keeps both sides' commits; everything else is left alone.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-solver-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), LC_ALL: "C", GIT_EDITOR: "true", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
fs.writeFileSync(path.join(temp, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n`);
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const tryGit = (cwd: string, ...args: string[]) => { try { git(cwd, ...args); return true; } catch { return false; } };
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const commit = (dir: string, file: string, text: string, message = file) => { write(dir, file, text); git(dir, "add", file); git(dir, "commit", "-qm", message); return git(dir, "rev-parse", "HEAD"); };
const head = (dir: string) => git(dir, "rev-parse", "HEAD");
const has = (dir: string, newer: string, older: string) => tryGit(dir, "merge-base", "--is-ancestor", older, newer);
const recorded = (dir: string, sub: string) => git(dir, "ls-files", "-s", sub).split(" ")[1];

const { planConflicts, solveConflicts, solveAndContinue, startSubmoduleMerge } = await import("../server/src/conflictSolver.ts");
const { diagnose, applyFix } = await import("../server/src/fixIt.ts");
const { conflictDetail } = await import("../server/src/conflictCenter.ts");
const { predictConflicts } = await import("../server/src/features.ts");
const { prepareRebasePlan } = await import("../server/src/rebasePlanner.ts");

/** app → mid → low, all checked out on main and pushed. */
let made = 0;
function nested() {
  const base = path.join(temp, `case${made += 1}`); fs.mkdirSync(base);
  const hubs = Object.fromEntries(["low", "mid", "app"].map((name) => { const dir = path.join(base, `${name}.git`); execFileSync("git", ["init", "-q", "--bare", dir]); return [name, dir]; }));
  const seed = (name: string, sub?: [string, string]) => { const dir = path.join(base, `seed-${name}`); git(base, "clone", "-q", hubs[name], dir); write(dir, "a.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n"); git(dir, "add", "."); if (sub) git(dir, "submodule", "add", "-q", `file://${hubs[sub[1]]}`, sub[0]); git(dir, "commit", "-qm", "init"); git(dir, "push", "-q", "-u", "origin", "main"); };
  seed("low"); seed("mid", ["deps/low", "low"]); seed("app", ["ext/mid", "mid"]);
  const app = path.join(base, "app"); git(base, "clone", "-q", "--recurse-submodules", hubs.app, app);
  const mid = path.join(app, "ext/mid"); const low = path.join(mid, "deps/low");
  git(mid, "switch", "-q", "main"); git(low, "switch", "-q", "main");
  return { base, hubs, app, mid, low };
}
/** Two branches of app that moved mid, each made by its own edit. */
function twoSides(repo: ReturnType<typeof nested>, left: () => void, right: () => void) {
  const { app, mid, low } = repo;
  const start = [head(mid), head(low)];
  const side = (name: string, edit: () => void) => {
    git(app, "switch", "-q", "-c", name, "main"); git(low, "switch", "-qC", name, start[1]); git(mid, "switch", "-qC", name, start[0]);
    edit();
    if (git(mid, "status", "--porcelain")) git(mid, "commit", "-qam", `mid ${name}`);
    if (git(app, "status", "--porcelain")) git(app, "commit", "-qam", `app ${name}`);
  };
  side("theirs", right); side("ours", left);
}

const newest = async () => {
  const repo = nested(); const { app, mid } = repo;
  let m1 = "", m2 = "";
  twoSides(repo, () => { m1 = commit(mid, "x.txt", "x\n"); }, () => { m1 = ""; m2 = commit(mid, "y.txt", "y\n"); });
  // theirs is rebuilt on top of ours: it contains ours. Git takes that itself, unless told the ancestor is elsewhere.
  m1 = head(mid); git(mid, "switch", "-q", "theirs"); git(mid, "merge", "-q", "--no-edit", "ours"); m2 = head(mid); git(app, "switch", "-q", "theirs"); git(app, "commit", "-qam", "newer"); git(app, "switch", "-q", "ours");
  git(app, "update-index", "--index-info"); // no input: just a read
  const parent = git(app, "rev-parse", "main:ext/mid");
  execFileSync("git", ["-C", app, "update-index", "--index-info"], { input: `0 ${"0".repeat(40)}\text/mid\n160000 ${parent} 1\text/mid\n160000 ${m1} 2\text/mid\n160000 ${m2} 3\text/mid\n` });
  const [plan] = await planConflicts(app);
  ok(plan.solved && plan.how === "incoming", "one side contains the other: that one");
  await solveConflicts(app); ok(recorded(app, "ext/mid") === m2 && head(mid) === m2, "staged and checked out");
};

const deep = async () => {
  const repo = nested(); const { app, mid, low } = repo;
  twoSides(repo, () => { commit(low, "low-ours.txt", "o\n"); commit(mid, "mid-ours.txt", "o\n"); }, () => { commit(low, "low-theirs.txt", "t\n"); commit(mid, "mid-theirs.txt", "t\n"); });
  const [ourMid, theirMid, ourLow] = [head(mid), git(mid, "rev-parse", "theirs"), head(low)];
  ok(!tryGit(app, "merge", "--no-edit", "theirs"), "git gives up on a submodule both sides moved, two levels deep");
  const refs = git(mid, "for-each-ref"); const [plan] = await planConflicts(app);
  ok(plan.solved && plan.how === "merge" && /after solving deps\/low/.test(plan.reason) && git(mid, "for-each-ref") === refs && head(mid) === ourMid && head(low) === ourLow && git(app, "ls-files", "-u"), "the plan says how, and changes nothing");
  const problems = await diagnose(app, "Merge theirs: git merge failed (exit code 1)");
  ok(problems[0]?.id === "conflicts" && problems[0].fixes[0].id === "solve_conflicts", "Fix-it offers it when the merge fails");
  await applyFix(app, problems[0].fixes[0].id, problems[0].fixes[0].params);
  const merged = recorded(app, "ext/mid");
  ok(!git(app, "ls-files", "-u") && has(mid, merged, ourMid) && has(mid, merged, theirMid) && git(mid, "rev-list", "--parents", "-n1", merged).split(" ").length === 3, "merged inside the submodule, both sides' commits kept");
  ok(git(low, "ls-files").includes("low-ours.txt") && fs.existsSync(path.join(low, "low-theirs.txt")) && recorded(mid, "deps/low") === head(low), "and inside its own submodule too");
  ok(git(mid, "branch", "--show-current") === "ours" && git(low, "branch", "--show-current") === "ours" && !git(app, "status", "--porcelain").includes(" M"), "on the branches they were on, checkouts matching the record");
  git(app, "commit", "-qm", "merged"); git(app, "submodule", "update", "--recursive"); ok(true, "the merge commits, and submodule update agrees");
};

const back = async () => {
  const repo = nested(); const { app, mid } = repo;
  const old = head(mid); const bad = commit(mid, "bad.txt", "b\n"); git(app, "commit", "-qam", "bump");
  git(app, "switch", "-qc", "rollback"); git(mid, "switch", "-qC", "x", old); git(app, "commit", "-qam", "bad.txt breaks the build: back");
  git(app, "switch", "-q", "main"); git(mid, "switch", "-q", "main"); commit(mid, "more.txt", "m\n"); git(app, "commit", "-qam", "bump again");
  ok(!tryGit(app, "merge", "--no-edit", "rollback") && bad, "one side rolled the submodule back");
  const [plan] = await planConflicts(app); const results = await solveConflicts(app);
  ok(!plan.solved && /went back/.test(plan.reason) && !results[0].solved && git(app, "ls-files", "-u"), "a rollback is not undone behind the user's back");
  const detail = await conflictDetail(app, "ext/mid");
  ok(detail.submodule?.wentBack && !/loses nothing/.test(detail.submodule.suggestion) && /Theirs went back/.test(detail.submodule.suggestion), "and the Conflict Center no longer calls the newer one safe");
};

const textual = async () => {
  const repo = nested(); const { app, mid } = repo;
  twoSides(repo, () => { commit(mid, "a.txt", "ours\n"); }, () => { commit(mid, "a.txt", "theirs\n"); });
  const [o, t] = [head(mid), git(mid, "rev-parse", "theirs")]; tryGit(app, "merge", "--no-edit", "theirs");
  const [problem] = await diagnose(app, "Merge: failed (exit code 1)");
  ok(problem.fixes.length === 1 && problem.fixes[0].id === "start_submodule_merge" && head(mid) === o, "files conflict inside: offers to start the merge there");
  write(mid, "a.txt", "not saved\n");
  await assert.rejects(startSubmoduleMerge(app, "ext/mid"), /./); ok(read(mid, "a.txt") === "not saved\n", "uncommitted work in the submodule is not touched"); git(mid, "checkout", "-q", "--", "a.txt");
  await applyFix(app, "start_submodule_merge", problem.fixes[0].params);
  ok(git(mid, "status", "--porcelain").includes("UU a.txt"), "the conflict is open in the submodule");
  ok(!(await planConflicts(app))[0].solved, "nothing is recorded while it is unfinished");
  write(mid, "a.txt", "both\n"); git(mid, "commit", "-qam", "by hand");
  const [result] = await solveConflicts(app);
  ok(result.how === "checked_out" && recorded(app, "ext/mid") === head(mid) && has(mid, head(mid), o) && has(mid, head(mid), t), "once merged there, it is recorded here");
};

const existing = async () => {
  const repo = nested(); const { app, mid, hubs, base } = repo;
  twoSides(repo, () => { commit(mid, "o.txt", "o\n"); }, () => { commit(mid, "t.txt", "t\n"); });
  git(mid, "push", "-q", "origin", "ours", "theirs"); const other = path.join(base, "colleague"); git(base, "clone", "-q", hubs.mid, other); git(other, "switch", "-q", "theirs"); git(other, "merge", "-q", "--no-edit", "origin/ours"); git(other, "push", "-q", "origin", "HEAD:both"); git(mid, "fetch", "-q");
  tryGit(app, "merge", "--no-edit", "theirs"); const [result] = await solveConflicts(app);
  ok(result.how === "existing_merge" && recorded(app, "ext/mid") === head(other), "a merge a colleague already pushed is used, not made twice");
};

const shallowAndMissing = async () => {
  const repo = nested(); const { app, mid, hubs, base } = repo;
  twoSides(repo, () => { commit(mid, "o.txt", "o\n"); commit(mid, "o2.txt", "o\n"); }, () => { commit(mid, "t.txt", "t\n"); commit(mid, "t2.txt", "t\n"); });
  git(mid, "push", "-q", "origin", "ours", "theirs"); git(app, "push", "-q", "--no-recurse-submodules", "origin", "ours", "theirs");
  const fresh = path.join(base, "fresh"); git(base, "clone", "-q", "-b", "ours", hubs.app, fresh); git(fresh, "submodule", "update", "-q", "--init", "--depth", "1");
  const sub = path.join(fresh, "ext/mid"); tryGit(fresh, "-c", "fetch.recurseSubmodules=no", "merge", "--no-edit", "origin/theirs");
  ok(git(sub, "rev-parse", "--is-shallow-repository") === "true" && /first/.test((await planConflicts(fresh))[0].reason), "a shallow submodule without the other commit: the plan says it downloads first");
  const [result] = await solveConflicts(fresh);
  ok(result.solved && result.how === "merge" && fs.existsSync(path.join(sub, "t2.txt")) && fs.existsSync(path.join(sub, "o2.txt")), "fetched, deepened and merged");
  ok(git(sub, "branch", "--show-current").startsWith("chrono/merge-"), "a merge made on a detached HEAD is kept on a branch");
};

const dirtySub = async () => {
  const repo = nested(); const { app, mid } = repo;
  twoSides(repo, () => { commit(mid, "o.txt", "o\n"); }, () => { commit(mid, "t.txt", "t\n"); });
  tryGit(app, "merge", "--no-edit", "theirs"); write(mid, "a.txt", "unsaved\n"); const before = head(mid);
  const [result] = await solveConflicts(app); const merged = recorded(app, "ext/mid");
  ok(result.solved && read(mid, "a.txt") === "unsaved\n" && head(mid) === before && git(mid, "branch", "--contains", merged).includes("chrono/merge-"), "uncommitted work: solved in the record, checkout left alone, merge on a branch");
};

const rebase = async () => {
  const repo = nested(); const { app, mid } = repo;
  const start = head(mid);
  git(app, "switch", "-qc", "feature"); git(mid, "switch", "-qc", "feature");
  const mine = [1, 2, 3, 4].map((n) => { const c = commit(mid, `f${n}.txt`, "f\n"); git(app, "commit", "-qam", `bump ${n}`); return c; });
  git(app, "switch", "-q", "main"); git(mid, "switch", "-qC", "up", start); const theirs = commit(mid, "up.txt", "u\n"); git(app, "commit", "-qam", "upstream bump");
  git(app, "switch", "-q", "feature"); git(mid, "switch", "-q", "feature");
  ok(!tryGit(app, "rebase", "main"), "a rebase where every commit moves the same submodule stops at once");
  const [problem] = await diagnose(app, "Rebase onto main: failed (exit code 1)"); ok(problem.fixes[0].id === "solve_continue", "Fix-it offers to carry on through it");
  const result = await solveAndContinue(app); const now = recorded(app, "ext/mid");
  ok(result.finished && result.solved >= 4 && git(app, "log", "--format=%s", "main..").split("\n").join() === "bump 4,bump 3,bump 2,bump 1", `the whole rebase runs through (${result.solved} conflicts), commit by commit`);
  ok(has(mid, now, theirs) && mine.every((c) => has(mid, now, c)) && git(app, "branch", "--show-current") === "feature" && !git(app, "status", "--porcelain"), "nobody's submodule commit is lost, and everything is clean");
};

const files = async () => {
  const repo = path.join(temp, "files"); fs.mkdirSync(repo); git(repo, "init", "-q"); const body = (n: number, v: string) => Array.from({ length: 20 }, (_, i) => (i === n ? v : `line ${i}`)).join("\n") + "\n";
  const modules = (...names: string[]) => names.map((n) => `[submodule "ext/${n}"]\n\tpath = ext/${n}\n\turl = ../${n}.git\n`).join("");
  write(repo, "eol.c", body(-1, "")); write(repo, "gone.c", "x\ny\n"); write(repo, ".gitmodules", `# keep me\n${modules("a", "b")}`); write(repo, "real.c", "x\n"); write(repo, "url", "x\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "switch", "-qc", "win"); write(repo, "eol.c", body(3, "windows").replaceAll("\n", "\r\n")); write(repo, "gone.c", "x\r\ny\r\n"); write(repo, ".gitmodules", `# keep me\n${modules("a", "b", "win").replace("../a.git", "../fork/a.git")}`); write(repo, "real.c", "win\n"); git(repo, "commit", "-qam", "win");
  git(repo, "switch", "-q", "main"); write(repo, "eol.c", body(15, "linux")); git(repo, "rm", "-q", "gone.c"); write(repo, ".gitmodules", `# keep me\n${modules("a", "b", "lin")}`); write(repo, "real.c", "lin\n"); git(repo, "commit", "-qam", "lin");
  ok(!tryGit(repo, "merge", "win") && git(repo, "diff", "--name-only", "--diff-filter=U").split("\n").length === 4, "line endings, a deleted file, .gitmodules and one real conflict");
  const results = await solveConflicts(repo); const text = read(repo, "eol.c");
  ok(text === body(3, "windows").replace("line 15", "linux").replaceAll("\n", "\r\n"), "only the line endings clashed: both edits kept, with the endings the one side changed to");
  ok(!fs.existsSync(path.join(repo, "gone.c")) && !git(repo, "ls-files", "gone.c"), "a deletion against a change of line endings: deleted");
  const m = read(repo, ".gitmodules"); ok(m.includes("# keep me") && m.includes("ext/win") && m.includes("ext/lin") && m.includes("../fork/a.git") && !m.includes("<<<"), ".gitmodules: submodules added on both sides and a changed URL are all kept");
  ok(results.filter((r) => !r.solved).map((r) => r.path).join() === "real.c" && read(repo, "real.c").includes("<<<<<<<"), "the real conflict is left for the user, markers intact");
  write(repo, "real.c", "both\n"); ok((await solveConflicts(repo))[0].how === "resolved_in_file" && !git(repo, "ls-files", "-u"), "a file resolved in an editor is staged");
  git(repo, "commit", "-qm", "merge");
  // The same conflict again: remembered.
  git(repo, "reset", "-q", "--hard", "HEAD~1"); tryGit(repo, "merge", "win"); const again = await solveConflicts(repo);
  ok(again.every((r) => r.solved) && read(repo, "real.c") === "both\n", "the same conflict a second time is solved the way you solved it"); git(repo, "merge", "--abort");
  // Both sides gave one submodule another URL, or used -merge: hands off.
  git(repo, "switch", "-qc", "u1"); write(repo, ".gitmodules", modules("a").replace("../a", "../one")); write(repo, ".gitattributes", "*.lock -merge\n"); write(repo, "p.lock", "1\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "u1"); git(repo, "switch", "-qc", "u2", "HEAD"); write(repo, ".gitmodules", modules("a").replace("../a", "../two")); write(repo, "p.lock", "2\n"); git(repo, "commit", "-qam", "u2"); git(repo, "switch", "-q", "u1"); write(repo, ".gitmodules", modules("a").replace("../a", "../three")); write(repo, "p.lock", "3\n"); git(repo, "commit", "-qam", "u3"); tryGit(repo, "merge", "u2");
  ok((await planConflicts(repo)).every((r) => !r.solved) && (await planConflicts(repo)).length === 2, "one URL changed twice, and a file git never puts markers in, are not guessed at");
};

const around = async () => {
  const repo = nested(); const { app, mid } = repo;
  twoSides(repo, () => { commit(app, "app.txt", "a\n"); }, () => { commit(mid, "t.txt", "t\n"); });
  git(app, "merge", "-q", "--no-edit", "theirs"); const stale = (await diagnose(app, null)).find((p) => p.id === "stale_checkout");
  ok(stale?.fixes[0].params.subs === "ext/mid", "after a clean merge the submodule still has the old files: the check-up says so");
  await applyFix(app, "sync_checkouts", stale!.fixes[0].params); ok(head(mid) === recorded(app, "ext/mid") && !git(app, "status", "--porcelain"), "and brings it to the recorded commit");
  write(mid, "a.txt", "wip\n"); write(app, "untracked", "u\n"); ok((await prepareRebasePlan(app, "main")).targetCommit, "the rebase planner accepts what git rebase accepts: a changed submodule and untracked files");
  git(mid, "checkout", "-q", "--", "a.txt"); commit(mid, "z.txt", "z\n"); git(app, "add", "ext/mid"); await assert.rejects(prepareRebasePlan(app, "main"), /clean working tree/); ok(true, "but not a staged submodule commit");
  // A change made and taken back: a merge is clean, a rebase is not.
  const plain = path.join(temp, "rehearse"); fs.mkdirSync(plain); git(plain, "init", "-q"); commit(plain, "f", "1\n"); git(plain, "switch", "-qc", "topic"); commit(plain, "f", "2\n", "try"); commit(plain, "f", "1\n", "undo"); commit(plain, "g", "g\n"); git(plain, "switch", "-q", "main"); commit(plain, "f", "3\n"); git(plain, "switch", "-q", "topic");
  const guess = await predictConflicts(plain, "rebase", "main", null); ok(!guess.clean && !guess.approximate && /Commit 1 of 3 .* try/.test(guess.message) && (await predictConflicts(plain, "merge", "main", null)).clean, "a rebase is rehearsed commit by commit: finds the conflict a merge would not have");
};

const stuck = async () => {
  const repo = nested(); const { app, mid, low } = repo;
  // What an interrupted `submodule update` leaves: locks two levels down, detached HEADs, a commit on no branch.
  git(app, "submodule", "update", "-q", "--recursive"); git(mid, "switch", "-q", "--detach"); git(low, "switch", "-q", "--detach"); commit(low, "loose.txt", "l\n"); const loose = head(low);
  const dirs = [mid, low].map((dir) => git(dir, "rev-parse", "--absolute-git-dir")); const old = new Date(Date.now() - 600_000);
  const locks = [path.join(dirs[0], "index.lock"), path.join(dirs[1], "index.lock"), path.join(dirs[1], "refs/heads/main.lock")];
  for (const lock of locks) { fs.writeFileSync(lock, ""); fs.utimesSync(lock, old, old); }
  const fresh = path.join(dirs[1], "config.lock"); fs.writeFileSync(fresh, "");
  let problems = await diagnose(app, null); let lock = problems.find((p) => p.id === "lock")!;
  ok(lock.fixes.length === 1 && lock.fixes[0].params.file.split("\n").sort().join() === [...locks].sort().join(), "locks inside nested submodules are found, a fresh one is not touched");
  const holder = spawn("git", ["-C", low, "hash-object", "--stdin"], { stdio: ["pipe", "ignore", "ignore"] }); await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(applyFix(app, "remove_lock", lock.fixes[0].params), /is running/); ok(locks.every((file) => fs.existsSync(file)), "nothing is removed while a git program works in one of the submodules");
  holder.stdin!.end(); await new Promise((r) => holder.once("exit", r));
  await applyFix(app, "remove_lock", lock.fixes[0].params); ok(!locks.some((file) => fs.existsSync(file)) && fs.existsSync(fresh), "one click removes all the old ones, and only those"); fs.rmSync(fresh);
  problems = await diagnose(app, null); const detached = problems.find((p) => p.id === "detached")!;
  ok(detached.severity === "warning" && /ext\/mid\/deps\/low has commits made there that no branch holds/.test(detached.cause), "detached submodules are reported, the one with work on no branch by name");
  await applyFix(app, "attach_detached", detached.fixes[0].params);
  ok(git(mid, "branch", "--show-current") === "main" && git(low, "branch", "--show-current") === "main" && head(low) === loose && !(await diagnose(app, null)).some((p) => p.id === "detached"), "back on their branches, the loose commit included, no file changed");
};

const quitting = async () => {
  const { gitFinished, runGit } = await import("../server/src/lib/git.ts");
  const dir = path.join(temp, "quit"); fs.mkdirSync(dir); git(dir, "init", "-q"); git(dir, "config", "alias.slow", "!sleep 1; echo done > finished");
  void runGit(dir, ["slow"]); const quiet = await gitFinished(10_000);
  ok(quiet && fs.existsSync(path.join(dir, "finished")), "closing the app waits for a git command that is still running");
  void runGit(dir, ["slow"]); ok(!(await gitFinished(200)), "but not for ever"); await gitFinished(5000);
  const { windowsGitProcesses } = await import("../server/src/fixIt.ts");
  ok(windowsGitProcesses('[{"ProcessId":7,"CommandLine":"git.exe fsmonitor--daemon run --detach"},{"ProcessId":8,"CommandLine":"\\"C:/Program Files/Git/git.exe\\" commit -m x"}]').join() === "git (process 8)" && windowsGitProcesses("").length === 0, "Windows: git's background daemon does not keep a dead lock alive");
};

const cases = { newest, deep, back, textual, existing, shallowAndMissing, dirtySub, rebase, files, around, stuck, quitting };
try {
  const only = process.argv[2];
  for (const [name, run] of Object.entries(cases)) if (!only || only === name) { console.log(name); await run(); }
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
console.log(`conflict solver: ${checks} checks passed`);
