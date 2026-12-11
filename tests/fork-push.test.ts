// Pushing to someone else's GitHub repository: the push is refused (403), so
// Chrono pushes to your fork instead, an existing one (a remote, or found on
// GitHub) or a new one it creates. Local bare repositories stand in for GitHub
// through url.<base>.insteadOf, and a small server for its API.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-fork-push-")));
const hub = path.join(temp, "github");
fs.mkdirSync(path.join(temp, "config"), { recursive: true });
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
delete process.env.GIT_CONFIG_COUNT;
fs.writeFileSync(path.join(temp, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${hub}/"]\n\tinsteadOf = https://github.com/\n[init]\n\tdefaultBranch = main\n`);

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const commit = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, "add", file); git(dir, "commit", "-qm", message); };

/** A repository on the fake GitHub; `locked` ones refuse pushes like GitHub does without access. */
const hubRepo = (owner: string, name: string, seed: string | null, locked = false) => {
  const bare = path.join(hub, owner, `${name}.git`);
  if (seed) git(temp, "clone", "-q", "--bare", seed, bare);
  else { fs.mkdirSync(bare, { recursive: true }); git(bare, "init", "-q", "--bare"); }
  if (locked) {
    const hook = path.join(bare, "hooks", "pre-receive");
    fs.writeFileSync(hook, `#!/bin/sh\necho "Permission to ${owner}/${name}.git denied to me." >&2\nexit 1\n`);
    fs.chmodSync(hook, 0o755);
  }
  return bare;
};

// The fake GitHub API: the account "me", forks of upstream repositories.
const forksCreated: string[] = [];
const json = (owner: string, name: string, extra: Record<string, unknown> = {}) => ({ full_name: `${owner}/${name}`, name, owner: { login: owner }, fork: false, clone_url: `https://github.com/${owner}/${name}.git`, ssh_url: `git@github.com:${owner}/${name}.git`, html_url: `https://github.com/${owner}/${name}`, default_branch: "main", ...extra });
const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://x");
  const send = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  if (url.pathname === "/user") return send(200, { login: "me" });
  const forksOf = /^\/repos\/([^/]+)\/([^/]+)\/forks$/.exec(url.pathname);
  if (forksOf) {
    const [, owner, name] = forksOf;
    if (request.method === "POST") {
      hubRepo("me", name, path.join(hub, owner, `${name}.git`));
      forksCreated.push(`${owner}/${name}`);
      return send(202, json("me", name, { fork: true, parent: { full_name: `${owner}/${name}` } }));
    }
    const mine = fs.existsSync(path.join(hub, "me", `${name}.git`));
    return send(200, mine ? [json("me", name, { fork: true })] : []);
  }
  const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (repo && fs.existsSync(path.join(hub, repo[1], `${repo[2]}.git`))) return send(200, json(repo[1], repo[2]));
  send(404, { message: "Not Found" });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.CHRONO_GITHUB_API = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const saveToken = (on: boolean) => fs.writeFileSync(path.join(temp, "config", "hosting.json"), JSON.stringify({ connections: on ? { "github.com": { token: "test-token" } } : {} }));

const { push } = await import("../server/src/gkOps.ts");
const { pushToFork, isPermissionDenied } = await import("../server/src/forkPush.ts");

