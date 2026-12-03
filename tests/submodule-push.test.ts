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

// A detached submodule commit that is on no remote stops the push with a clear message.
git(leaf, "switch", "-q", "--detach");
fs.writeFileSync(path.join(leaf, "h.txt"), "unpushed"); git(leaf, "add", "."); git(leaf, "commit", "-qm", "detached work");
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

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule push: ${checks} checks passed`);
