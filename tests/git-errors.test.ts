// Git error messages: the real errors, labelled with their submodule, without
// the progress chatter of a recursive fetch.
import assert from "node:assert/strict";
import { gitErrorText } from "../server/src/lib/git.ts";

let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };

const fetch = [
  "Fetching submodule externals/openFPGALoader",
  "Fetching submodule externals/openFPGALoader/externals/libwdi",
  "remote: Repository not found.",
  "fatal: repository 'https://github.com/xsesion/libwdi.git/' not found",
  "Fetching submodule externals/openFPGALoader/externals/xilinx-usb-driver",
  "Errors during submodule fetch:",
  "\texternals/libwdi",
  "Fetching submodule externals/openocd",
  "From https://github.com/xsession/openocd",
  " * [new branch]      feature    -> origin/feature",
  "   1a2b3c4..5d6e7f8  master     -> origin/master",
  " - [deleted]         (none)     -> origin/old",
  "remote: Enumerating objects: 5, done.",
  "Receiving objects: 100% (5/5), done.",
  "Fetching submodule externals/renode",
  "Fetching submodule externals/renode/lib/AntShell",
  "Errors during submodule fetch:",
  "\texternals/openFPGALoader",
].join("\n");
const text = gitErrorText(fetch);
ok(text.startsWith("[externals/openFPGALoader/externals/libwdi] remote: Repository not found. fatal: repository 'https://github.com/xsesion/libwdi.git/' not found"), `the failing submodule and its error come first (${text})`);
ok(!/Fetching submodule|From https|\[new branch\]|->|Enumerating|Receiving/.test(text), "progress lines and ref updates are dropped");
ok(/Errors during submodule fetch: externals\/libwdi/.test(text) && /Errors during submodule fetch: externals\/openFPGALoader/.test(text), "git's list of failed submodules is kept");
ok(/check that URL/.test(text), "a missing repository gets a hint about the URL");

const push = "To https://github.com/x/y.git\n ! [rejected]        master -> master (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/x/y.git'\nhint: Updates were rejected because the tip of your current branch is behind";
ok(/! \[rejected\] master -> master \(non-fast-forward\)/.test(gitErrorText(push)) && /error: failed to push/.test(gitErrorText(push)), "push rejections are kept");
ok(gitErrorText("fatal: not a git repository (or any of the parent directories): .git") === "fatal: not a git repository (or any of the parent directories): .git", "a plain error is unchanged");
ok(gitErrorText("Fetching submodule a\nFetching submodule b") === "Fetching submodule a Fetching submodule b", "with nothing but progress, the last lines are shown rather than nothing");

// Locks held by another git program: explained, retried, and Chrono's own
// read-only commands no longer take them.
{
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { runGit, checked } = await import("../server/src/lib/git.ts");
  const message = gitErrorText("fatal: Unable to create '/repo/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository");
  ok(/Another git program is using this repository right now/.test(message) && /\/repo\/\.git\/index\.lock/.test(message), "a held index.lock is explained, naming the file");

  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-lock-")));
  const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" };
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  execFileSync("git", ["-C", repo, "add", "."], { env }); execFileSync("git", ["-C", repo, "commit", "-qm", "a"], { env });
  const lock = path.join(repo, ".git", "index.lock");
  fs.writeFileSync(lock, "");
  setTimeout(() => fs.rmSync(lock, { force: true }), 400);
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  const added = await runGit(repo, ["add", "b.txt"]);
  ok(added.code === 0 && execFileSync("git", ["-C", repo, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim() === "b.txt", "git add waits out a lock another process releases");

  fs.writeFileSync(lock, "");
  const stuck = await checked(repo, ["add", "a.txt"]).then(() => "", (error: Error) => error.message);
  ok(/Another git program is using this repository/.test(stuck), "a lock that stays is reported clearly after the retries");
  fs.rmSync(lock, { force: true });

  // Status must not rewrite the index (that fed the watcher and held the lock).
  const index = path.join(repo, ".git", "index");
  const touched = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(repo, "a.txt"), touched, touched);
  const before = fs.statSync(index).mtimeMs;
  await runGit(repo, ["status", "--porcelain"]);
  ok(fs.statSync(index).mtimeMs === before, "Chrono's status leaves the index alone (GIT_OPTIONAL_LOCKS=0)");
  fs.rmSync(repo, { recursive: true, force: true });
}

// No login: GIT_TERMINAL_PROMPT=0 turns git's prompt into "could not read Username".
{
  const text = gitErrorText("fatal: could not read Username for 'https://github.com': terminal prompts disabled\n");
  ok(/needs a login for github\.com/.test(text) && /Settings → Hosting connections/.test(text), "a missing login says where to add a token");
  ok(/was refused/.test(gitErrorText("remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/x/y.git/'\n")), "a refused login says to check the saved token");
}

// "Push with submodules" in a repository without submodules: a plain push.
{
  const { push } = await import("../server/src/gkOps.ts");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { default: os } = await import("node:os");
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-nosub-push-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  git(temp, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(temp, "clone", "-q", path.join(temp, "remote.git"), "work");
  const work = path.join(temp, "work");
  fs.writeFileSync(path.join(work, "a.txt"), "a\n");
  git(work, "add", "a.txt");
  git(work, "commit", "-qm", "first");
  const { readStream } = await import("../server/src/lib/streams.ts");
  const streamId = "nosubpush1";
  await push(work, { recurseSubmodules: true, streamId });
  const log = readStream(streamId, 0).text;
  ok(git(temp, "-C", "remote.git", "rev-parse", "main") === git(work, "rev-parse", "HEAD"), "push with submodules works in a repository without submodules");
  ok(!/Looking for submodules/.test(log), "and skips the submodule steps");
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log(`git errors: ${checks} checks passed`);
