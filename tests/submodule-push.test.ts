// Issue #21: Push with submodules on a branch the submodules do not have.
// git push --recurse-submodules=on-demand hands the parent's refspec
// (refs/heads/<branch>) to every submodule, which fails with "src refspec
// … must name a ref". Chrono pushes each submodule to its own upstream
// first (nested ones first), then lets git only check.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-subpush-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: process.env, stdio: "pipe" }).trim();
const { push } = await import("../server/src/gkOps.ts");
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };

const repo = (name: string, sub?: [string, string]) => {
  const dir = path.join(temp, `${name}.src`);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "f.txt"), name);
  git(dir, "add", "."); git(dir, "commit", "-qm", name);
  if (sub) { git(dir, "submodule", "add", "-q", path.join(temp, `${sub[1]}.git`), sub[0]); git(dir, "commit", "-qm", `add ${sub[0]}`); }
  execFileSync("git", ["clone", "-q", "--bare", dir, path.join(temp, `${name}.git`)]);
};
repo("leaf"); repo("mid", ["lib/leaf", "leaf"]); repo("top", ["externals/mid", "mid"]);
const top = path.join(temp, "top");
execFileSync("git", ["clone", "-q", "--recurse-submodules", path.join(temp, "top.git"), top], { env: process.env, stdio: "pipe" });

// Work on a feature branch of the parent; the submodules stay on main.
git(top, "switch", "-q", "-c", "embeddyn-power-electronics-light-curtain");
const mid = path.join(top, "externals/mid");
const leaf = path.join(mid, "lib/leaf");
for (const dir of [mid, leaf]) git(dir, "switch", "-q", "main");
fs.writeFileSync(path.join(leaf, "g.txt"), "leaf change"); git(leaf, "add", "."); git(leaf, "commit", "-qm", "leaf change");
git(mid, "add", "lib/leaf"); git(mid, "commit", "-qm", "bump leaf");
git(top, "add", "externals/mid"); git(top, "commit", "-qm", "bump mid");

await push(top, { recurseSubmodules: true });
eq(git(path.join(temp, "leaf.git"), "rev-parse", "main"), git(leaf, "rev-parse", "HEAD"), "the nested submodule's commit is on its own branch on its remote");
eq(git(path.join(temp, "mid.git"), "rev-parse", "main"), git(mid, "rev-parse", "HEAD"), "the submodule's commit too");
eq(git(path.join(temp, "top.git"), "rev-parse", "embeddyn-power-electronics-light-curtain"), git(top, "rev-parse", "HEAD"), "and the parent's feature branch");

// A detached submodule commit that is on no remote and that no branch can
// safely take (its branch has moved on elsewhere) stops the push with a clear
// message. (One on top of its branch is moved onto it: submodule-pull-push.)
git(leaf, "switch", "-q", "--detach");
fs.writeFileSync(path.join(leaf, "h.txt"), "unpushed"); git(leaf, "add", "."); git(leaf, "commit", "-qm", "detached work");
git(leaf, "update-ref", "refs/heads/main", git(leaf, "commit-tree", "main^{tree}", "-p", "main", "-m", "main moved on"));
git(mid, "add", "lib/leaf"); git(mid, "commit", "-qm", "point at detached work");
git(top, "add", "externals/mid"); git(top, "commit", "-qm", "bump again");
const before = git(path.join(temp, "top.git"), "rev-parse", "embeddyn-power-electronics-light-curtain");
await assert.rejects(() => push(top, { recurseSubmodules: true }), /lib\/leaf|not be found on any remote|detached/); checks += 1; console.log("  ok  an unpushable submodule commit stops the push and names the submodule");
eq(git(path.join(temp, "top.git"), "rev-parse", "embeddyn-power-electronics-light-curtain"), before, "the parent branch is not pushed then");

