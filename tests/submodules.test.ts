// Submodule project map: a 3-level nested hierarchy with dirty, moved,
// uninitialized and clean submodules, actions on nested paths, superproject
// breadcrumbs, and git notes staying out of the history graph.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { submoduleAction, submoduleBulk, submoduleForeach, submoduleManifest, submoduleTree, superprojectChain } from "../server/src/submodules.ts";
import { cloneRepository, repositoryHistoryPage, repositoryStatus } from "../server/src/backend.ts";
import { pull, push, updateSubmodules } from "../server/src/gkOps.ts";
import { readStream } from "../server/src/lib/streams.ts";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-subs-")));
const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: temp, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
process.env.HOME = temp;
Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always", GIT_CONFIG_NOSYSTEM: "1" });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; };

const upstream = (name: string, subs: Array<[string, string]> = []) => {
  const dir = path.join(temp, `${name}.src`);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const n of [1, 2]) { fs.writeFileSync(path.join(dir, `f${n}.txt`), `${name} ${n}\n`); git(dir, "add", "."); git(dir, "commit", "-qm", `${name} ${n}`); }
  for (const [where, from] of subs) { git(dir, "submodule", "add", "-q", path.join(temp, `${from}.git`), where); git(dir, "commit", "-qm", `add ${where}`); }
  execFileSync("git", ["clone", "-q", "--bare", dir, path.join(temp, `${name}.git`)], { env });
};
upstream("leaf");
upstream("mid", [["lib/leaf", "leaf"]]);
upstream("infra", [["lib/mid", "mid"]]);
upstream("a"); upstream("b"); upstream("c");
upstream("top", [["src/infra", "infra"], ["lib/a", "a"], ["lib/b", "b"], ["lib/c", "c"]]);
const root = path.join(temp, "top");
execFileSync("git", ["clone", "-q", "--recurse-submodules", path.join(temp, "top.git"), root], { env });

fs.appendFileSync(path.join(root, "lib/a/f1.txt"), "dirty\n");
fs.writeFileSync(path.join(root, "src/infra/lib/mid/lib/leaf/new.txt"), "untracked\n");
git(path.join(root, "lib/b"), "checkout", "-q", "HEAD~1");
git(root, "submodule", "deinit", "-q", "-f", "lib/c");

let tree = await submoduleTree(root);
const byPath = new Map(tree.nodes.map((node) => [node.path, node]));
eq(tree.nodes.map((node) => node.path).sort(), ["lib/a", "lib/b", "lib/c", "src/infra", "src/infra/lib/mid", "src/infra/lib/mid/lib/leaf"], "all nested submodules listed");
eq(tree.maxDepth, 3, "three levels");
eq(byPath.get("src/infra/lib/mid/lib/leaf")?.parent, "src/infra/lib/mid", "nested parent");
eq(byPath.get("src/infra/lib/mid/lib/leaf")?.depth, 2, "nested depth");
eq(byPath.get("lib/a")?.changes, 1, "dirty submodule counted");
eq(byPath.get("lib/b")?.state, "drift", "moved submodule detected");
eq(byPath.get("lib/b")?.drift, { ahead: 0, behind: 1 }, "drift is one commit behind the recorded one");
eq(byPath.get("lib/c")?.state, "uninitialized", "deinit'ed submodule is uninitialized");
eq(byPath.get("lib/c")?.url?.endsWith("c.git"), true, "uninitialized url read from .gitmodules");
eq(byPath.get("src/infra/lib/mid/lib/leaf")?.untracked, 1, "untracked file at level 3");
eq(byPath.get("src/infra")?.attentionBelow, 1, "problems bubble up to the top-level parent");
eq(byPath.get("src/infra")?.changes, 0, "parent does not count nested dirt as its own change");
eq(tree.totals, { all: 6, dirty: 2, drift: 1, uninitialized: 1, conflict: 0, detached: 5, outdated: 1 }, "totals (lib/b sits one commit behind main)");

