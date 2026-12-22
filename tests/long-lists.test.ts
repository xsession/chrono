// Repositories with more changed files than fit on a Windows command line
// (32,767 characters): every action still works, and a git that cannot be
// started is an error message, not the end of the backend.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-long-")));
Object.assign(process.env, {
  HOME: temp, GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: path.join(temp, ".config"), CHRONO_CONFIG_DIR: path.join(temp, "chrono"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
});
delete process.env.GIT_CONFIG_GLOBAL;
const { fitCommandLine, gitFinished, runGit, withAbortSignal } = await import("../server/src/lib/git.ts");
const { runGitStreaming } = await import("../server/src/lib/streams.ts");
const { repositoryStatus } = await import("../server/src/backend.ts");
const { stagePathsNested, unstagePathsNested } = await import("../server/src/nestedCommit.ts");

let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; };
const equal = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; };
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

const repo = path.join(temp, "repo");
fs.mkdirSync(repo);
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
const COUNT = 700;
const names = Array.from({ length: COUNT }, (_, i) => `a folder with a fairly long name/é [${i % 7}]/source file number ${String(i).padStart(4, "0")}.txt`);
const write = (text: string) => { for (const name of names) { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.writeFileSync(path.join(repo, name), text); } };
const literal = names.map((name) => `:(literal)${name}`);
ok(names.join(" ").length > 32_767, "the list is too long for Windows");
git("init", "-q", "-b", "main");
write("one\n");
git("add", "."); git("commit", "-qm", "init");
write("two\n");

// What is run stays within the limit, for every kind of command.
for (const head of [["add"], ["-c", "a.b=c", "add"], ["rm", "-r"], ["restore", "--staged"], ["stash", "push", "-m", "x"], ["ls-files", "-s"], ["clean", "-f"], ["submodule", "update"], ["update-index", "--skip-worktree"]]) {
  const runs = fitCommandLine([...head, "--", ...literal]);
  ok(runs.every((run) => run.args.reduce((sum, arg) => sum + arg.length + 3, 0) <= 24_000), `${head.join(" ")} stays short enough`);
  const given = runs.flatMap((run) => run.input?.split("\0") ?? run.args.slice(run.args.indexOf("--") + 1));
  equal(given, literal, `${head.join(" ")} gets every file once, in order`);
}
equal(fitCommandLine(["add", "--", "a"]), [{ args: ["add", "--", "a"] }], "short commands are left as they are");

// The real commands, on real files.
equal((await repositoryStatus(repo)).length, COUNT, "status lists every changed file");
equal((await runGit(repo, ["ls-files", "-z", "--", ...literal])).stdout.split("\0").filter(Boolean).length, COUNT, "batches are joined");
await stagePathsNested(repo, names);
equal(git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean).length, COUNT, "everything is staged");
await unstagePathsNested(repo, names);
equal(git("diff", "--cached", "--name-only"), "", "everything is unstaged");
const done = async (args: string[], message: string) => { const out = await runGit(repo, args); equal([out.code, out.stderr], [0, ""], message); };
await done(["stash", "push", "-q", "--include-untracked", "-m", "x", "--", ...literal], "stash");
equal(git("status", "--porcelain"), "", "stashed all");
await done(["checkout", "-q", "stash@{0}", "--", ...literal], "checkout from a revision");
await done(["commit", "-qm", "two", "--", ...literal], "commit");
equal(git("status", "--porcelain"), "", "committed all");
write("three\n");
await done(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...literal], "restore");
equal(git("status", "--porcelain"), "", "restored all");
await done(["rm", "-q", "--cached", "--", ...literal], "rm");
await done(["clean", "-f", "-q", "--", ...literal], "clean");
equal(names.filter((name) => fs.existsSync(path.join(repo, name))).length, 0, "cleaned all");
const failing = await runGit(repo, ["add", "--", ...literal]);
ok(failing.code !== 0 && /did not match/.test(failing.stderr), "git's own errors still arrive");

// git cannot be started at all: the case that ended the backend. An argument
// this long is refused by every system, and like on Windows it is thrown.
const huge = "x".repeat(8 * 1024 * 1024);
const refused = await withAbortSignal(new AbortController().signal, () => runGit(repo, ["log", huge]));
ok(refused.code !== 0 && /too long/.test(refused.stderr), "a readable error");
const streamed = await runGitStreaming(repo, ["log", huge], "stream-test-1");
ok(streamed.code !== 0 && /too long/.test(streamed.stderr), "the same for streamed commands");
await new Promise((resolve) => setTimeout(resolve, 50));
equal(unhandled, [], "nothing is left unhandled");
ok(await gitFinished(2000, 50), "the failed start is not counted as still running");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`long lists: ${checks} checks passed`);