// The same with push.recurseSubmodules=on-demand configured and a plain Push
// (no "with submodules"): git would hand the refspec to the submodules.
git(leaf, "switch", "-q", "main"); git(leaf, "reset", "-q", "--hard", "origin/main");
git(mid, "reset", "-q", "--hard", "origin/main"); git(mid, "submodule", "update", "-q", "--", "lib/leaf");
git(top, "reset", "-q", "--hard", "origin/embeddyn-power-electronics-light-curtain");
git(top, "config", "push.recurseSubmodules", "on-demand");
fs.writeFileSync(path.join(mid, "m.txt"), "mid work"); git(mid, "add", "m.txt"); git(mid, "commit", "-qm", "mid work");
git(top, "add", "externals/mid"); git(top, "commit", "-qm", "bump mid once more");
await push(top, {});
eq([git(path.join(temp, "mid.git"), "rev-parse", "main"), git(path.join(temp, "top.git"), "rev-parse", "embeddyn-power-electronics-light-curtain")], [git(mid, "rev-parse", "HEAD"), git(top, "rev-parse", "HEAD")], "a configured on-demand push works on a branch the submodules lack");
const { tagAction } = await import("../server/src/gkOps.ts");
git(top, "tag", "v-test");
await tagAction(top, "push", "v-test", "origin");
eq(git(path.join(temp, "top.git"), "rev-parse", "v-test"), git(top, "rev-parse", "v-test"), "and tag pushes are not handed to the submodules");
await tagAction(top, "delete_remote", "v-test", "origin");
eq(execFileSync("git", ["-C", path.join(temp, "top.git"), "tag", "-l", "v-test"], { encoding: "utf8" }).trim(), "", "nor remote deletions");

// A rejected push (the remote branch is ahead) says to pull first, and never
// gets the submodule hint just because the command line names
// --recurse-submodules.
const { pushFailureHint } = await import("../server/src/gkOps.ts");
const reported = "git push --set-upstream --recurse-submodules=check --progress origin refs/heads/master:refs/heads/master: To https://github.com/x/y.git ! [rejected] master -> master (non-fast-forward) error: failed to push some refs to 'https://github.com/x/y.git' hint: Updates were rejected because the tip of your current branch is behind hint: its remote counterpart.";
eq(/Pull first/.test(pushFailureHint(reported) ?? "") && !/Attach to branch/.test(pushFailureHint(reported) ?? ""), true, "the reported rejection gets the pull hint, not the submodule one");
eq(pushFailureHint("git push --recurse-submodules=check origin main: fatal: unable to access remote"), null, "the command line alone triggers no hint");
eq(/Attach to branch/.test(pushFailureHint("The following submodule paths contain changes that can not be found on any remote: lib/x") ?? ""), true, "submodule commits on no remote keep their hint");

const behind = path.join(temp, "top-behind");
execFileSync("git", ["clone", "-q", "--recurse-submodules", "-b", git(top, "branch", "--show-current"), path.join(temp, "top.git"), behind], { env: process.env, stdio: "pipe" });
fs.writeFileSync(path.join(top, "ahead.txt"), "remote moves on"); git(top, "add", "ahead.txt"); git(top, "commit", "-qm", "remote moves on");
await push(top, {});
fs.writeFileSync(path.join(behind, "local.txt"), "local work"); git(behind, "add", "local.txt"); git(behind, "commit", "-qm", "local work");
for (const recurseSubmodules of [false, true]) {
  const failure = await push(behind, { recurseSubmodules }).then(() => null, (error: Error) => error.message);
  eq(Boolean(failure && /Pull first/.test(failure) && !/Attach to branch/.test(failure)), true, `a push behind the remote says to pull first (${recurseSubmodules ? "with" : "without"} submodules)`);
}

// Push with submodules: a submodule detached on its branch tip (as
// `git submodule update` leaves it) is put on the branch and pushed with it.
{
  const { pull } = await import("../server/src/gkOps.ts");
  await pull(behind, "ff-only", null, false).catch(() => undefined);
  git(behind, "reset", "-q", "--hard", `origin/${git(behind, "branch", "--show-current")}`);
  const sub = path.join(behind, "externals/mid");
  git(sub, "switch", "-q", "main");
  fs.writeFileSync(path.join(sub, "more.txt"), "more"); git(sub, "add", "more.txt"); git(sub, "commit", "-qm", "more mid work");
  git(sub, "checkout", "-q", "--detach");
  git(behind, "add", "externals/mid"); git(behind, "commit", "-qm", "bump mid from a detached checkout");
  await push(behind, { recurseSubmodules: true });
  eq(git(sub, "symbolic-ref", "--short", "HEAD"), "main", "the detached submodule is put on main before the push");
  eq(git(path.join(temp, "mid.git"), "rev-parse", "main"), git(sub, "rev-parse", "HEAD"), "and its commit is pushed instead of blocking the parent");
}