eq((await superprojectChain(path.join(root, "src/infra/lib/mid/lib/leaf"))).map((entry) => entry.name), ["top", "infra", "mid"], "breadcrumb chain outermost first");
eq(await superprojectChain(root), [], "top-level repo has no superproject");

await submoduleAction(root, "init", "lib/c");
await submoduleAction(root, "update", "lib/b");
await submoduleAction(root, "update", "src/infra/lib/mid/lib/leaf");
tree = await submoduleTree(root);
eq(tree.nodes.find((node) => node.path === "lib/c")?.state, "ok", "nested-safe init works");
eq(tree.nodes.find((node) => node.path === "lib/b")?.state, "ok", "update restores the recorded commit");
await assert.rejects(() => submoduleAction(root, "update", "../escape"), /relative/); checks += 1;
await assert.rejects(() => submoduleAction(root, "update", "lib/nope"), /not a submodule/); checks += 1;

// ---- bulk management -------------------------------------------------
// New upstream commit in "a": after a bulk fetch, lib/a reports it is behind its branch.
const aSrc = path.join(temp, "a.src");
fs.writeFileSync(path.join(aSrc, "f3.txt"), "a 3\n"); git(aSrc, "add", "."); git(aSrc, "commit", "-qm", "a 3");
git(aSrc, "push", "-q", path.join(temp, "a.git"), "main");
let bulk = await submoduleBulk(root, "fetch", ["lib/a", "lib/c"]);
eq(bulk.map((item) => item.status), ["ok", "ok"], "bulk fetch");
let node = (await submoduleTree(root)).nodes.find((entry) => entry.path === "lib/a")!;
eq(node.tracking, { branch: "main", behind: 1 }, "pin is one commit behind its tracked branch");
git(path.join(root, "lib/a"), "checkout", "-q", "--", ".");
bulk = await submoduleBulk(root, "update_remote", ["lib/a"]);
eq(bulk[0].status, "ok", "update to remote");
node = (await submoduleTree(root)).nodes.find((entry) => entry.path === "lib/a")!;
eq([node.state, node.tracking?.behind], ["drift", 0], "moved to the branch tip, now differs from the recorded pin");
eq(git(path.join(root, "lib/a"), "symbolic-ref", "--short", "HEAD").trim(), "main", "update to remote leaves lib/a on main, since its new commit is main's tip");
eq(git(path.join(root, "lib/c"), "symbolic-ref", "--short", "HEAD").trim(), "main", "init leaves lib/c on main, since its pin is main's tip");
git(path.join(root, "lib/a"), "checkout", "-q", "--detach");
git(path.join(root, "lib/c"), "checkout", "-q", "--detach");
// Pull (and push) put a detached submodule sitting on a branch tip on that
// branch first; one on a commit that is no branch's tip is skipped.
bulk = await submoduleBulk(root, "pull", ["lib/a"]);
eq([bulk[0].status, git(path.join(root, "lib/a"), "symbolic-ref", "--short", "HEAD").trim()], ["ok", "main"], `pull puts a detached submodule on its branch first (${bulk[0].message})`);
git(path.join(root, "lib/a"), "checkout", "-q", "--detach", "HEAD~1");
eq((await submoduleBulk(root, "pull", ["lib/a"]))[0].status, "skipped", "pull skips a submodule detached on a commit that is no branch's tip");
git(path.join(root, "lib/a"), "checkout", "-q", "--detach", "main");
bulk = await submoduleBulk(root, "attach", ["lib/a", "lib/c"]);
eq(bulk[0].status, "ok", `attach puts lib/a on main (${bulk[0].message})`);
eq(git(path.join(root, "lib/a"), "symbolic-ref", "--short", "HEAD").trim(), "main", "lib/a is on main");
eq(bulk[1].status, "ok", "lib/c's pin is its branch tip, so it attaches too");
git(path.join(root, "lib/b"), "checkout", "-q", "--detach", "HEAD~1");
eq((await submoduleBulk(root, "attach", ["lib/b"]))[0].status, "skipped", "attach never moves a submodule whose commit is not a branch tip");
await submoduleBulk(root, "update", ["lib/b"]);
eq((await submoduleBulk(root, "pull", ["lib/a"]))[0].status, "ok", "pull works once on a branch");
bulk = await submoduleBulk(root, "record", ["lib/a", "lib/c"]);
eq(bulk.map((item) => item.status), ["ok", "skipped"], "record stages only moved pins");
eq(git(root, "diff", "--cached", "--name-only").trim(), "lib/a", "new pointer staged in the superproject");
bulk = await submoduleBulk(root, "fetch", ["src/infra/lib/mid/lib/leaf", "src/infra"]);
eq(bulk.map((item) => item.path), ["src/infra", "src/infra/lib/mid/lib/leaf"], "bulk runs parents before nested submodules");
await assert.rejects(() => submoduleBulk(root, "fetch", ["../x"]), /invalid submodule path/); checks += 1;
await assert.rejects(() => submoduleBulk(root, "fetch", []), /select at least one/); checks += 1;
const runs = await submoduleForeach(root, 'printf "%s|%s" "$sm_path" "$(git rev-parse --abbrev-ref HEAD)"', ["lib/a", "src/infra/lib/mid"]);
eq(runs.map((run) => [run.code, run.stdout]), [[0, "lib/a|main"], [0, "src/infra/lib/mid|HEAD"]], "foreach runs in each submodule with $sm_path");
eq((await submoduleForeach(root, "exit 3", ["lib/a"]))[0].code, 3, "foreach reports exit codes");
const manifest = await submoduleManifest(root);
eq([manifest.submodules.length, manifest.root, manifest.submodules.find((entry) => entry.path === "lib/a")?.branch], [6, root, "main"], "manifest lists every submodule");

