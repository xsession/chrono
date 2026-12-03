// Push with submodules, guided: the check finds submodules the push would
// fail on (diverged from their remote, detached work, stale parent pointers)
// and each fix leaves the tree pushable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-pushcheck-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" });
const { submodulePushCheck, submodulePushFix } = await import("../server/src/submodules.ts");
const { push } = await import("../server/src/gkOps.ts");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
const commit = (dir: string, file: string, text: string, message: string) => { write(dir, file, text); git(dir, "add", file); git(dir, "commit", "-qm", message); };

// lib (a submodule) and app (the project), both with bare remotes.
const libSrc = path.join(temp, "lib.src");
fs.mkdirSync(libSrc); git(libSrc, "init", "-q", "-b", "main"); commit(libSrc, "a.txt", "one\n", "lib 1");
execFileSync("git", ["clone", "-q", "--bare", libSrc, path.join(temp, "lib.git")]);
const appSrc = path.join(temp, "app.src");
fs.mkdirSync(appSrc); git(appSrc, "init", "-q", "-b", "main"); commit(appSrc, "r.txt", "app\n", "app 1");
git(appSrc, "submodule", "add", "-q", path.join(temp, "lib.git"), "lib"); git(appSrc, "commit", "-qm", "add lib");
execFileSync("git", ["clone", "-q", "--bare", appSrc, path.join(temp, "app.git")]);
const app = path.join(temp, "app");
execFileSync("git", ["clone", "-q", "--recurse-submodules", path.join(temp, "app.git"), app], { stdio: "pipe" });
const lib = path.join(app, "lib");
git(lib, "switch", "-q", "main");
// Someone else moves lib's remote on.
const other = path.join(temp, "lib-other");
execFileSync("git", ["clone", "-q", path.join(temp, "lib.git"), other]);
const remoteMoves = (file: string, text: string, message: string) => { commit(other, file, text, message); git(other, "push", "-q", "origin", "main"); };

// 1. The openFPGALoader case: local commits whose changes the remote already
//    has, the remote further ahead, the project's pointer staged at them.
remoteMoves("b.txt", "shared change\n", "shared change");
remoteMoves("c.txt", "more\n", "remote only");
commit(lib, "b.txt", "shared change\n", "shared change (made here too)");
git(app, "add", "lib");
let { issues } = await submodulePushCheck(app);
let issue = issues.find((entry) => entry.path === "lib");
ok(issue && issue.kind === "diverged" && issue.ahead === 1 && issue.behind === 2 && issue.redundant === 1, `diverged with already-applied commits is found (${issue?.summary})`);
ok(issue?.neededByParent && issue.parentRecords === "index" && issue.fixes.slice(0, 2).join() === "rebase,reset", "it blocks the project (staged pointer); rebase and use-remote are offered first");
let note = await submodulePushFix(app, "lib", "reset");
ok(git(lib, "rev-parse", "HEAD") === git(lib, "rev-parse", "origin/main") && /staged/.test(note), `use remote: lib matches origin/main and the new pointer is staged (${note})`);
ok((await submodulePushCheck(app)).issues.length === 0, "nothing left to fix");
git(app, "commit", "-qm", "update lib");
await push(app, { recurseSubmodules: true });
ok(git(path.join(temp, "app.git"), "rev-parse", "main:lib") === git(lib, "rev-parse", "HEAD"), "and Push with submodules goes through");

// 2. Real local work, remote ahead: rebase replays it and the push carries it.
remoteMoves("d.txt", "remote\n", "remote again");
commit(lib, "e.txt", "mine\n", "my work");
git(app, "add", "lib"); git(app, "commit", "-qm", "point at my work");
issue = (await submodulePushCheck(app)).issues.find((entry) => entry.path === "lib");
ok(issue?.kind === "diverged" && issue.redundant === 0 && issue.parentRecords === "commit", "real local work behind the remote, committed in the project");
note = await submodulePushFix(app, "lib", "rebase");
ok(git(lib, "log", "-1", "--format=%s") === "my work" && git(lib, "rev-parse", "HEAD~1") === git(lib, "rev-parse", "origin/main"), `rebase replays my work on the remote (${note})`);
issue = (await submodulePushCheck(app)).issues.find((entry) => entry.path === "lib");
ok(issue?.kind === "pointer" && issue.fixes[0] === "commit-pointer", "the project's commit still points at the old commit: commit the pointer is offered");
await submodulePushFix(app, "lib", "commit-pointer");
ok(git(app, "log", "-1", "--format=%s") === "Update submodule lib" && (await submodulePushCheck(app)).issues.length === 0, "committing the pointer clears it");
await push(app, { recurseSubmodules: true });
ok(git(path.join(temp, "lib.git"), "rev-parse", "main") === git(lib, "rev-parse", "HEAD"), "and the push carries my work");

// 3. A conflict stops the rebase and undoes it.
git(other, "pull", "-q", "origin", "main");
remoteMoves("a.txt", "theirs\n", "theirs");
commit(lib, "a.txt", "mine\n", "mine");
const before = git(lib, "rev-parse", "HEAD");
const failure = await submodulePushFix(app, "lib", "rebase").then(() => "", (error: Error) => error.message);
ok(/CONFLICT/.test(failure) && /undone/.test(failure), `a conflicting rebase is reported (${failure.slice(0, 120)})`);
ok(git(lib, "rev-parse", "HEAD") === before && !fs.existsSync(path.join(git(lib, "rev-parse", "--absolute-git-dir"), "rebase-merge")), "and undone: nothing half-done is left");
note = await submodulePushFix(app, "lib", "force");
ok(git(path.join(temp, "lib.git"), "rev-parse", "main") === before, `force push puts mine on the remote (${note})`);

// 4. Merge.
git(other, "fetch", "-q", "origin"); git(other, "reset", "-q", "--hard", "origin/main");
remoteMoves("f.txt", "f\n", "remote f");
commit(lib, "g.txt", "g\n", "mine g");
await submodulePushFix(app, "lib", "merge");
ok(git(lib, "rev-list", "--count", "HEAD^@") !== "" && git(lib, "log", "-1", "--format=%P").split(" ").length === 2, "merge makes a merge commit with the remote");

// 5. Detached work on no branch: create a branch for it.
git(lib, "checkout", "-q", "--detach");
commit(lib, "h.txt", "h\n", "detached work");
issue = (await submodulePushCheck(app)).issues.find((entry) => entry.path === "lib");
ok(issue?.kind === "detached" && issue.fixes.join() === "branch", "detached unpushed work is found");
await submodulePushFix(app, "lib", "branch", { branch: "wip/lib" });
ok(git(lib, "symbolic-ref", "--short", "HEAD") === "wip/lib", "create branch puts it on wip/lib");
await assert.rejects(() => submodulePushFix(app, "lib", "branch", { branch: "bad name" }), /valid branch name/); checks += 1;

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule push check: ${checks} checks passed`);
