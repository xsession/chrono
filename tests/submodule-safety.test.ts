// Submodule handling: adding one, the working-tree status every view shares,
// and the cases where work inside a submodule could be lost or mangled
// (detached commits before an update, conflicts and merges under way when
// staging or committing from the parent, discard on a submodule row).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-subsafe-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
const { addSubmodule, submoduleAction, submoduleBulk, submoduleTree, keepDetachedWork } = await import("../server/src/submodules.ts");
const { stagePathsNested, unstagePathsNested, commitSubmodules, NestedCommitError } = await import("../server/src/nestedCommit.ts");
const { repositoryStatus, repositorySummary } = await import("../server/src/backend.ts");
const { discard } = await import("../server/src/gkOps.ts");
const { parseStatusV2 } = await import("../server/src/lib/git.ts");
const { repositoryOperationState } = await import("../server/src/operationState.ts");

const ALLOW = ["-c", "protocol.file.allow=always"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...ALLOW, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const rejects = async (promise: Promise<unknown>, pattern: RegExp, message: string) => { await assert.rejects(promise, pattern); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const commit = (dir: string, file: string, text: string, message: string) => { write(dir, file, text); git(dir, "add", file); git(dir, "commit", "-qm", message); };
const repo = (name: string) => { const dir = path.join(temp, name); fs.mkdirSync(dir); git(dir, "init", "-q", "-b", "main"); commit(dir, "f.txt", `${name}\n`, `${name} 1`); return dir; };
const bare = (dir: string) => { const target = `${dir}.git`; execFileSync("git", ["clone", "-q", "--bare", dir, target]); return target; };

// ---- 1. Adding a submodule --------------------------------------------------
const leafGit = bare(repo("leaf"));
const mid = repo("mid");
git(mid, "submodule", "add", "-q", leafGit, "deps/leaf"); git(mid, "commit", "-qm", "add leaf");
git(mid, "branch", "stable");
const midGit = bare(mid);
const app = repo("app");

let message = await addSubmodule(app, { url: midGit, path: "libs/mid" });
ok(/Added submodule libs\/mid at [0-9a-f]{8} on main, with 1 nested submodule/.test(message), `a local repository is added, nested submodules included (${message})`);
ok(fs.existsSync(path.join(app, "libs/mid/deps/leaf/f.txt")), "the nested submodule is checked out too");
ok(git(app, "diff", "--cached", "--name-only").split("\n").sort().join() === ".gitmodules,libs/mid", "the gitlink and .gitmodules are staged, nothing is committed");
git(app, "commit", "-qm", "add mid");
message = await addSubmodule(app, { url: leafGit, path: "", branch: "main" });
ok(/Added submodule leaf /.test(message) && git(app, "config", "-f", ".gitmodules", "--get", "submodule.leaf.branch") === "main", "the folder defaults to the repository's name; the branch is recorded");
git(app, "commit", "-qm", "add leaf");
await rejects(addSubmodule(app, { url: leafGit, path: "libs/mid" }), /already a submodule/, "an existing submodule path is refused");
await rejects(addSubmodule(app, { url: leafGit, path: "libs/mid/extra" }), /inside the submodule libs\/mid/, "a path inside another submodule is refused, with where to add it");
await rejects(addSubmodule(app, { url: leafGit, path: "../outside" }), /inside this repository/, "a path outside the repository is refused");
await rejects(addSubmodule(app, { url: leafGit, path: "x", branch: "bad name" }), /not a valid branch/, "an invalid branch name is refused");
await rejects(addSubmodule(app, { url: path.join(temp, "missing.git"), path: "nope" }), /./, "a repository that does not exist fails with git's error");
ok(!fs.existsSync(path.join(app, "nope", ".git")) && git(app, "status", "--short") === "", "a failed add leaves nothing staged");

// ---- 2. One shared status ---------------------------------------------------
const sample = [
  "# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1",
  "1 .M N... 100644 100644 100644 aaa bbb src/a b.ts",
  "1 M. S.M. 160000 160000 160000 aaa bbb libs/mid",
  "2 R. N... 100644 100644 100644 aaa bbb R100 new name.ts", "old name.ts",
  "u UU N... 100644 100644 100644 100644 aaa bbb ccc both.txt",
  "? untracked file.txt", "",
].join("\0");
const parsed = parseStatusV2(sample);
ok(parsed.branch === "main" && parsed.upstream === "origin/main" && parsed.ahead === 2 && parsed.behind === 1, "status: branch, upstream, ahead and behind");
ok(parsed.entries.map((entry) => `${entry.code}|${entry.path}`).join(";") === " M|src/a b.ts;M |libs/mid;R |new name.ts;UU|both.txt;??|untracked file.txt", "status: codes and paths, spaces in names kept");
ok(parsed.entries[2].from === "old name.ts" && parsed.entries[1].submodule?.modified === true && parsed.entries[1].submodule.commit === false, "status: rename source and submodule flags");

write(app, "libs/mid/f.txt", "edited\n");
write(app, "notes.txt", "new\n");
git(app, "mv", "f.txt", "renamed.txt");
const changes = await repositoryStatus(app);
const byPath = new Map(changes.map((change) => [change.path, change]));
ok(byPath.get("renamed.txt")?.indexStatus === "R" && byPath.get("notes.txt")?.indexStatus === "?" && byPath.get("libs/mid")?.worktreeStatus === "M", "the changes list is unchanged in content: rename, untracked, modified submodule");
ok(byPath.get("libs/mid")?.submodule?.changes.some((change) => change.path === "f.txt"), "a changed submodule still lists what changed inside");
ok((await repositorySummary(app)).dirty === true, "the summary sees the repository as dirty");
git(app, "mv", "renamed.txt", "f.txt"); fs.rmSync(path.join(app, "notes.txt"));

// ---- 3. The submodule tree: clean submodules are not scanned ---------------
let tree = await submoduleTree(app);
const node = (name: string) => tree.nodes.find((entry) => entry.path === name)!;
ok(node("libs/mid").changes === 1 && node("libs/mid/deps/leaf").changes === 0 && node("leaf").changes === 0 && node("leaf").branch === "main", "tree: the changed submodule is counted, clean ones are clean and still show their branch");
write(app, "libs/mid/deps/leaf/extra.txt", "x\n");
tree = await submoduleTree(app);
ok(node("libs/mid/deps/leaf").untracked === 1 && node("libs/mid").changes === 1, "tree: a change deep in a nested submodule is found, and not counted as its parent's own");
git(app, "config", "submodule.libs/mid.ignore", "all");
tree = await submoduleTree(app);
ok(node("libs/mid").changes === 1 && node("libs/mid/deps/leaf").untracked === 1, "tree: with `ignore` configured (the parent's status says nothing), submodules are scanned themselves");
git(app, "config", "--unset", "submodule.libs/mid.ignore");
fs.rmSync(path.join(app, "libs/mid/deps/leaf/extra.txt")); git(path.join(app, "libs/mid"), "checkout", "-q", "--", "f.txt");

// ---- 4. Detached commits are kept before an update --------------------------
const midDir = path.join(app, "libs/mid");
git(midDir, "checkout", "-q", "--detach");
commit(midDir, "detached.txt", "work\n", "work on no branch");
const lost = git(midDir, "rev-parse", "HEAD");
const updated = await submoduleAction(app, "update", "libs/mid");
ok(git(midDir, "rev-parse", "HEAD") !== lost, "setup: the update moved the submodule back to the recorded commit");
ok(git(midDir, "rev-parse", `chrono/kept-${lost.slice(0, 8)}`) === lost && /kept on chrono\/kept-/.test(updated), `commits on a detached HEAD are kept on a branch first, and reported (${updated.split("\n")[0]})`);
git(midDir, "switch", "-q", "main");
commit(midDir, "onbranch.txt", "x\n", "work on main");
ok((await keepDetachedWork(app, ["libs/mid"], true)).length === 0, "work on a branch needs no rescue branch");
git(midDir, "reset", "-q", "--hard", "origin/main");

// ---- 5. Staging and committing from the parent ------------------------------
// A merge with a conflict inside the submodule.
git(midDir, "switch", "-q", "-c", "side"); commit(midDir, "f.txt", "side\n", "side change");
git(midDir, "switch", "-q", "main"); commit(midDir, "f.txt", "main change\n", "main change");
try { git(midDir, "merge", "side"); } catch { /* conflict expected */ }
ok(git(midDir, "ls-files", "--unmerged") !== "", "setup: the submodule has an unresolved conflict");
await rejects(stagePathsNested(app, ["libs/mid"]), /unresolved conflicts/, "staging a submodule with unresolved conflicts is refused (it would mark them resolved)");
ok(git(midDir, "ls-files", "--unmerged") !== "", "the conflict is still marked unresolved");
await unstagePathsNested(app, ["libs/mid"]);
ok(fs.existsSync(path.join(git(midDir, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")), "unstaging the submodule from the parent does not end the merge under way inside it");
write(midDir, "f.txt", "resolved\n"); git(midDir, "add", "f.txt");
const blocked = await commitSubmodules(app, { message: "parent message" }).then(() => null, (error: unknown) => error);
ok(blocked instanceof NestedCommitError && /merge is under way/.test((blocked as InstanceType<typeof NestedCommitError>).output), "a commit from the parent does not conclude the submodule's merge with the parent's message");
git(midDir, "commit", "-qm", "Merge side");

// A detached checkout with two branches at HEAD: the commit goes on the tracked one.
git(midDir, "branch", "-f", "also-here", "HEAD");
git(midDir, "checkout", "-q", "--detach");
write(midDir, "new.txt", "n\n"); git(midDir, "add", "new.txt");
const nested = await commitSubmodules(app, { message: "nested commit" });
ok(nested.length === 1 && nested[0].path === "libs/mid" && !nested[0].detached && nested[0].attachedTo === "main", `a commit in a detached submodule lands on its tracked branch, not on no branch (${JSON.stringify(nested[0])})`);
git(app, "commit", "-qm", "record mid");

// ---- 6. Discard on a submodule row ------------------------------------------
write(midDir, "f.txt", "dirty\n"); write(midDir, "junk.txt", "j\n"); write(app, "libs/mid/deps/leaf/junk.txt", "j\n");
ok(git(app, "status", "--short") !== "", "setup: the submodule row shows as changed");
await discard(app, ["libs/mid"]);
ok(git(app, "status", "--short") === "" && !fs.existsSync(path.join(midDir, "junk.txt")) && !fs.existsSync(path.join(app, "libs/mid/deps/leaf/junk.txt")), "discarding a submodule row resets it, nested submodules included");
ok(git(midDir, "symbolic-ref", "--short", "HEAD") === "main", "and it stays on its branch");
commit(midDir, "ahead.txt", "a\n", "a commit the parent does not record");
const ahead = git(midDir, "rev-parse", "HEAD");
await discard(app, ["libs/mid"]);
ok(git(app, "status", "--short") === "" && git(midDir, "rev-parse", "main") === ahead, "discarding a moved submodule checks out the recorded commit; its own commits stay on its branch");
git(midDir, "switch", "-q", "main"); git(midDir, "reset", "-q", "--hard", git(app, "rev-parse", "HEAD:libs/mid"));
write(midDir, "f.txt", "dirty again\n"); write(app, "top.txt", "t\n");
await discard(app, null);
ok(git(midDir, "status", "--short") !== "" && !fs.existsSync(path.join(app, "top.txt")), "discard all leaves submodules alone unless asked");
await discard(app, null, { submodules: true });
ok(git(app, "status", "--short") === "", "discard all with submodules resets them too");

// ---- 7. Pushing a branch whose upstream has another name --------------------
git(midDir, "switch", "-q", "-c", "work", "--track", "origin/stable");
commit(midDir, "w.txt", "w\n", "work for stable");
const pushed = await submoduleBulk(app, "push", ["libs/mid"]);
ok(pushed[0].status === "ok" && git(midGit, "rev-parse", "stable") === git(midDir, "rev-parse", "HEAD"), `a branch tracking a differently named remote branch is pushed there (${pushed[0].message})`);

// ---- 8. Conflict count without a working-tree scan --------------------------
const conflicted = repo("conflicted");
git(conflicted, "switch", "-q", "-c", "other"); commit(conflicted, "f.txt", "other\n", "other");
git(conflicted, "switch", "-q", "main"); commit(conflicted, "f.txt", "main\n", "main");
try { git(conflicted, "merge", "other"); } catch { /* conflict expected */ }
const state = await repositoryOperationState(conflicted);
ok(state.operation === "merge" && state.conflictCount === 1, "the operation state counts conflicted files from the index");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule safety: ${checks} checks passed`);