// git notes must not appear as an orphan commit in the graph
git(root, "notes", "add", "-m", "a note", "HEAD");
const page = await repositoryHistoryPage(root, 50, null);
eq(page.commits.some((commit) => commit.subject.startsWith("Notes added by")), false, "notes ref excluded from history");

// Status says what changed inside each submodule, not just "modified".
// (lib/a was moved to a newer upstream commit by the bulk update above.)
fs.appendFileSync(path.join(root, "lib/a/f2.txt"), "dirty\n");
git(root, "submodule", "update", "-q", "--", "lib/b");
git(path.join(root, "lib/b"), "checkout", "-q", "HEAD~1");
const status = await repositoryStatus(root);
const statusByPath = new Map(status.map((change) => [change.path, change]));
const subA = statusByPath.get("lib/a")?.submodule;
eq([subA?.newCommits, subA?.changes.map((change) => `${change.indexStatus}${change.worktreeStatus} ${change.path}`)], [true, [" M f2.txt"]], "a dirty submodule lists its changed files and its new commits");
eq(subA?.root, path.join(root, "lib/a"), "submodule changes carry the submodule's checkout path");
const subB = statusByPath.get("lib/b")?.submodule;
eq([subB?.newCommits, subB?.movedBack, subB?.commits.length], [true, true, 0], "a submodule checked out at an older commit is reported as moved back");
const infra = statusByPath.get("src/infra")?.submodule;
const mid = infra?.changes.find((change) => change.path === "lib/mid")?.submodule;
const leaf = mid?.changes.find((change) => change.path === "lib/leaf")?.submodule;
eq(leaf?.changes.map((change) => change.path), ["new.txt"], "nested submodules expand down to the changed file");
fs.writeFileSync(path.join(root, "lib/a/f3.txt"), "three\n");
git(path.join(root, "lib/a"), "add", "f3.txt");
git(path.join(root, "lib/a"), "commit", "-qm", "a: add f3");
const afterCommit = (await repositoryStatus(root)).find((change) => change.path === "lib/a")?.submodule;
eq([afterCommit?.newCommits, afterCommit?.commits[0]?.subject, afterCommit?.changes.map((change) => change.path)], [true, "a: add f3", ["f2.txt"]], "new submodule commits are listed with their subjects");
eq(statusByPath.has("lib/c") ? statusByPath.get("lib/c")?.submodule : undefined, undefined, "an uninitialised submodule has no details");

