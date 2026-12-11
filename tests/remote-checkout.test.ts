// Checking out a remote branch ("origin/main") when a local branch of that
// name already exists, and checkouts with local changes in the way: they are
// stashed, the checkout runs, and they are popped back on top.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-remote-checkout-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
const { checkoutRemoteBranch, switchBranch } = await import("../server/src/backend.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const commit = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, "add", file); git(dir, "commit", "-qm", message); };
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");

try {
  // upstream with main and feature; a clone of it
  const upstream = path.join(temp, "upstream");
  fs.mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  commit(upstream, "a.txt", "one\ntwo\nthree\n", "first");
  git(upstream, "branch", "feature");
  const clone = path.join(temp, "clone");
  git(temp, "clone", "-q", upstream, clone);

  // 1. no local branch: a new one that tracks the remote one
  let result = await checkoutRemoteBranch(clone, "origin/feature");
  eq([result.branch, result.message, git(clone, "rev-parse", "--abbrev-ref", "feature@{upstream}")], ["feature", null, "origin/feature"], "new local branch created, tracking origin/feature");
  await switchBranch(clone, "main");

  // 2. already on main, up to date (the case from the screenshot), with a change
  fs.writeFileSync(path.join(clone, "a.txt"), "edited\n");
  result = await checkoutRemoteBranch(clone, "origin/main");
  eq([read(clone, "a.txt"), /stash/.test(result.message ?? "")], ["edited\n", false], "nothing to move: the change is left alone, no stash");
  git(clone, "checkout", "--", "a.txt");
  eq(result.branch, "main", "existing local main used instead of 'a branch named main already exists'");
  ok(/already checked out and up to date/.test(result.message ?? ""), "and it says it is already up to date");

  // 3. main behind origin/main, with a local change to the same file: stash, fast-forward, pop
  commit(upstream, "a.txt", "one\ntwo\nthree\nfour\n", "second");
  git(clone, "fetch", "-q", "origin");
  fs.writeFileSync(path.join(clone, "a.txt"), "ONE\ntwo\nthree\n");
  result = await checkoutRemoteBranch(clone, "origin/main");
  eq(git(clone, "rev-parse", "main"), git(clone, "rev-parse", "origin/main"), "main fast-forwarded to origin/main despite the local change");
  eq(read(clone, "a.txt"), "ONE\ntwo\nthree\nfour\n", "the local change is back on top of the new commit");
  ok(/fast-forwarded 1 commit.*stashed and put back on top/.test(result.message ?? ""), `message says both: ${result.message}`);
  eq(git(clone, "stash", "list"), "", "and no stash is left behind");
  git(clone, "checkout", "--", "a.txt");

  // 4. switching to another branch with a change that git switch would refuse
  commit(clone, "a.txt", "main only\n", "main change");
  fs.writeFileSync(path.join(clone, "a.txt"), "main only\nmine\n");
  const switched = await switchBranch(clone, "feature");
  eq(git(clone, "symbolic-ref", "--short", "HEAD"), "feature", "local switch goes through with a change that touches the same file");
  ok(/conflicted/.test(switched.message ?? "") && git(clone, "stash", "list").includes("Chrono autostash"), "a pop that conflicts says so and keeps the changes in the stash");
  git(clone, "reset", "-q", "--hard");
  git(clone, "stash", "drop", "-q");

  // 5. diverged: switch to the local branch, do not move it
  commit(upstream, "b.txt", "upstream\n", "third");
  git(clone, "fetch", "-q", "origin");
  await switchBranch(clone, "main");
  const mainBefore = git(clone, "rev-parse", "main");
  await switchBranch(clone, "feature");
  result = await checkoutRemoteBranch(clone, "origin/main");
  eq([git(clone, "symbolic-ref", "--short", "HEAD"), git(clone, "rev-parse", "main")], ["main", mainBefore], "diverged main is checked out but not moved");
  ok(/diverged \(1 commit ahead, 1 commit behind\)/.test(result.message ?? ""), "and the message says it diverged");

  // 6. a local branch that tracks nothing is used but never moved
  await switchBranch(clone, "feature");
  commit(clone, "c.txt", "feature\n", "feature change");
  await switchBranch(clone, "main");
  git(clone, "branch", "--unset-upstream", "feature");
  const featureBefore = git(clone, "rev-parse", "feature");
  result = await checkoutRemoteBranch(clone, "origin/feature");
  ok(result.branch === "feature" && git(clone, "rev-parse", "feature") === featureBefore && /tracks no remote branch/.test(result.message ?? ""), "a local branch that tracks nothing is checked out and left where it is");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`remote checkout: ${checks} checks passed`);
