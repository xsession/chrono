// Hook steps (server/src/hookSteps.ts), with real commits and pushes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono hooks-")));
Object.assign(process.env, {
  HOME: temp, GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: path.join(temp, ".config"), CHRONO_CONFIG_DIR: path.join(temp, "cfg"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
});
delete process.env.GIT_CONFIG_GLOBAL;
const { enableHook, findHook, hookSteps, saveHookSteps } = await import("../server/src/hookSteps.ts");
const features = await import("../server/src/features.ts");
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };
const repo = path.join(temp, "repo");
fs.mkdirSync(repo);
const run = (...args: string[]) => { const out = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }); return { ok: out.status === 0, out: out.stdout, err: out.stderr }; };
const git = (...args: string[]) => { const out = run(...args); assert.ok(out.ok, `git ${args.join(" ")}: ${out.err}`); return out.out; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };
const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
const hooks = path.join(repo, ".git", "hooks");
const suggested = async (id: string) => { const { id: _i, hook: _h, kind: _k, note: _n, ...step } = (await hookSteps(repo)).suggestions.find((item) => item.id === id)!; return step; };

try {
  git("init", "-q", "-b", "main");
  write("package.json", JSON.stringify({ scripts: { test: "node test.js", "test:slow": "x", build: "x" }, devDependencies: { prettier: "3", eslint: "9" } }));
  write("Cargo.toml", "[package]\nedition = \"2024\"\n");
  write("base.txt", "base\n");
  git("add", "."); git("commit", "-qm", "init");

  const first = await hookSteps(repo);
  eq(first.suggestions.map((item) => `${item.hook}:${item.id}`), ["pre-commit:prettier", "pre-commit:rustfmt", "pre-commit:eslint", "pre-push:script-test", "pre-push:cargo-test", "pre-commit:markers", "pre-commit:large", "commit-msg:conventional"], "suggests what the project uses");
  eq((await suggested("rustfmt")).command, "rustfmt --edition 2024", "with the project's settings");

  // Formatting: a stand-in that makes everything upper case.
  const upper = path.join(temp, "upper it.sh");
  fs.writeFileSync(upper, "#!/bin/sh\nfor f in \"$@\"; do tr a-z A-Z < \"$f\" > \"$f.tmp\" && mv \"$f.tmp\" \"$f\"; done\n", { mode: 0o755 });
  const format = { name: "Format it's text", command: `"${upper}"`, files: ["*.txt"], restage: true };
  await saveHookSteps(repo, "pre-commit", [format]);
  eq((await hookSteps(repo)).hooks[0], { hook: "pre-commit", steps: [format], enabled: true, own: false }, "steps are read back from the hook");
  write("a b/é one.txt", "hello\n"); write("skip.md", "hello\n"); write("-dash.txt", "hello\n");
  git("add", ".");
  write("untouched.txt", "loose\n");
  const formatted = run("commit", "-qm", "format");
  eq([formatted.ok, git("show", "HEAD:a b/é one.txt"), git("show", "HEAD:-dash.txt"), git("show", "HEAD:skip.md"), git("status", "--porcelain")], [true, "HELLO\n", "HELLO\n", "hello\n", "?? untouched.txt\n"], "staged files that match are formatted and the result is committed; others are left alone");
  write("base.txt", "staged\n"); git("add", "base.txt"); write("base.txt", "staged\nnot staged\n");
  const partly = run("commit", "-qm", "partly");
  eq([partly.ok, git("show", "HEAD:base.txt"), read("base.txt"), /partly staged/.test(partly.err)], [true, "staged\n", "staged\nnot staged\n", true], "a partly staged file is not touched");
  const chosen = run("commit", "-qm", "chosen", "--", "base.txt");
  eq([chosen.ok, read("base.txt"), /commit again/.test(chosen.err)], [false, "STAGED\nNOT STAGED\n", true], "a commit of chosen paths: formatted, and asked to commit again");
  eq([run("commit", "-qm", "chosen", "--", "base.txt").ok, git("show", "HEAD:base.txt")], [true, "STAGED\nNOT STAGED\n"], "which then goes through");

  // Tests before a push, away from this repository's git environment.
  const remote = path.join(temp, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", remote]);
  git("remote", "add", "origin", remote);
  const probe = { name: "Regression tests", command: "[ -z \"$GIT_DIR\" ] || exit 9\nmkdir -p ../inner && cd ../inner && git init -q . && [ ! -f ../repo/broken ]" };
  await saveHookSteps(repo, "pre-push", [probe]);
  write("broken", "");
  const refused = run("push", "-q", "origin", "main");
  eq([refused.ok, /Regression tests failed \(pre-push\): the push was stopped/.test(refused.err)], [false, true], "failing tests stop the push");
  fs.unlinkSync(path.join(repo, "broken"));
  eq(run("push", "-q", "origin", "main").ok, true, "passing tests let it through, and they can use git themselves");

  // The checks.
  await saveHookSteps(repo, "pre-commit", [await suggested("markers"), await suggested("large")]);
  await saveHookSteps(repo, "commit-msg", [await suggested("conventional")]);
  write("c.js", "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n"); git("add", "c.js");
  eq(/leftover conflict marker/.test(run("commit", "-qm", "fix: c").err), true, "conflict markers are stopped");
  write("c.js", "ok  \n"); fs.writeFileSync(path.join(repo, "big ü.bin"), Buffer.alloc(11 << 20)); git("add", "c.js", "big ü.bin");
  eq(/Over 10 MB:\nbig ü\.bin/.test(run("commit", "-qm", "fix: c").err), true, "large files are stopped");
  git("rm", "-q", "--cached", "big ü.bin"); fs.unlinkSync(path.join(repo, "big ü.bin"));
  const message = await features.commitWithHooks(repo, { message: "did things" });
  eq([message.ok, message.hookFailed, /Start the subject with a type/.test(message.output)], [false, "commit-msg", true], "Chrono reports the refused message, and which hook it was");
  eq(run("commit", "-qm", "fix(core)!: c").ok, true, "a conventional one is accepted");

  // A hook that was there before.
  await saveHookSteps(repo, "pre-commit", []);
  eq(fs.existsSync(path.join(hooks, "pre-commit")), false, "without steps the hook is gone");
  const mine = "#!/bin/sh\necho mine >> \"$(git rev-parse --git-dir)/mine\"\n[ ! -f stop ]\n";
  fs.writeFileSync(path.join(hooks, "pre-commit"), mine, { mode: 0o755 });
  eq((await hookSteps(repo)).hooks[0], { hook: "pre-commit", steps: [], enabled: true, own: true }, "somebody's own hook is recognised as such");
  await saveHookSteps(repo, "pre-commit", [{ name: "Second", command: "echo second >&2" }]);
  write("d", "d\n"); git("add", "d");
  const both = run("commit", "-qm", "fix: d");
  eq([both.ok, /second/.test(both.err), fs.readFileSync(path.join(repo, ".git", "mine"), "utf8")], [true, true, "mine\n"], "it still runs, before the steps");
  write("stop", ""); write("e", "e\n"); git("add", "e");
  eq(run("commit", "-qm", "fix: e").ok, false, "and can still stop the commit");
  await features.setHookEnabled(repo, "pre-commit", false);
  await saveHookSteps(repo, "pre-commit", [{ name: "Third", command: "exit 1" }]);
  eq((await hookSteps(repo)).hooks[0].enabled, false, "a hook that is turned off stays off when its steps change");
  await saveHookSteps(repo, "pre-commit", []);
  eq([fs.readFileSync(path.join(hooks, "pre-commit"), "utf8"), fs.readdirSync(hooks).filter((name) => /chrono|new/.test(name))], [mine, []], "removing the steps brings the old hook back");

  // Windows: no executable bit; a hook is turned off by its name.
  eq((await findHook(hooks, "pre-commit", true))?.enabled, true, "Windows: a hook that is there runs");
  await enableHook(hooks, "pre-commit", false, true);
  eq([fs.existsSync(path.join(hooks, "pre-commit")), (await findHook(hooks, "pre-commit", true))?.enabled], [false, false], "Windows: turned off");
  await enableHook(hooks, "pre-commit", true, true);
  eq((await findHook(hooks, "pre-commit", true))?.enabled, true, "Windows: and on again");

  await assert.rejects(() => saveHookSteps(repo, "post-commit", []), /can be added to/); checks += 1;
  await assert.rejects(() => saveHookSteps(repo, "pre-push", [{ name: "x", command: " " }]), /command/); checks += 1;
  git("config", "core.hooksPath", path.join(temp, "shared"));
  eq(/other repositories use too/.test((await hookSteps(repo)).problem ?? ""), true, "a hooks folder shared with other repositories is pointed out");
  await assert.rejects(() => saveHookSteps(repo, "pre-push", [probe]), /other repositories/); checks += 1;
  git("config", "core.hooksPath", ".githooks");
  await saveHookSteps(repo, "pre-push", [probe]);
  eq(fs.existsSync(path.join(repo, ".githooks", "pre-push")), true, "a hooks folder inside the repository is used");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`hook steps: ${checks} checks passed`);