try {
  ok(isPermissionDenied("remote: Permission to antmicro/renode-ui.git denied to xsession.\nfatal: unable to access 'https://github.com/antmicro/renode-ui.git/': The requested URL returned error: 403"), "GitHub's 403 is recognised");

  // Upstream projects of someone else: a UI library (with your fork already
  // added as a remote, like renode-ui) and a tool (no fork yet).
  const seed = (name: string) => { const dir = path.join(temp, `seed-${name}`); fs.mkdirSync(dir); git(dir, "init", "-q"); commit(dir, "f.txt", `${name}\n`, `${name} 1`); return dir; };
  hubRepo("them", "ui", seed("ui"), true);
  hubRepo("me", "ui", path.join(hub, "them", "ui.git"));
  hubRepo("them", "tool", seed("tool"), true);
  // Your own project, with both as submodules.
  const parentSeed = seed("parent");
  git(parentSeed, "submodule", "add", "-q", "https://github.com/them/ui.git", "ui");
  git(parentSeed, "submodule", "add", "-q", "https://github.com/them/tool.git", "tool");
  git(parentSeed, "commit", "-qm", "submodules");
  hubRepo("me", "parent", parentSeed);
  const work = path.join(temp, "work");
  git(temp, "clone", "-q", "--recurse-submodules", "https://github.com/me/parent.git", work);
  for (const sub of ["ui", "tool"]) git(path.join(work, sub), "switch", "-q", "main");
  git(path.join(work, "ui"), "remote", "add", "xsession", "https://github.com/me/ui.git");
  git(path.join(work, "ui"), "fetch", "-q", "xsession");
  commit(path.join(work, "ui"), "f.txt", "ui 2\n", "ui change");
  commit(path.join(work, "tool"), "f.txt", "tool 2\n", "tool change");
  git(work, "add", "ui", "tool");
  git(work, "commit", "-qm", "update submodules");

  // Push with submodules: both submodules are refused upstream.
  saveToken(true);
  await push(work, { recurseSubmodules: true });
  const at = (owner: string, name: string) => git(path.join(hub, owner, `${name}.git`), "rev-parse", "main");
  ok(at("me", "ui") === git(path.join(work, "ui"), "rev-parse", "HEAD"), "ui went to your existing fork (the remote xsession)");
  ok(git(path.join(work, "ui"), "config", "branch.main.pushRemote") === "xsession" && git(path.join(work, "ui"), "rev-parse", "--abbrev-ref", "main@{upstream}") === "origin/main", "and pushes go there from now on, pulls still come from upstream");
  ok(forksCreated.includes("them/tool") && at("me", "tool") === git(path.join(work, "tool"), "rev-parse", "HEAD"), "tool had no fork: one was created and the branch pushed to it");
  ok(git(path.join(work, "tool"), "remote", "get-url", "me").endsWith("/me/tool.git"), "the new fork is a remote named after your account");
  ok(at("me", "parent") === git(work, "rev-parse", "HEAD"), "then the parent was pushed, since the submodule commits are on a remote now");
  ok(at("them", "ui") !== git(path.join(work, "ui"), "rev-parse", "HEAD"), "nothing reached the repositories you cannot write to");

  // Next change: goes straight to the fork, no refusal first.
  commit(path.join(work, "ui"), "f.txt", "ui 3\n", "ui change 2");
  git(work, "add", "ui");
  git(work, "commit", "-qm", "ui again");
  await push(work, { recurseSubmodules: true });
  ok(at("me", "ui") === git(path.join(work, "ui"), "rev-parse", "HEAD") && forksCreated.length === 1, "the next push goes to the fork directly");

  // A plain push of a repository you cannot write to (opened on its own), no token:
  // the other remote of the same repository is tried.
  saveToken(false);
  const solo = path.join(temp, "solo");
  git(temp, "clone", "-q", "https://github.com/them/ui.git", solo);
  git(solo, "remote", "add", "mine", "https://github.com/me/ui.git");
  git(solo, "switch", "-q", "-c", "solo");
  git(solo, "branch", "-q", "--set-upstream-to", "origin/main");
  commit(solo, "g.txt", "solo\n", "solo change");
  await push(solo, {});
  ok(git(path.join(hub, "me", "ui.git"), "rev-parse", "solo") === git(solo, "rev-parse", "HEAD"), "without a token, the remote of the same repository under another owner is used");

  // No token and no such remote: a clear message, nothing else changes.
  const lone = path.join(temp, "lone");
  git(temp, "clone", "-q", "https://github.com/them/tool.git", lone);
  commit(lone, "h.txt", "x\n", "lone change");
  const result = await pushToFork(lone, "main", "origin");
  ok(!result.ok && /add a GitHub token/.test(result.message), "with no token and no fork remote it says how to fix it");

  // Picking the remote to push to (Push menu): remembered per branch.
  const { pushTarget } = await import("../server/src/gkOps.ts");
  const pick = path.join(temp, "pick");
  git(temp, "clone", "-q", "https://github.com/me/parent.git", pick);
  hubRepo("me", "backup", null);
  git(pick, "remote", "add", "backup", "https://github.com/me/backup.git");
  let target = await pushTarget(pick);
  ok(target.pushTo === "origin" && target.upstream === "origin/main" && target.remotes.map((remote) => remote.name).join() === "backup,origin", "push target: every remote, origin used by default");
  commit(pick, "p.txt", "pick\n", "pick change");
  await push(pick, { remote: "backup", remember: true });
  target = await pushTarget(pick);
  ok(target.pushTo === "backup" && at("me", "backup") === git(pick, "rev-parse", "HEAD") && target.upstream === "origin/main", "pushed to the chosen remote, remembered, still pulling from origin");
  commit(pick, "p.txt", "pick 2\n", "pick change 2");
  await push(pick, {});
  ok(at("me", "backup") === git(pick, "rev-parse", "HEAD"), "the plain Push button uses the chosen remote");
  await push(pick, { remote: "origin", remember: true });
  ok((await pushTarget(pick)).pushTo === "origin" && at("me", "parent") === git(pick, "rev-parse", "HEAD"), "choosing the remote it pulls from goes back to normal");
} finally {
  server.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`fork push: ${checks} checks passed`);