// Submodules with nothing new are never pushed (no 403 from upstream
// repositories you cannot write to), even without an upstream branch.
{
  const sub = path.join(behind, "externals/mid");
  git(sub, "branch", "--unset-upstream");
  git(sub, "config", "remote.origin.pushurl", path.join(temp, "no-such-remote.git"));
  fs.writeFileSync(path.join(behind, "p1.txt"), "parent only"); git(behind, "add", "p1.txt"); git(behind, "commit", "-qm", "parent only");
  const result = await push(behind, { recurseSubmodules: true });
  eq(git(path.join(temp, "top.git"), "rev-parse", git(behind, "branch", "--show-current")), git(behind, "rev-parse", "HEAD"), "a submodule whose commit is already on its remote is not pushed (its remote is not writable here)");
  eq(/Not pushed/.test(result.stdout), false, "and nothing is reported as not pushed");
  git(sub, "config", "--unset", "remote.origin.pushurl");
  git(sub, "branch", "-q", "--set-upstream-to", "origin/main");
}

// A submodule that cannot be pushed does not block the parent when the parent
// does not point at its new commit; the failure is reported with git's reason.
{
  const sub = path.join(behind, "externals/mid");
  const other = path.join(temp, "mid-other");
  execFileSync("git", ["clone", "-q", path.join(temp, "mid.git"), other], { env: process.env, stdio: "pipe" });
  fs.writeFileSync(path.join(other, "o.txt"), "someone else"); git(other, "add", "o.txt"); git(other, "commit", "-qm", "someone else"); git(other, "push", "-q", "origin", "main");
  fs.writeFileSync(path.join(sub, "mine.txt"), "mine"); git(sub, "add", "mine.txt"); git(sub, "commit", "-qm", "my unpushed work");
  fs.writeFileSync(path.join(behind, "p2.txt"), "parent again"); git(behind, "add", "p2.txt"); git(behind, "commit", "-qm", "parent again");
  const result = await push(behind, { recurseSubmodules: true });
  eq(git(path.join(temp, "top.git"), "rev-parse", git(behind, "branch", "--show-current")), git(behind, "rev-parse", "HEAD"), "the parent is pushed although a submodule push was rejected");
  eq(/Not pushed: externals\/mid \(! \[rejected\].*Pull first/.test(result.stdout), true, `the rejected submodule is reported with git's reason and the way out (${result.stdout.trim().split("\n").pop()})`);
}

// When the parent needs a submodule commit whose push was rejected, the
// error names that submodule and the way out (not "attach to a branch").
{
  const sub = path.join(behind, "externals/mid");
  git(behind, "add", "externals/mid"); git(behind, "commit", "-qm", "point at my unpushed mid work");
  const failure = await push(behind, { recurseSubmodules: true }).then(() => null, (error: Error) => error.message);
  eq(Boolean(failure && /The parent was not pushed: it points at commits of externals\/mid/.test(failure) && /Pull in the submodule/.test(failure) && !/Attach to branch/.test(failure)), true, `a parent blocked by a rejected submodule names it (${(failure ?? "").slice(0, 160)}…)`);
  git(sub, "pull", "-q", "--rebase", "origin", "main");
}

// Nothing new for the remote: Push says so without connecting, so a remote
// you cannot write to (403 even for an empty push) is never contacted.
{
  const clone = path.join(temp, "readonly-clone");
  execFileSync("git", ["clone", "-q", path.join(temp, "leaf.git"), clone], { env: process.env, stdio: "pipe" });
  git(clone, "config", "remote.origin.pushurl", path.join(temp, "no-such-remote.git"));
  for (const recurseSubmodules of [false, true]) {
    const result = await push(clone, { recurseSubmodules });
    eq(/Nothing to push: main has no commits that origin\/main lacks/.test(result.stdout), true, `an up-to-date branch is not pushed (${recurseSubmodules ? "with" : "without"} submodules)`);
  }
  fs.writeFileSync(path.join(clone, "n.txt"), "new"); git(clone, "add", "n.txt"); git(clone, "commit", "-qm", "new work");
  const failure = await push(clone, {}).then(() => "", (error: Error) => error.message);
  eq(failure.length > 0, true, "a branch with new commits is still pushed (and this unwritable remote refuses it)");
}

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule push: ${checks} checks passed`);
