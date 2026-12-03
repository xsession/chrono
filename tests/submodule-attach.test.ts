// After `git submodule update` (which always detaches), submodules whose
// commit is a branch tip go back on that branch: single and bulk updates,
// Update all, pull with submodules, the workflow command and recursive clone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-subattach-")));
const config = { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
Object.assign(process.env, config, { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
const { submoduleAction, submoduleBulk, attachDetachedSubmodules } = await import("../server/src/submodules.ts");
const { pull, updateSubmodules } = await import("../server/src/gkOps.ts");
const { cloneRepository, runWorkflow } = await import("../server/src/backend.ts");

let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const branchOf = (dir: string) => { try { return execFileSync("git", ["-C", dir, "symbolic-ref", "-q", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };

const upstream = (name: string, subs: Array<[string, string]> = []) => {
  const dir = path.join(temp, `${name}.src`);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "f.txt"), `${name}\n`);
  git(dir, "add", "."); git(dir, "commit", "-qm", `${name} 1`);
  for (const [where, from] of subs) { git(dir, "submodule", "add", "-q", path.join(temp, `${from}.git`), where); git(dir, "commit", "-qm", `add ${where}`); }
  execFileSync("git", ["clone", "-q", "--bare", dir, path.join(temp, `${name}.git`)]);
  return dir;
};
upstream("leaf");
upstream("mid", [["lib/leaf", "leaf"]]);
upstream("a"); upstream("b");
upstream("top", [["lib/a", "a"], ["lib/b", "b"], ["lib/mid", "mid"]]);

// Recursive clone: every submodule, nested ones too, on its branch.
const root = path.join(temp, "top");
await cloneRepository({ url: path.join(temp, "top.git"), destination: root, recurseSubmodules: true, lfs: false } as never);
ok(["lib/a", "lib/b", "lib/mid", "lib/mid/lib/leaf"].every((sub) => branchOf(path.join(root, sub)) === "main"), "recursive clone: all submodules on main, nested included");

// The reported case: several submodules handled at once end up detached.
const detachAll = () => { for (const sub of ["lib/a", "lib/b", "lib/mid", "lib/mid/lib/leaf"]) git(path.join(root, sub), "checkout", "-q", "--detach"); };
detachAll();
const results = await submoduleBulk(root, "update", ["lib/a", "lib/b", "lib/mid"]);
ok(results.every((result) => result.status === "ok"), `bulk update succeeded (${results.map((result) => result.message).join(" | ")})`);
ok(["lib/a", "lib/b", "lib/mid", "lib/mid/lib/leaf"].every((sub) => branchOf(path.join(root, sub)) === "main"), "bulk update: every submodule back on main, nested included");
ok(results.find((result) => result.path === "lib/a")?.message.includes("switched to main"), "bulk result says which branch");

detachAll();
const single = await submoduleAction(root, "update", "lib/b");
ok(branchOf(path.join(root, "lib/b")) === "main" && /Back on their branches: lib\/b: switched to main/.test(single), "single update re-attaches and says so");
ok(branchOf(path.join(root, "lib/a")) === null, "single update leaves other submodules alone");

const all = await updateSubmodules(root);
ok(["lib/a", "lib/mid/lib/leaf"].every((sub) => branchOf(path.join(root, sub)) === "main") && /Back on their branches/.test(all.stdout), "Update all re-attaches");

detachAll();
await runWorkflow(root, { operation: "submodule_update", args: [] } as never);
ok(["lib/a", "lib/b", "lib/mid"].every((sub) => branchOf(path.join(root, sub)) === "main"), "workflow submodule update re-attaches");

// Pull with submodules: the superproject moves a submodule to a new tip.
const aSrc = path.join(temp, "a.src");
fs.appendFileSync(path.join(aSrc, "f.txt"), "two\n");
git(aSrc, "commit", "-qam", "a 2"); git(aSrc, "push", "-q", path.join(temp, "a.git"), "main");
const topWork = path.join(temp, "top-work");
execFileSync("git", ["clone", "-q", "--recurse-submodules", path.join(temp, "top.git"), topWork]);
git(path.join(topWork, "lib/a"), "pull", "-q", "origin", "main");
git(topWork, "commit", "-qam", "bump a"); git(topWork, "push", "-q", "origin", "main");
const newTip = git(aSrc, "rev-parse", "HEAD");
await pull(root, "ff-only", null, true);
ok(git(path.join(root, "lib/a"), "rev-parse", "HEAD") === newTip && branchOf(path.join(root, "lib/a")) === "main", "pull with submodules: moved submodule is on main at the new tip (local main fast-forwarded)");

// Only branch tips: a commit no branch points at stays detached, nothing moves.
const subA = path.join(root, "lib/a");
git(subA, "checkout", "-q", "--detach", "HEAD~1");
const before = git(subA, "rev-parse", "HEAD");
await attachDetachedSubmodules(root, ["lib/a"]);
ok(branchOf(subA) === null && git(subA, "rev-parse", "HEAD") === before, "a commit that is no branch tip stays detached and unmoved");

// A diverged local branch is not moved.
git(subA, "switch", "-q", "main");
git(subA, "reset", "-q", "--hard", "HEAD~1");
fs.writeFileSync(path.join(subA, "local.txt"), "mine\n");
git(subA, "add", "."); git(subA, "commit", "-qm", "local work");
const localWork = git(subA, "rev-parse", "HEAD");
git(subA, "checkout", "-q", "--detach", newTip);
await attachDetachedSubmodules(root, ["lib/a"]);
ok(git(subA, "rev-parse", "refs/heads/main") === localWork, "a diverged local branch keeps its commits");

// A remote-only branch whose tip is HEAD: a local branch is created for it.
const bSrc = path.join(temp, "b.src");
git(bSrc, "switch", "-q", "-c", "feature");
fs.writeFileSync(path.join(bSrc, "feat.txt"), "f\n");
git(bSrc, "add", "."); git(bSrc, "commit", "-qm", "feature");
git(bSrc, "push", "-q", path.join(temp, "b.git"), "feature");
const subB = path.join(root, "lib/b");
git(subB, "fetch", "-q", "origin");
git(subB, "checkout", "-q", "--detach", "origin/feature");
const attached = await attachDetachedSubmodules(root, ["lib/b"]);
ok(branchOf(subB) === "feature" && git(subB, "rev-parse", "--abbrev-ref", "feature@{upstream}") === "origin/feature" && attached.some((line) => /created feature tracking origin\/feature/.test(line)), "a remote branch tip gets a local tracking branch");
ok(git(subB, "rev-parse", "refs/heads/main") === git(subB, "rev-parse", "refs/remotes/origin/main"), "the tracked branch (main) is not fast-forwarded onto another branch's commit");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule attach: ${checks} checks passed`);
