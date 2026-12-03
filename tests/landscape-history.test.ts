// Landscape history: file sizes through the repository's history for the
// map's time slider — files appear, grow, shrink and go; submodule files are
// on the same time axis; long histories start from a baseline point.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-lshist-")));
Object.assign(process.env, {
  HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"),
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t",
});
const { landscapeHistory } = await import("../server/src/landscapeHistory.ts");

let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const day = 86400;
const start = 1_700_000_000;
let clock = 0;
const commit = (dir: string, message: string) => {
  clock += 1;
  const when = `@${start + clock * day} +0000`;
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", message], { env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
};
const write = (dir: string, file: string, lines: number) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") + "\n"); };

// A library that becomes a submodule.
const lib = path.join(temp, "lib");
execFileSync("git", ["init", "-q", "-b", "main", lib]);
write(lib, "util.py", 5); commit(lib, "lib 1");

const repo = path.join(temp, "app");
execFileSync("git", ["init", "-q", "-b", "main", repo]);
write(repo, "src/main.ts", 10); commit(repo, "start");                       // snapshot 1 (lib 1 is 0)
write(repo, "src/main.ts", 25); write(repo, "docs/guide.md", 4); commit(repo, "grow, add docs");
write(repo, "old/legacy.js", 8); fs.writeFileSync(path.join(repo, "logo.png"), Buffer.from([0, 1, 2, 0])); write(repo, "notes.weird", 3); commit(repo, "legacy");
fs.rmSync(path.join(repo, "old"), { recursive: true }); write(repo, "src/main.ts", 20); commit(repo, "drop legacy, shrink main");
execFileSync("git", ["-C", repo, "submodule", "add", "-q", lib, "vendor/lib"]); commit(repo, "add lib");
write(lib, "util.py", 9); commit(lib, "lib 2");
execFileSync("git", ["-C", path.join(repo, "vendor/lib"), "pull", "-q", "origin", "main"]); commit(repo, "bump lib");

const history = await landscapeHistory(repo);
const at = (file: string, k: number) => { const h = history.files[file]?.h ?? []; let v = 0; for (const [i, n] of h) if (i <= k) v = n; return v; };
const index = (subject: string) => history.snapshots.findIndex((snap) => snap.subject === subject);
ok(history.snapshots.length === history.commits && history.commits === 8 && !history.capped, `every commit is a point: ${history.commits} commits (app and submodule)`);
ok(history.snapshots.every((snap, i) => i === 0 || snap.t >= history.snapshots[i - 1].t), "points are in time order across repositories");
ok(at("src/main.ts", index("start")) === 10 && at("src/main.ts", index("grow, add docs")) === 25 && at("src/main.ts", index("drop legacy, shrink main")) === 20, "a file grows and shrinks");
ok(at("docs/guide.md", index("start")) === 0 && at("docs/guide.md", index("grow, add docs")) === 4, "a file (and its folder) appears when it is added");
ok(at("old/legacy.js", index("legacy")) === 8 && at("old/legacy.js", index("drop legacy, shrink main")) === 0, "a deleted file goes back to 0 and stays in the data");
ok(!history.files["logo.png"] && !history.files["notes.weird"], "binary files and kinds the map does not show are left out");
ok(history.files["src/main.ts"].lang === "TypeScript" && history.files["old/legacy.js"].lang === "JavaScript", "languages for files that are gone");
ok(at("vendor/lib/util.py", index("lib 1")) === 5 && at("vendor/lib/util.py", index("lib 2")) === 9, "submodule files under their superproject path, on the same time axis");
ok(history.snapshots.some((snap) => snap.repo === "vendor/lib") && history.snapshots.at(-1)!.subject === "bump lib", "points name their repository; the last is the newest commit");
const mainPoints = history.files["src/main.ts"].h;
ok(mainPoints.every((point, i) => i === 0 || point[1] !== mainPoints[i - 1][1]), "only changes in size are sent");

// Long history: older commits fold into a baseline point.
const capped = await landscapeHistory(repo, { maxCommits: 2 });
const baseline = capped.snapshots.findIndex((snap) => /everything before/.test(snap.subject));
ok(capped.capped && baseline >= 0 && capped.snapshots.slice(0, baseline).every((snap) => snap.repo === "vendor/lib"), "a capped history starts the repository with a baseline point");
const first = (file: string) => capped.files[file]?.h[0];
ok(first("src/main.ts")?.[0] === baseline && first("src/main.ts")?.[1] === 20, "the baseline has every file's size at that point");
ok(!capped.files["old/legacy.js"], "files gone before the baseline are not there");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`landscape history: ${checks} checks passed`);
