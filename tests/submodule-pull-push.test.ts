// Pull and Push with several changed submodules at once (two clones of the
// same project). A pull with submodules must leave every submodule on the
// branch it was on whenever nothing is lost, and Push must put detached
// submodules on a branch itself instead of failing, reporting progress.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-pullpush-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
fs.writeFileSync(path.join(temp, ".gitconfig"), "[protocol \"file\"]\n\tallow = always\n");
const { pull, push } = await import("../server/src/gkOps.ts");
const { detachedPlan } = await import("../server/src/submodules.ts");
const { readStream } = await import("../server/src/lib/streams.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const commit = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, "add", file); git(dir, "commit", "-qm", message); };
const branchOf = (dir: string) => { try { return git(dir, "symbolic-ref", "-q", "--short", "HEAD"); } catch { return null; } };

// Remotes: a parent and three submodules.
const names = ["one", "two", "three"];
const remote = (name: string) => {
  const work = path.join(temp, `seed-${name}`);
  fs.mkdirSync(work); git(work, "init", "-q", "-b", "main"); commit(work, "f.txt", `${name}\n`, `${name} 1`);
  const target = path.join(temp, `${name}.git`);
  execFileSync("git", ["clone", "-q", "--bare", work, target]);
  return target;
};
const subRemotes = Object.fromEntries(names.map((name) => [name, remote(name)]));
const parentRemote = remote("parent");
{
  const seed = path.join(temp, "seed-parent-2");
  git(temp, "clone", "-q", parentRemote, seed);
  for (const name of names) git(seed, "submodule", "add", "-q", subRemotes[name], name);
  git(seed, "commit", "-qm", "add submodules"); git(seed, "push", "-q", "origin", "main");
}
const clone = (name: string) => {
  const dir = path.join(temp, name);
  git(temp, "clone", "-q", "--recurse-submodules", parentRemote, dir);
  for (const sub of names) git(path.join(dir, sub), "switch", "-q", "main");
  return dir;
};
const a = clone("a"); // the user
const b = clone("b"); // another machine
const sa = (name: string) => path.join(a, name);

// B pushes a parent commit, so A's push of the parent is rejected.
commit(b, "other.txt", "b\n", "from machine b"); git(b, "push", "-q", "origin", "main");

// A: commits in all three submodules, recorded in the parent; then one more
// commit in "two" that the parent does not record yet.
for (const name of names) commit(sa(name), "f.txt", `${name} from a\n`, `${name} work`);
git(a, "add", ...names); git(a, "commit", "-qm", "bump all three");
commit(sa("two"), "g.txt", "later\n", "two: not recorded yet");

// Push with submodules: every submodule is pushed, the parent is rejected.
await assert.rejects(push(a, { recurseSubmodules: true, streamId: "push1" }), /rejected|fetch first|non-fast-forward/i);
const pushLog = readStream("push1", 0).text;
ok(/\[3\/3\]/.test(pushLog) && /Submodules done in/.test(pushLog), "push streams per-submodule progress ([n/total] lines and a summary)");
for (const name of names) ok(git(sa(name), "rev-list", "--count", "HEAD", "--not", "--remotes") === "0", `${name}: pushed before the parent`);
ok(names.every((name) => branchOf(sa(name)) === "main"), "a failed parent push leaves every submodule on its branch");

// Pull (rebase) with submodules: update checks out what the parent records.
const pulled = await pull(a, "rebase", "pull1", true);
const pullLog = readStream("pull1", 0).text;
ok(names.every((name) => branchOf(sa(name)) === "main"), `after the pull every submodule is on main again (${names.map((name) => `${name}:${branchOf(sa(name)) ?? "detached"}`).join(", ")})`);
ok(git(sa("two"), "log", "-1", "--format=%s") === "two: not recorded yet", "two keeps its commit the parent did not record yet");
ok(/two: back on main, which is 1 commit ahead/.test(pulled.stdout), "the pull says two is back on main ahead of the record");
ok(/Putting \d+ submodule\(s\) back on the branches/.test(pullLog), "the pull streams what it does with the submodules");

// Now the parent push goes through.
git(a, "add", "two"); git(a, "commit", "-qm", "record two");
await push(a, { recurseSubmodules: true });
ok(git(a, "rev-list", "--count", "HEAD", "--not", "--remotes") === "0", "the parent is pushed after the pull");

// A submodule committed on a detached HEAD (on top of main) no longer blocks Push.
git(sa("one"), "switch", "-q", "--detach");
commit(sa("one"), "h.txt", "detached\n", "one: made on a detached HEAD");
git(a, "add", "one"); git(a, "commit", "-qm", "bump one");
ok((await detachedPlan(a)).some((item) => item.path === "one" && item.action === "fast_forward"), "the detached commit can be moved onto main");
const result = await push(a, { recurseSubmodules: true, streamId: "push2" });
ok(branchOf(sa("one")) === "main", "Push put one on main (fast-forward) instead of failing");
ok(git(sa("one"), "rev-list", "--count", "HEAD", "--not", "--remotes") === "0" && git(a, "rev-list", "--count", "HEAD", "--not", "--remotes") === "0", "one and the parent are pushed");
ok(/Putting 1 more detached submodule/.test(readStream("push2", 0).text) && result.exitCode === 0, "the push log says what it fixed");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`\nsubmodule pull/push: ${checks} checks passed`);