// ---- recursive pull / push / update ---------------------------------
// lib/a is on main with one unpushed commit ("a: add f3").
const aBare = path.join(temp, "a.git");
bulk = await submoduleBulk(root, "push", ["lib/a", "lib/b"]);
eq(bulk.map((item) => item.status), ["ok", "skipped"], `bulk push pushes branches and skips detached ones (${bulk[0].message})`);
eq(git(aBare, "rev-parse", "main"), git(path.join(root, "lib/a"), "rev-parse", "HEAD"), "submodule commit reached its remote");
eq((await submoduleBulk(root, "push", ["lib/a"]))[0].status, "skipped", "nothing left to push");

const second = path.join(temp, "second");
execFileSync("git", ["clone", "-q", path.join(temp, "top.git"), second], { env });
eq(fs.existsSync(path.join(second, "lib/a/f1.txt")), false, "plain clone leaves submodules empty");

// Local committed and uncommitted submodule work, with a different staged
// pointer in the superproject. The incoming commit will change that pointer.
const kept = path.join(temp, "kept");
execFileSync("git", ["clone", "-q", "--recurse-submodules", path.join(temp, "top.git"), kept], { env });
git(kept, "config", "submodule.recurse", "true");
const keptSubmodule = path.join(kept, "lib/a");
fs.writeFileSync(path.join(keptSubmodule, "local.txt"), "local commit\n");
git(keptSubmodule, "add", "local.txt");
git(keptSubmodule, "commit", "-qm", "local submodule commit");
git(kept, "add", "lib/a");
const stagedPin = git(kept, "rev-parse", ":lib/a");
git(keptSubmodule, "commit", "-q", "--allow-empty", "-m", "additional local submodule commit");
const localSubmoduleHead = git(keptSubmodule, "rev-parse", "HEAD");
fs.appendFileSync(path.join(keptSubmodule, "f1.txt"), "staged edit\n");
git(keptSubmodule, "add", "f1.txt");
fs.appendFileSync(path.join(keptSubmodule, "f1.txt"), "unstaged edit\n");
fs.writeFileSync(path.join(keptSubmodule, "untracked.txt"), "untracked edit\n");
const localSubmoduleStatus = git(keptSubmodule, "status", "--porcelain=v1");
fs.appendFileSync(path.join(kept, "f1.txt"), "conflicting parent edit\n");

// A new submodule commit, recorded in the superproject and pushed in one go.
fs.writeFileSync(path.join(root, "lib/a/f4.txt"), "four\n");
git(path.join(root, "lib/a"), "add", "f4.txt");
git(path.join(root, "lib/a"), "commit", "-qm", "a: add f4");
git(root, "reset", "-q");
fs.appendFileSync(path.join(root, "f1.txt"), "incoming parent edit\n");
git(root, "add", "lib/a", "f1.txt");
git(root, "commit", "-qm", "bump lib/a");
await push(root, { recurseSubmodules: true });
const pinned = git(path.join(root, "lib/a"), "rev-parse", "HEAD");
eq(git(aBare, "rev-parse", "main"), pinned, "push with submodules publishes the submodule commit first");
eq(git(path.join(temp, "top.git"), "rev-parse", "main"), git(root, "rev-parse", "HEAD"), "and then the superproject");

const previousKeptHead = git(kept, "rev-parse", "HEAD");
await assert.rejects(() => pull(kept, "ff-only", null, true), /overwritten by merge:.*lib\/a/);
checks += 1;
await assert.rejects(() => pull(kept, "keep-submodules", "keep-failed", true), /overwritten by merge:.*f1\.txt/);
checks += 1;
eq(git(kept, "rev-parse", "HEAD"), previousKeptHead, "a blocked pull leaves the superproject at its original commit");
eq(git(kept, "rev-parse", ":lib/a"), stagedPin, "failed pull restores the exact staged submodule pointer");
eq(readStream("keep-failed", 0).done, true, "failed pull closes its live output");
git(kept, "restore", "--", "f1.txt");
fs.writeFileSync(path.join(kept, "parent-local.txt"), "staged parent edit\n");
git(kept, "add", "parent-local.txt");

