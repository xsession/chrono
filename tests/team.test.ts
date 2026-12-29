// Team view: recent authors and their unmerged branches, the files they share
// with your own changes, and whether merging them would conflict.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-team-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config") });
delete process.env.GIT_CONFIG_COUNT;
for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
const { teamActivity, sharePatch } = await import("../server/src/team.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);

const bare = path.join(temp, "remote.git");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
const clone = (name: string, user: string) => {
  const dir = path.join(temp, name);
  execFileSync("git", ["clone", "-q", bare, dir], { stdio: "pipe" });
  git(dir, "config", "user.name", user); git(dir, "config", "user.email", `${user.toLowerCase()}@example.test`);
  return dir;
};
const commit = (dir: string, message: string) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", message); };

const mine = clone("mine", "Me");
write(mine, "shared.txt", "one\ntwo\nthree\n"); write(mine, "calm.txt", "calm\n"); write(mine, "other.txt", "other\n");
commit(mine, "base"); git(mine, "push", "-q", "origin", "main");

// Ana: a branch that changes the same line of shared.txt as I will, and one that is merged already.
const ana = clone("ana", "Ana");
git(ana, "checkout", "-qb", "feature/ana"); write(ana, "shared.txt", "one\ntwo by ana\nthree\n"); write(ana, "ana.txt", "ana\n"); commit(ana, "Ana changes shared and adds ana.txt");
git(ana, "push", "-q", "origin", "feature/ana");
// Ben: a branch that touches the same file in another place, and one with other files only.
const ben = clone("ben", "Ben");
git(ben, "checkout", "-qb", "feature/ben"); write(ben, "shared.txt", "one\ntwo\nthree\nfour by ben\n"); commit(ben, "Ben appends to shared");
git(ben, "push", "-q", "origin", "feature/ben");
git(ben, "checkout", "-q", "main"); git(ben, "checkout", "-qb", "docs/ben"); write(ben, "other.txt", "other by ben\n"); commit(ben, "Ben edits other");
git(ben, "push", "-q", "origin", "docs/ben");

// Me: my own branch changing line two of shared.txt, and an uncommitted change to calm.txt.
git(mine, "fetch", "-q", "origin");
git(mine, "checkout", "-qb", "feature/mine"); write(mine, "shared.txt", "one\ntwo by me\nthree\n"); commit(mine, "I change shared");
write(mine, "calm.txt", "calm, edited\n");

const team = await teamActivity(mine, 30);
eq([team.base, team.current, team.me.email], ["origin/main", "feature/mine", "me@example.test"], "the base branch, my branch and who I am");
eq(team.myFiles, ["calm.txt", "shared.txt"], "my files: committed on my branch and not committed yet");
eq(team.members.map((member) => [member.name, member.me]), [["Me", true], ["Ana", false], ["Ben", false]], "me first, then the teammate whose work would conflict, then the others");
const anaBranch = team.members[1].branches[0];
eq([anaBranch.name, anaBranch.remote, anaBranch.ahead, anaBranch.fileCount], ["origin/feature/ana", true, 1, 2], "a teammate's branch: only on the remote, one commit ahead, two files");
eq([anaBranch.overlap, anaBranch.conflicts], [["shared.txt"], ["shared.txt"]], "the file we both change, and that merging it would conflict");
const benBranches = Object.fromEntries(team.members[2].branches.map((branch) => [branch.name, branch]));
eq([benBranches["origin/feature/ben"].overlap, benBranches["origin/feature/ben"].conflicts], [["shared.txt"], []], "the same file in another place: an overlap that merges cleanly");
eq([benBranches["origin/docs/ben"].overlap, benBranches["origin/docs/ben"].conflicts], [[], null], "a branch with other files only is not checked");
eq(team.members[0].branches, [], "my checked-out branch is not listed as work of a teammate");
ok(team.members.every((member) => member.commits > 0 && member.lastActive), "everybody has a commit count and a last-active date");
ok(team.predicted, "conflicts were checked");

// A branch that is in the base already disappears.
git(ana, "checkout", "-q", "main"); git(ana, "merge", "-q", "--no-ff", "-m", "merge ana", "feature/ana"); git(ana, "push", "-q", "origin", "main");
git(mine, "fetch", "-q", "origin");
const later = await teamActivity(mine, 30);
eq(later.members.find((member) => member.name === "Ana")?.branches ?? [], [], "a merged branch is no longer work in progress");

// Sharing my work as a patch.
const working = await sharePatch(mine, "working");
ok(working.text.includes("calm, edited") && !working.text.includes("two by me") && working.files === 1, "a patch of what is not committed yet");
const branch = await sharePatch(mine, "branch");
ok(branch.text.includes("two by me") && branch.name === "feature_mine-branch.patch", "a patch of my branch against the base");
git(mine, "checkout", "-q", "--", "calm.txt");
await assert.rejects(() => sharePatch(mine, "working"), /no uncommitted changes/); checks += 1; console.log("  ok  nothing to share is said so");

// Nobody else, no remote: an empty team, not an error.
const solo = path.join(temp, "solo");
fs.mkdirSync(solo); git(solo, "init", "-q", "-b", "main"); git(solo, "config", "user.name", "Me"); git(solo, "config", "user.email", "me@example.test");
write(solo, "a.txt", "a\n"); commit(solo, "first");
const alone = await teamActivity(solo, 30);
eq([alone.members.length, alone.members[0].me, alone.base], [1, true, null], "a repository of one: only me, no base branch");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`team: ${checks} checks passed`);
