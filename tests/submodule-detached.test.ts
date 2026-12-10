// Fix detached HEADs: the plan for each detached submodule and applying it.
// The safe fixes never change what is checked out; moving to a branch tip
// does, and is never recommended. A checkout that changed after the plan
// was made is left alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-detached-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
const { detachedPlan, fixDetached } = await import("../server/src/submodules.ts");

const ALLOW = ["-c", "protocol.file.allow=always"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...ALLOW, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const commit = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, "add", file); git(dir, "commit", "-qm", message); };
const repo = (name: string) => { const dir = path.join(temp, name); fs.mkdirSync(dir); git(dir, "init", "-q", "-b", "main"); commit(dir, "f.txt", `${name}\n`, `${name} 1`); return dir; };
const bare = (dir: string) => { const target = `${dir}.git`; execFileSync("git", ["clone", "-q", "--bare", dir, target]); return target; };

// Six submodules, each detached in its own way.
const names = ["tip", "remote", "ahead", "behind", "orphan", "dirty"];
const app = repo("app");
for (const name of names) {
  const source = repo(`src-${name}`);
  commit(source, "f.txt", `${name} 2\n`, `${name} 2`);
  git(app, "submodule", "add", "-q", bare(source), name);
}
git(app, "commit", "-qm", "add submodules");
const sub = (name: string) => path.join(app, name);
const head = (name: string) => git(sub(name), "rev-parse", "HEAD");
for (const name of names) git(sub(name), "switch", "-q", "--detach");

// remote: no local branch at all, origin/main is HEAD.
git(sub("remote"), "switch", "-q", "main"); git(sub("remote"), "switch", "-q", "--detach"); git(sub("remote"), "branch", "-D", "main");
// ahead: two commits made on the detached HEAD on top of main.
commit(sub("ahead"), "g.txt", "x\n", "on detached 1"); commit(sub("ahead"), "g.txt", "y\n", "on detached 2");
// behind / dirty: checked out one commit back from main (what an older parent records).
for (const name of ["behind", "dirty"]) git(sub(name), "switch", "-q", "--detach", "HEAD~1");
fs.writeFileSync(path.join(sub("dirty"), "f.txt"), "edited\n");
// orphan: a commit on top of an old commit, on no branch and on no remote.
git(sub("orphan"), "switch", "-q", "--detach", "HEAD~1"); commit(sub("orphan"), "o.txt", "o\n", "lost?");

const plan = await detachedPlan(app);
const of = (name: string) => plan.find((item) => item.path === name)!;
ok(plan.length === names.length, `every detached submodule is listed (${plan.map((item) => `${item.path}:${item.action}`).join(", ")})`);
ok(of("tip").action === "switch" && of("tip").branch === "main" && of("tip").recommended, "on a branch tip: switch to that branch");
ok(of("remote").action === "create" && of("remote").from === "origin/main" && of("remote").recommended, "on a remote branch tip with no local branch: create it tracking the remote");
ok(of("ahead").action === "fast_forward" && of("ahead").branch === "main" && /2 commits/.test(of("ahead").detail), "commits made on the detached HEAD: move main up to them");
ok(of("behind").action === "checkout_tip" && !of("behind").recommended, "behind its branch: offered, never recommended (it moves the checkout)");
ok(of("dirty").action === "checkout_tip" && /local changes/.test(of("dirty").detail), "behind with local changes: says to commit or stash first");
ok(of("orphan").action === "keep_branch" && of("orphan").branch === `main-${head("orphan").slice(0, 8)}`, "commits on no branch: a new branch keeps them");
ok((await detachedPlan(app, ["tip"])).map((item) => item.path).join() === "tip", "the plan can be limited to some submodules");

// The checkout moves after the plan: that one is skipped.
const before = { ...of("tip") };
git(sub("tip"), "switch", "-q", "--detach", "HEAD~1");
const stale = await fixDetached(app, [before]);
ok(stale[0].status === "skipped" && /changed since/.test(stale[0].message) && !git(sub("tip"), "branch", "--show-current"), "a checkout that changed since the plan is left alone");
git(sub("tip"), "switch", "-q", "--detach", "main");

const headsBefore = Object.fromEntries(names.map((name) => [name, head(name)]));
const results = await fixDetached(app, plan.filter((item) => item.recommended));
const result = (name: string) => results.find((item) => item.path === name);
ok(results.every((item) => item.status === "ok"), `the recommended fixes all succeed (${results.map((item) => `${item.path}: ${item.message}`).join("; ")})`);
ok(["tip", "remote", "ahead", "orphan"].every((name) => head(name) === headsBefore[name]), "none of them changes what is checked out");
ok(git(sub("tip"), "branch", "--show-current") === "main" && git(sub("remote"), "rev-parse", "--abbrev-ref", "@{upstream}") === "origin/main", "tip is on main; remote got a main tracking origin/main");
ok(git(sub("ahead"), "branch", "--show-current") === "main" && git(sub("ahead"), "log", "-1", "--format=%s") === "on detached 2", "main now holds the commits made while detached");
ok(git(sub("orphan"), "branch", "--show-current") === of("orphan").branch, "the orphaned commit is on its new branch");
ok(!result("behind") && !git(sub("behind"), "branch", "--show-current"), "what was not chosen stays as it was");

const tipResults = await fixDetached(app, [of("behind"), of("dirty")]);
ok(tipResults[0].status === "ok" && head("behind") === git(sub("behind"), "rev-parse", "main") && git(sub("behind"), "branch", "--show-current") === "main", "checking out the branch tip, when chosen, moves to main");
ok(/parent records another commit/.test(tipResults[0].message), "and says the parent now sees it as moved");
ok(tipResults[1].status === "skipped" && /local changes/.test(tipResults[1].message) && fs.readFileSync(path.join(sub("dirty"), "f.txt"), "utf8") === "edited\n", "with local changes it is skipped and the changes stay");
ok((await fixDetached(app, [of("tip")]))[0].status === "skipped", "running a fix twice does nothing the second time");
ok((await detachedPlan(app)).map((item) => item.path).join() === "dirty", "afterwards only the submodule with local changes is still detached");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule detached: ${checks} checks passed`);