await pull(kept, "keep-submodules", "keep-success", true);
eq(git(kept, "rev-parse", "HEAD"), git(root, "rev-parse", "HEAD"), "keeping submodules fast-forwards the superproject");
eq(git(kept, "rev-parse", "HEAD:lib/a"), pinned, "the fetched commit records the incoming submodule pointer");
eq(git(kept, "rev-parse", ":lib/a"), stagedPin, "the original submodule pointer remains staged");
eq(git(keptSubmodule, "rev-parse", "HEAD"), localSubmoduleHead, "the local detached submodule commit stays checked out");
eq(git(keptSubmodule, "status", "--porcelain=v1"), localSubmoduleStatus, "staged, unstaged and untracked submodule edits remain");
eq(fs.readFileSync(path.join(keptSubmodule, "f1.txt"), "utf8"), "a 1\nstaged edit\nunstaged edit\n", "submodule file contents are preserved");
eq(git(kept, "show", ":parent-local.txt"), "staged parent edit\n", "unrelated staged files remain staged");
eq(readStream("keep-success", 0).exitCode, 0, "successful pull finishes its live output");
await pull(kept, "keep-submodules");
eq(git(kept, "rev-parse", ":lib/a"), stagedPin, "retry with the same upstream leaves the staged submodule pointer in place");

await pull(second, "ff-only", null, true);
eq(git(path.join(second, "lib/a"), "rev-parse", "HEAD"), pinned, "pull with submodules checks out the new pin");
eq(fs.existsSync(path.join(second, "src/infra/lib/mid/lib/leaf/f1.txt")), true, "and initializes nested submodules");

git(second, "submodule", "deinit", "-q", "-f", "--all");
await updateSubmodules(second);
eq(fs.existsSync(path.join(second, "src/infra/lib/mid/lib/leaf/f1.txt")) && fs.existsSync(path.join(second, "lib/c/f1.txt")), true, "update all initializes everything recursively");

// Cloning brings every submodule, nested ones included, unless turned off.
const cloned = path.join(temp, "cloned");
await cloneRepository({ url: path.join(temp, "top.git"), destination: cloned });
eq(fs.existsSync(path.join(cloned, "src/infra/lib/mid/lib/leaf/f1.txt")), true, "clone initializes nested submodules");
const flat = path.join(temp, "flat");
await cloneRepository({ url: path.join(temp, "top.git"), destination: flat, recurseSubmodules: false });
eq(fs.existsSync(path.join(flat, "lib/a/f1.txt")), false, "clone without submodules leaves them empty");

// Bulk Update on a top-level submodule initializes what is nested in it.
bulk = await submoduleBulk(flat, "update", ["src/infra"]);
eq([bulk[0].status, fs.existsSync(path.join(flat, "src/infra/lib/mid/lib/leaf/f1.txt"))], ["ok", true], "bulk update initializes nested submodules");

// Incoming files cannot take over a path while a checkout is kept there.
git(flat, "rm", "-q", "lib/a");
fs.writeFileSync(path.join(flat, "lib/a"), "incoming regular file\n");
git(flat, "add", "lib/a");
git(flat, "commit", "-qm", "Replace lib/a with a file");
git(flat, "push", "-q");
const beforeReplacement = git(kept, "rev-parse", "HEAD");
await assert.rejects(() => pull(kept, "keep-submodules"), /removes or replaces submodules.*lib\/a/);
checks += 1;
eq(git(kept, "rev-parse", "HEAD"), beforeReplacement, "a replacement is refused before advancing the branch");
eq(git(kept, "rev-parse", ":lib/a"), stagedPin, "the blocked replacement keeps the staged pointer");
eq(git(keptSubmodule, "rev-parse", "HEAD"), localSubmoduleHead, "the blocked replacement keeps the checkout");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodules: ${checks} assertions passed`);
