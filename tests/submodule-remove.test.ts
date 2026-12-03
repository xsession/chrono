// Removing a submodule: gitlink, .gitmodules entry, config, checkout and
// .git/modules data all go, the removal is staged, nested submodules go
// with it, and local work blocks it unless forced.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeSubmodule, submoduleRemovalCheck, submoduleTree } from "../server/src/submodules.ts";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-subrm-")));
const config = { GIT_CONFIG_NOSYSTEM: "1", HOME: temp, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
Object.assign(process.env, config);
const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t", ...config };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const rejects = async (promise: Promise<unknown>, pattern: RegExp, message: string) => { await assert.rejects(promise, pattern); checks += 1; console.log(`  ok  ${message}`); };

const upstream = (name: string, subs: Array<[string, string]> = []) => {
  const dir = path.join(temp, `${name}.src`);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "f.txt"), `${name}\n`);
  git(dir, "add", "."); git(dir, "commit", "-qm", name);
  for (const [where, from] of subs) { git(dir, "submodule", "add", "-q", path.join(temp, `${from}.git`), where); git(dir, "commit", "-qm", `add ${where}`); }
  execFileSync("git", ["clone", "-q", "--bare", dir, path.join(temp, `${name}.git`)], { env });
};
upstream("leaf");
upstream("mid", [["lib/leaf", "leaf"]]);
upstream("a");
upstream("b");
upstream("top", [["lib/a", "a"], ["lib/b", "b"], ["src/mid", "mid"]]);
let n = 0;
const fresh = () => { const dir = path.join(temp, `top${++n}`); execFileSync("git", ["clone", "-q", "--recurse-submodules", path.join(temp, "top.git"), dir], { env }); return dir; };
const exists = (file: string) => fs.existsSync(file);
const modules = (root: string) => { try { return git(root, "config", "-f", ".gitmodules", "--get-regexp", "path").trim(); } catch { return ""; } };
const staged = (root: string) => git(root, "diff", "--cached", "--name-status").trim();

// 1. A clean submodule goes completely; the removal is staged, not committed.
{
  const root = fresh();
  const check = await submoduleRemovalCheck(root, "lib/a");
  ok(check.initialized && check.risks.length === 0 && check.gitDir?.endsWith(path.join(".git", "modules", "lib", "a")), "clean submodule: no risks, its .git/modules data is found");
  const message = await removeSubmodule(root, "lib/a");
  ok(/Removed submodule lib\/a/.test(message) && /staged/.test(message), "removal reports it is staged");
  ok(!git(root, "ls-files", "--", "lib/a").trim(), "gitlink removed from the index");
  ok(!modules(root).includes("lib/a") && modules(root).includes("lib/b"), ".gitmodules keeps only the other submodules");
  ok(!exists(path.join(root, "lib/a")) && !exists(path.join(root, ".git/modules/lib/a")), "checkout and .git/modules data deleted");
  ok(!git(root, "config", "--get-regexp", "^submodule\\.").includes("lib/a"), "no submodule.lib/a left in .git/config");
  ok(/^D\tlib\/a$/m.test(staged(root)) && /^M\t\.gitmodules$/m.test(staged(root)), "deletion and .gitmodules change are staged");
  ok(git(root, "rev-parse", "HEAD") === git(path.join(temp, "top.git"), "rev-parse", "HEAD"), "nothing committed");
  ok((await submoduleTree(root)).nodes.every((node) => node.path !== "lib/a"), "submodule tree no longer lists it");
}

// 2. Local work in a nested submodule blocks removal unless forced; nested ones go too.
{
  const root = fresh();
  fs.appendFileSync(path.join(root, "src/mid/lib/leaf/f.txt"), "dirty\n");
  const check = await submoduleRemovalCheck(root, "src/mid");
  ok(check.nested.includes("src/mid/lib/leaf"), "nested submodules are listed");
  ok(check.risks.some((risk) => risk.startsWith("src/mid/lib/leaf:") && /uncommitted/.test(risk)), "dirty nested submodule is a risk");
  await rejects(removeSubmodule(root, "src/mid"), /would lose local work/, "removal refused without force");
  ok(exists(path.join(root, "src/mid/lib/leaf/f.txt")), "refused removal changed nothing");
  await removeSubmodule(root, "src/mid", true);
  ok(!exists(path.join(root, "src/mid")) && !exists(path.join(root, ".git/modules/src/mid")), "forced removal deletes it and its nested data");
}

