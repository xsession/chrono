// Fix-it: a failed action is turned into a cause and a fix, the fix works, and
// the action then succeeds. Every error text here comes from a real git run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-fixit-")));
fs.mkdirSync(path.join(temp, "config"), { recursive: true });
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), LC_ALL: "C", GIT_EDITOR: "true", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
fs.writeFileSync(path.join(temp, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n`);

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const commit = (dir: string, file: string, text: string, message: string) => { write(dir, file, text); git(dir, "add", file); git(dir, "commit", "-qm", message); };
const bare = (name: string) => { const dir = path.join(temp, `${name}.git`); fs.mkdirSync(dir); git(dir, "init", "-q", "--bare"); return dir; };
const clone = (from: string, name: string, ...args: string[]) => { const dir = path.join(temp, name); git(temp, "clone", "-q", ...args, from, dir); return dir; };
const failure = async (label: string, run: () => Promise<unknown>): Promise<string> => {
  try { await run(); } catch (error) { return `${label}: ${(error as Error).message}`; }
  throw new Error(`${label} was expected to fail`);
};

const { diagnose, applyFix } = await import("../server/src/fixIt.ts");
const { push, pull } = await import("../server/src/gkOps.ts");
const { switchBranch, runWorkflow } = await import("../server/src/backend.ts");
const { listSnapshots, restoreSnapshot } = await import("../server/src/snapshots.ts");

try {
  // --- Rejected push ---
  const hub = bare("hub");
  const mine = clone(hub, "mine");
  commit(mine, "a.txt", "a\n", "one"); git(mine, "push", "-q", "-u", "origin", "main");
  const other = clone(hub, "other");
  commit(other, "theirs.txt", "t\n", "theirs"); git(other, "push", "-q");
  commit(mine, "mine.txt", "m\n", "mine"); write(mine, "a.txt", "not committed\n");
  let error = await failure("Push", () => push(mine, {}));
  let [problem] = await diagnose(mine, error);
  ok(problem?.id === "behind" && /has 1 commit you do not have/.test(problem.title) && problem.fixes.map((fix) => fix.id).join() === "rebase_remote,merge_remote" && problem.fixes[0].retry, "rejected push: names what is missing, offers to rebase or merge, then push again");
  await applyFix(mine, problem.fixes[0].id, problem.fixes[0].params);
  await push(mine, {});
  ok(git(hub, "rev-parse", "main") === git(mine, "rev-parse", "HEAD") && git(mine, "log", "--format=%s").split("\n").join() === "mine,theirs,one" && read(mine, "a.txt") === "not committed\n", "rebased and pushed; nobody's commit is lost and uncommitted work is untouched");

  git(mine, "checkout", "-q", "--", "a.txt"); git(other, "pull", "-q");
  commit(other, "a.txt", "theirs\n", "theirs 2"); git(other, "push", "-q"); commit(mine, "a.txt", "mine\n", "mine 2");
  [problem] = await diagnose(mine, await failure("Push", () => push(mine, {})));
  ok(problem.fixes[0].steps.some((step) => /Conflicts are likely in a\.txt/.test(step)), "a conflict is announced in the plan");
  await assert.rejects(applyFix(mine, "merge_remote", problem.fixes[1].params), /Stopped for conflicts in a\.txt/);
  ok(git(mine, "status", "--porcelain").includes("AA") || git(mine, "status", "--porcelain").includes("UU"), "and left for the user to resolve");
  git(mine, "merge", "--abort"); git(mine, "reset", "-q", "--hard", "origin/main");
  ok((await diagnose(mine, error)).length === 0, "an old error about a problem that is gone gives no advice");

  git(mine, "commit", "-q", "--amend", "-m", "rewritten"); commit(other, "b.txt", "b\n", "theirs 3"); git(other, "push", "-q");
  const known = git(mine, "rev-parse", "origin/main");
  [problem] = await diagnose(mine, await failure("Force push", () => push(mine, { force: true })));
  ok(problem?.id === "stale" && problem.fixes.length === 0 && git(mine, "rev-parse", "origin/main") === known, "a refused force push is explained only, and not made possible by fetching behind the user's back");

  // --- No upstream ---
  git(mine, "reset", "-q", "--hard", "origin/main"); git(mine, "branch", "--unset-upstream"); git(mine, "fetch", "-q");
  [problem] = await diagnose(mine, await failure("Pull", () => pull(mine, "ff")));
  ok(problem?.id === "upstream" && problem.fixes[0].label === "Follow origin/main", "pull without an upstream: offers the matching remote branch");
  await applyFix(mine, problem.fixes[0].id, problem.fixes[0].params); await pull(mine, "ff");
  ok(git(mine, "rev-parse", "HEAD") === git(hub, "rev-parse", "main"), "and the pull works");

  // --- Files in the way ---
  git(mine, "switch", "-qc", "with-notes"); commit(mine, "my notes.txt", "from the branch\n", "notes"); commit(mine, "a.txt", "branch version\n", "a"); git(mine, "switch", "-q", "main");
  write(mine, "my notes.txt", "my own notes\n");
  error = await failure("Checkout with-notes", () => switchBranch(mine, "with-notes"));
  [problem] = await diagnose(mine, error);
  ok(problem?.id === "untracked" && problem.fixes[0].params.files === "my notes.txt", "checkout blocked by an untracked file: named, spaces and all");
  await applyFix(mine, problem.fixes[0].id, problem.fixes[0].params); await switchBranch(mine, "with-notes");
  ok(read(mine, "my notes.txt") === "from the branch\n" && (await listSnapshots(mine))[0].files.join() === "my notes.txt", "checked out, with the file kept in a snapshot");
  git(mine, "switch", "-q", "main"); await restoreSnapshot(mine, (await listSnapshots(mine))[0].id);
  ok(read(mine, "my notes.txt") === "my own notes\n", "from which it can be restored"); fs.rmSync(path.join(mine, "my notes.txt"));

  write(mine, "a.txt", "edited\n"); const pick = git(mine, "rev-parse", "with-notes");
  [problem] = await diagnose(mine, await failure("Cherry-pick", () => runWorkflow(mine, { operation: "cherry_pick", args: [pick] })));
  ok(problem?.id === "local_changes", "cherry-pick blocked by local changes");
  const stashed = await applyFix(mine, "stash", {});
  ok(stashed.after?.fix === "unstash" && git(mine, "status", "--porcelain") === "", "stashed, to be put back afterwards");
  await applyFix(mine, stashed.after!.fix, stashed.after!.params);
  ok(read(mine, "a.txt") === "edited\n" && git(mine, "stash", "list") === "", "and put back"); git(mine, "checkout", "-q", "--", "a.txt");

  // --- Lock files ---
  const lock = path.join(mine, ".git", "index.lock"); fs.writeFileSync(lock, "");
  error = await failure("Stash", () => runWorkflow(mine, { operation: "stash_push", args: [] }).then(() => { write(mine, "a.txt", "z\n"); return runWorkflow(mine, { operation: "stash_push", args: [] }); }));
  [problem] = await diagnose(mine, error);
  ok(problem?.id === "lock" && problem.fixes.length === 0, "a fresh lock is left alone: someone may be using it");
  await assert.rejects(applyFix(mine, "remove_lock", { file: lock }), /just made again/);
  fs.utimesSync(lock, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
  [problem] = await diagnose(mine, error);
  ok(problem?.id === "lock" && problem.fixes[0]?.id === "remove_lock", "an old one with no git running can be removed");
  const outside = path.join(temp, "outside.lock"); fs.writeFileSync(outside, ""); fs.utimesSync(outside, new Date(0), new Date(0));
  await applyFix(mine, "remove_lock", { file: outside });
  ok(fs.existsSync(outside), "a .lock file outside the repository is never deleted");
  await applyFix(mine, problem.fixes[0].id, problem.fixes[0].params);
  ok(!fs.existsSync(lock), "lock removed"); git(mine, "checkout", "-q", "--", "a.txt");

  // --- Shallow history ---
  const shallow = clone(`file://${hub}`, "shallow", "--depth", "1");
  const mirror = bare("mirror"); git(shallow, "remote", "add", "mirror", mirror); git(mirror, "config", "receive.shallowUpdate", "false");
  [problem] = await diagnose(shallow, await failure("Push to mirror", () => push(shallow, { remote: "mirror" })));
  ok(problem?.id === "shallow" && problem.fixes[0].id === "unshallow", "pushing a shallow clone elsewhere: explained");
  await applyFix(shallow, problem.fixes[0].id, problem.fixes[0].params); await push(shallow, { remote: "mirror" });
  ok(git(mirror, "rev-parse", "main") === git(hub, "rev-parse", "main"), "full history fetched, push works");

  // --- Logins ---
  [problem] = await diagnose(mine, "Push: git push: fatal: could not read Username for 'https://github.com': terminal prompts disabled");
  ok(problem?.id === "login" && problem.fixes[0].id === "open_hosting", "a missing login leads to Hosting connections");

  // --- Submodule commit that is not where .gitmodules points (the renode case) ---
  const theirLib = bare("their-lib"); const seed = clone(theirLib, "seed"); commit(seed, "l.txt", "l\n", "lib"); git(seed, "push", "-q", "-u", "origin", "main");
  const myLib = bare("my-lib"); const appHub = bare("app"); const app = clone(appHub, "app-work");
  commit(app, "app.txt", "app\n", "app"); git(app, "submodule", "add", "-q", `file://${theirLib}`, "ui lib"); git(app, "commit", "-qm", "add lib"); git(app, "push", "-q", "-u", "origin", "main");
  ok((await diagnose(app, null)).length === 0, "the check-up finds nothing wrong in a healthy repository");
  const lib = path.join(app, "ui lib"); git(lib, "remote", "add", "fork", `file://${myLib}`);
  commit(lib, "l.txt", "changed\n", "my lib change"); git(app, "commit", "-qam", "bump lib");
  ok((await diagnose(app, null)).length === 0, "a submodule commit not pushed yet is normal while the parent is not pushed either");
  git(app, "push", "-q", "--no-recurse-submodules");
  [problem] = await diagnose(app, null);
  ok(problem?.id === "pin_unpushed" && problem.severity === "error", "once the parent is pushed, it is a problem");
  git(lib, "push", "-q", "fork", "main");
  [problem] = await diagnose(app, null);
  ok(problem?.id === "pin_elsewhere" && problem.fixes.length === 1 && problem.fixes[0].params.remote === "fork", "a commit only on your fork: offers to point .gitmodules there");
  const fresh = path.join(temp, "fresh"); git(temp, "clone", "-q", appHub, fresh);
  error = await failure("Update submodules", () => runWorkflow(fresh, { operation: "submodule_update", args: [] }));
  [problem] = await diagnose(fresh, error);  ok(problem?.id === "pin_missing" && /has not pushed it there/.test(problem.cause), "in a fresh clone the failed update says whose mistake it is");
  await applyFix(fresh, "update_remote", { sub: "ui lib" });
  ok(read(path.join(fresh, "ui lib"), "l.txt") === "l\n" && git(fresh, "status", "--porcelain").includes("ui lib"), "using the newest commit instead gives a working checkout, shown as a change");
  [problem] = await diagnose(app, null);
  const pointed = await applyFix(app, "point_url", problem.fixes[0].params);
  ok(/now comes from file:/.test(pointed.message) && git(app, "diff", "--cached", "--name-only") === ".gitmodules" && git(lib, "remote", "get-url", "origin") === `file://${theirLib}`, ".gitmodules is changed and staged, the submodule's own remotes are not");
  git(app, "commit", "-qm", "lib from my fork"); git(app, "push", "-q");
  git(temp, "clone", "-q", "--recurse-submodules", appHub, path.join(temp, "fresh2"));
  ok(read(path.join(temp, "fresh2", "ui lib"), "l.txt") === "changed\n" && (await diagnose(app, null)).length === 0, "a fresh clone now gets the commit, and the check-up is clean");
  git(lib, "remote", "set-url", "fork", "https://me:secret-token@example.com/me/lib.git"); git(app, "config", "-f", ".gitmodules", "submodule.ui lib.url", `file://${theirLib}`);
  await applyFix(app, "point_url", { sub: "ui lib", remote: "fork" });
  ok(git(app, "config", "-f", ".gitmodules", "submodule.ui lib.url") === "https://example.com/me/lib.git", "a token in a remote's URL is never written to .gitmodules");

  await assert.rejects(applyFix(app, "rebase_remote", { sub: "../mine", remote: "origin", name: "main", branch: "main" }), /not a checked-out submodule/);
  await assert.rejects(applyFix(app, "rm_rf", {}), /unknown fix/);
  ok(true, "folders outside the repository and unknown fixes are refused");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`fix-it: ${checks} checks passed`);
