// Safety snapshots: uncommitted work is copied before an action throws it
// away, and restoring puts back files, staging, untracked files, submodules.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-safety-test-")));
fs.mkdirSync(path.join(temp, "config"), { recursive: true });
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), LC_ALL: "C", CHRONO_NO_AI_PRELOAD: "1" });
for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_COUNT"]) delete process.env[name];
fs.writeFileSync(path.join(temp, ".gitconfig"), `[user]\n\tname = T\n\temail = t@t\n[protocol "file"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n`);

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trimEnd();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const status = (dir: string) => git(dir, "status", "--porcelain", "--untracked-files=all", "--no-renames");
const repo = (name: string) => { const dir = path.join(temp, name); fs.mkdirSync(dir); git(dir, "init", "-q"); return dir; };
const base = (name: string) => { const dir = repo(name); for (const file of ["a.txt", "b.txt", "c.txt", "gone.txt"]) write(dir, file, `${file}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n`); git(dir, "add", "."); git(dir, "commit", "-qm", "base"); return dir; };

const safety = await import("../server/src/snapshots.ts");
const { discard } = await import("../server/src/gkOps.ts");
const { runWorkflow } = await import("../server/src/backend.ts");
type Noted = { safety?: { id: string; count: number; skipped: string[] } };
const dirty = (dir: string) => {
  write(dir, "a.txt", "staged\n"); git(dir, "add", "a.txt"); write(dir, "a.txt", "staged then edited\n");
  write(dir, "b.txt", "edited\n"); fs.rmSync(path.join(dir, "gone.txt"));
  write(dir, "new staged.txt", "new\n"); git(dir, "add", "new staged.txt");
  write(dir, "sub dir/űntracked [1].txt", "untracked\n");
};