// 3. Commits on no remote and stashes are risks.
{
  const root = fresh();
  const sub = path.join(root, "lib/b");
  git(sub, "switch", "-q", "-c", "work");
  fs.writeFileSync(path.join(sub, "new.txt"), "x\n");
  git(sub, "add", "."); git(sub, "commit", "-qm", "local");
  ok((await submoduleRemovalCheck(root, "lib/b")).risks.some((risk) => /1 commit\(s\) on no remote/.test(risk)), "unpushed commit is a risk");
  const other = path.join(root, "lib/a");
  fs.appendFileSync(path.join(other, "f.txt"), "stash me\n");
  git(other, "stash", "-q");
  ok((await submoduleRemovalCheck(root, "lib/a")).risks.some((risk) => /stashed/.test(risk)), "stash is a risk");
}

// 4. A submodule nested in another: the removal is staged in its parent submodule.
{
  const root = fresh();
  const message = await removeSubmodule(root, "src/mid/lib/leaf");
  ok(/staged in src\/mid/.test(message), "message names the parent submodule");
  ok(/^D\tlib\/leaf$/m.test(staged(path.join(root, "src/mid"))), "removal staged in the parent submodule");
  ok(!exists(path.join(root, "src/mid/lib/leaf")), "nested checkout deleted");
}

// 5. An uninitialized submodule with leftover data; removing the last one drops .gitmodules.
{
  const root = fresh();
  git(root, "submodule", "deinit", "-q", "-f", "--", "lib/a");
  const check = await submoduleRemovalCheck(root, "lib/a");
  ok(!check.initialized && check.gitDir !== null, "deinitialized submodule still has data to delete");
  await removeSubmodule(root, "lib/a");
  ok(!exists(path.join(root, ".git/modules/lib/a")), "its leftover data is deleted");
  await removeSubmodule(root, "lib/b");
  await removeSubmodule(root, "src/mid");
  ok(!exists(path.join(root, ".gitmodules")) && /^D\t\.gitmodules$/m.test(staged(root)), "removing the last submodule removes .gitmodules");
}

// 6. Unstaged edits in .gitmodules (git rm and deinit refuse these) stay
//    unstaged; only the submodule's entry is staged away.
{
  const root = fresh();
  fs.appendFileSync(path.join(root, ".gitmodules"), "# my note\n");
  await removeSubmodule(root, "lib/a");
  ok(!git(root, "ls-files", "--", "lib/a").trim() && !exists(path.join(root, "lib/a")), "removed despite an unstaged .gitmodules edit");
  const index = git(root, "show", ":.gitmodules");
  ok(!index.includes("lib/a") && index.includes("lib/b") && !index.includes("my note"), "staged .gitmodules drops only the entry, not the unstaged edit");
  const work = fs.readFileSync(path.join(root, ".gitmodules"), "utf8");
  ok(!work.includes("lib/a") && work.includes("# my note"), "working .gitmodules keeps the user's edit");
}

// 7. A submodule whose name differs from its path.
{
  const root = fresh();
  fs.mkdirSync(path.join(root, "vendor"));
  git(root, "mv", "lib/b", "vendor/b");
  git(root, "commit", "-qm", "move b");
  ok(git(root, "config", "-f", ".gitmodules", "--get", "submodule.lib/b.path").trim() === "vendor/b", "setup: name lib/b, path vendor/b");
  ok((await submoduleRemovalCheck(root, "vendor/b")).gitDir?.endsWith(path.join("modules", "lib", "b")), "data found by the submodule's name");
  await removeSubmodule(root, "vendor/b");
  ok(!exists(path.join(root, "vendor/b")) && !exists(path.join(root, ".git/modules/lib/b")) && !modules(root).includes("vendor/b"), "renamed submodule removed completely");
}

// 8. An old-style submodule with its own .git folder.
{
  const root = fresh();
  const sub = path.join(root, "lib/a");
  fs.rmSync(sub, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", path.join(temp, "a.git"), sub], { env });
  ok(fs.statSync(path.join(sub, ".git")).isDirectory(), "setup: submodule has a .git folder");
  await removeSubmodule(root, "lib/a");
  ok(!exists(sub) && !git(root, "ls-files", "--", "lib/a").trim(), "old-style submodule removed");
}

// 9. Bad targets.
{
  const root = fresh();
  await rejects(removeSubmodule(root, "../x"), /relative/, "path outside the repository refused");
  await rejects(removeSubmodule(root, "f.txt"), /not a submodule/, "ordinary file refused");
}

fs.rmSync(temp, { recursive: true, force: true });
console.log(`submodule remove: ${checks} checks passed`);