let server: ReturnType<typeof spawn> | null = null;
try {
  // Discard everything, then restore: same files, same staging.
  const all = base("all");
  dirty(all);
  const before = status(all);
  const headIndex = fs.readFileSync(path.join(all, ".git", "index"));
  const note = await safety.takeSnapshot(all, "just looking");
  ok(note && note.count === 5 && status(all) === before && headIndex.equals(fs.readFileSync(path.join(all, ".git", "index"))), "taking a snapshot changes neither the files nor the index");
  const discarded = await safety.guarded(all, "Discard all changes", {}, () => discard(all, null)) as Noted;
  ok(discarded.safety?.count === 5 && status(all) === "", "everything discarded, 5 files noted as kept");
  let back = await safety.restoreSnapshot(all, discarded.safety!.id);
  ok(back.status === "restored" && status(all) === before && read(all, "a.txt") === "staged then edited\n" && git(all, "show", ":a.txt") === "staged", "restored: contents, deletions, untracked files and staging are as before");
  ok(git(all, "log", "--all", "--format=%s", "--exclude=refs/chrono/*") !== "" && git(all, "stash", "list") === "", "the stash list is not touched");

  // Only some files: the others stay out of it.
  const some = base("some");
  dirty(some);
  const part = await safety.guarded(some, "Discard b.txt", { paths: ["b.txt"] }, () => discard(some, ["b.txt"])) as Noted;
  ok(part.safety?.count === 1 && !status(some).includes("b.txt") && status(some).includes("a.txt"), "discarding one file keeps just that file");
  back = await safety.restoreSnapshot(some, part.safety!.id);
  ok(back.status === "restored" && read(some, "b.txt") === "edited\n" && read(some, "a.txt") === "staged then edited\n", "and puts it back next to the other uncommitted changes");

  // Changed since: asks first, then keeps what it replaces.
  write(some, "b.txt", "second edit\n");
  back = await safety.restoreSnapshot(some, part.safety!.id);
  ok(back.status === "needs_replace" && back.files.join() === "b.txt" && read(some, "b.txt") === "second edit\n", "a file edited since is not replaced without asking");
  back = await safety.restoreSnapshot(some, part.safety!.id, true);
  const newest = (await safety.listSnapshots(some))[0];
  ok(back.status === "restored" && read(some, "b.txt") === "edited\n" && newest.label.startsWith("Before restoring"), "with replace it is, after a snapshot of the second edit");
  await safety.restoreSnapshot(some, newest.id, true);
  ok(read(some, "b.txt") === "second edit\n", "so the second edit can be restored too");

  // HEAD moved: merged with the new commit; overlapping edits become conflicts.
  const moved = base("moved");
  write(moved, "a.txt", read(moved, "a.txt").replace("\n9\n", "\nnine\n"));
  write(moved, "b.txt", read(moved, "b.txt").replace("\n5\n", "\nmine\n"));
  const hard = await safety.guarded(moved, "Reset", {}, async () => { git(moved, "reset", "-q", "--hard"); return {}; }) as Noted;
  write(moved, "a.txt", read(moved, "a.txt").replace("\n1\n", "\none\n")); write(moved, "b.txt", read(moved, "b.txt").replace("\n5\n", "\ntheirs\n")); git(moved, "commit", "-qam", "next");
  back = await safety.restoreSnapshot(moved, hard.safety!.id);
  ok(back.status === "conflicts" && back.files.join() === "b.txt" && /\none\n/.test(read(moved, "a.txt")) && /\nnine\n/.test(read(moved, "a.txt")), "after a new commit the changes are merged in, and only the overlapping file conflicts");

  const { contributors, searchCommits } = await import("../server/src/insights.ts");
  ok((await contributors(moved, 100)).every((person) => person.name !== "Chrono") && (await searchCommits(moved, { query: "safety snapshot", limit: 50 })).commits.length === 0, "snapshots do not show up as commits or as a contributor");

  // Nothing to lose, switched off, and no commits yet.
  const clean = base("clean");
  ok(!((await safety.guarded(clean, "x", {}, async () => ({}))) as Noted).safety && (await safety.listSnapshots(clean)).length === 0, "nothing is kept when there is nothing to lose");
  write(clean, "b.txt", "x\n"); git(clean, "config", "chrono.safetySnapshots", "false");
  await safety.guarded(clean, "x", {}, () => discard(clean, null));
  ok((await safety.listSnapshots(clean)).length === 0, "chrono.safetySnapshots=false turns it off");
  const unborn = repo("unborn");
  write(unborn, "first.txt", "first\n"); write(unborn, "second.txt", "second\n"); git(unborn, "add", "second.txt"); git(unborn, "rm", "-q", "--cached", "second.txt");
  const early = await safety.guarded(unborn, "Clean", {}, () => discard(unborn, null)) as Noted;
  ok(!fs.existsSync(path.join(unborn, "first.txt")), "a repository without commits is cleaned");
  await safety.restoreSnapshot(unborn, early.safety!.id);
  ok(read(unborn, "first.txt") === "first\n" && read(unborn, "second.txt") === "second\n", "and its files come back");

  // Large files are not copied, and it says so.
  const large = base("large");
  fs.writeFileSync(path.join(large, "big.bin"), ""); fs.truncateSync(path.join(large, "big.bin"), 101 * 1024 * 1024); write(large, "small.txt", "s\n");
  const big = await safety.guarded(large, "Clean", {}, () => discard(large, null)) as Noted;
  ok(big.safety?.count === 1 && big.safety.skipped.join() === "big.bin", "a file over 100 MB is named as not kept");

  // During a conflicted merge.
  const merging = base("merging");
  git(merging, "switch", "-qc", "topic"); write(merging, "a.txt", "topic\n"); git(merging, "commit", "-qam", "topic"); git(merging, "switch", "-q", "main"); write(merging, "a.txt", "main\n"); git(merging, "commit", "-qam", "main");
  assert.throws(() => git(merging, "merge", "topic"));
  write(merging, "a.txt", "resolved by hand\n");
  await safety.guarded(merging, "Abort merge", { quiet: true }, async () => { git(merging, "merge", "--abort"); return {}; });
  ok(read(merging, "a.txt") === "main\n", "the merge is aborted");
  await safety.restoreSnapshot(merging, (await safety.listSnapshots(merging))[0].id);
  ok(read(merging, "a.txt") === "resolved by hand\n", "a resolution typed before aborting can be restored");

  // A dropped stash goes back to the stash list.
  const stashed = base("stashed");
  write(stashed, "b.txt", "stashed\n"); write(stashed, "u.txt", "u\n"); git(stashed, "stash", "push", "-qu", "-m", "my work");
  const dropped = await safety.guarded(stashed, "Drop stash@{0}", { stash: "stash@{0}" }, () => runWorkflow(stashed, { operation: "stash_drop", args: ["stash@{0}"] })) as Noted;
  ok(git(stashed, "stash", "list") === "" && dropped.safety?.count === 2, "the stash is dropped, its 2 files noted");
  await safety.restoreSnapshot(stashed, dropped.safety!.id);
  ok(git(stashed, "stash", "list").includes("my work"), "and it returns to the list under its name");
  git(stashed, "stash", "pop", "-q");
  ok(read(stashed, "b.txt") === "stashed\n" && read(stashed, "u.txt") === "u\n", "with everything in it");

  // Submodules: their changes, and the commit they had checked out.
  const lib = base("lib");
  const parent = base("parent");
  git(parent, "submodule", "add", "-q", lib, "lib"); git(parent, "commit", "-qm", "add lib");
  const inner = path.join(parent, "lib");
  write(inner, "b.txt", "new commit\n"); git(inner, "commit", "-qam", "inner"); const innerHead = git(inner, "rev-parse", "HEAD");
  write(inner, "a.txt", "inner edit\n"); write(inner, "inner new.txt", "n\n"); write(parent, "a.txt", "outer edit\n");
  const risk = await safety.submodulesAtRisk(parent, null, true);
  const both = await safety.guarded(parent, "Discard all", { submodules: risk }, () => discard(parent, null, { submodules: true })) as Noted;
  ok(risk.join() === "lib" && both.safety?.count === 3 && git(inner, "rev-parse", "HEAD") !== innerHead && status(inner) === "", "parent and submodule are reset");
  back = await safety.restoreSnapshot(parent, both.safety!.id);
  ok(back.status === "restored" && git(inner, "rev-parse", "HEAD") === innerHead && read(inner, "a.txt") === "inner edit\n" && read(inner, "inner new.txt") === "n\n" && read(parent, "a.txt") === "outer edit\n", "the submodule's commit, edits and new files are back");

  // Kept out of pushes and of git gc.
  git(parent, "gc", "-q", "--prune=now");
  ok((await safety.listSnapshots(parent)).length === 1 && git(parent, "cat-file", "-t", `refs/chrono/safety/${both.safety!.id}`) === "commit", "snapshots survive git gc");
  await safety.deleteSnapshot(parent, both.safety!.id);
  ok((await safety.listSnapshots(parent)).length === 0, "and can be deleted");
  await assert.rejects(safety.restoreSnapshot(parent, "../../heads/main"), /unknown safety snapshot/);

  // The routes that lose work all go through it.
  const port = 18000 + (process.pid % 2000);
  server = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "server/index.ts"], { env: { ...process.env, PORT: String(port), CHRONO_PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => { server!.stdout!.on("data", (data) => { if (String(data).includes("listening")) resolve(); }); server!.on("exit", () => reject(new Error("server exited"))); });
  const call = async (command: string, body: Record<string, unknown>) => {
    const reply = await (await fetch(`http://127.0.0.1:${port}/api/${command}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as { ok: boolean; result: Noted & Record<string, unknown>; error?: string };
    assert.ok(reply.ok, `${command}: ${reply.error}`);
    return reply.result;
  };
  const web = base("web");
  const risky: Array<[string, string, Record<string, unknown>, () => void]> = [
    ["discard", "discard_paths", { all: true }, () => write(web, "b.txt", "1\n")],
    ["hard reset", "reset_to_commit", { revision: "HEAD", mode: "hard" }, () => write(web, "b.txt", "2\n")],
    ["clean", "clean_untracked", { dryRun: false }, () => write(web, "u.txt", "3\n")],
    ["explorer clean", "explorer_action", { action: "clean", files: ["u2.txt"] }, () => write(web, "u2.txt", "4\n")],
    ["revert file to revision", "explorer_action", { action: "checkout_revision", files: ["b.txt"], revision: "HEAD" }, () => write(web, "b.txt", "5\n")],
    ["stash drop", "run_workflow", { operation: "stash_drop", args: ["stash@{0}"] }, () => { write(web, "b.txt", "6\n"); git(web, "stash", "push", "-q"); }],
  ];
  for (const [name, command, body, prepare] of risky) { prepare(); ok((await call(command, { path: web, ...body })).safety?.count === 1, `the ${name} route keeps a snapshot`); }
  ok(!(await call("reset_to_commit", { path: web, revision: "HEAD", mode: "soft" })).safety && !(await call("clean_untracked", { path: web, dryRun: true })).safety, "a soft reset or a dry run does not");
  ok((await call("safety_list", { path: web }) as unknown as unknown[]).length === risky.length, "safety_list names them all");
} finally {
  server?.removeAllListeners("exit");
  server?.kill();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`safety snapshots: ${checks} checks passed`);
