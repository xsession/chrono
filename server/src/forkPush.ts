// Push to your fork when the repository itself refuses you.
//
// A push to someone else's GitHub repository (a submodule's upstream above
// all) answers 403 "Permission denied". Instead of failing, Chrono pushes the
// branch to your fork of that repository:
//
//   1. a remote of this repository that already points at your fork (or, with
//      no GitHub token, any other remote of the same repository name),
//   2. else your fork on GitHub (found through the API with your token),
//   3. else a new fork, created in your account.
//
// The fork is added as a remote (named after your account) when it is not one
// yet, the branch is pushed there, and the fork becomes the branch's push
// remote (branch.<name>.pushRemote): pulls still come from the original
// repository, pushes go to your fork.

import { runGit } from "./lib/git.ts";

export interface ForkPushResult {
  ok: boolean;
  /** what happened, for the push log */
  message: string;
  /** the remote pushed to, when ok */
  remote?: string;
}

/** git's answer for "you may not write to this repository". */
export function isPermissionDenied(stderr: string): boolean {
  return /\b403\b|permission to \S+ denied|write access to repository not granted|you do not have permission|denied to \S+/i.test(stderr);
}

type Remote = { name: string; url: string };

/** Remotes with their URLs as configured (before url.<base>.insteadOf). */
async function remotesOf(dir: string): Promise<Remote[]> {
  const output = (await runGit(dir, ["config", "--get-regexp", "^remote\\..*\\.(push)?url$"])).stdout;
  const seen = new Map<string, string>();
  for (const line of output.split("\n")) {
    const match = /^remote\.(.+)\.(pushurl|url) (.+)$/.exec(line.trim());
    if (match && (match[2] === "pushurl" || !seen.has(match[1]))) seen.set(match[1], match[3]);
  }
  return [...seen].map(([name, url]) => ({ name, url }));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Pushes `branch` of the repository at `dir` to your fork of `refusedRemote`'s
 *  repository, finding or creating that fork. `retryDelayMs` is the wait
 *  between attempts while GitHub is still copying a new fork. */
export async function pushToFork(dir: string, branch: string, refusedRemote: string, options: { retryDelayMs?: number } = {}): Promise<ForkPushResult> {
  const { parseRemote } = await import("./features.ts");
  const remotes = await remotesOf(dir);
  const refused = remotes.find((remote) => remote.name === refusedRemote);
  const target = refused ? parseRemote(refused.url) : null;
  if (!refused || !target || target.provider !== "github") {
    return { ok: false, message: "you cannot push to this remote, and Chrono can find or create forks only on GitHub: push to a fork of your own (Forks & upstreams)" };
  }
  const label = `${target.owner}/${target.repository}`;
  const sameRepository = (remote: Remote) => {
    const parsed = parseRemote(remote.url);
    return parsed !== null && parsed.host === target.host && remote.name !== refusedRemote && parsed.owner.toLowerCase() !== target.owner.toLowerCase() ? parsed : null;
  };

  const { resolveToken } = await import("./hosting.ts");
  const token = await resolveToken(undefined, target.host);
  let forkRemote: Remote | null = null;
  let created = false;
  if (token) {
    const github = await import("./github.ts");
    // CHRONO_GITHUB_API is for tests: a stand-in for api.github.com.
    const apiBase = process.env.CHRONO_GITHUB_API || target.apiBase;
    const host = { apiBase, owner: target.owner, repository: target.repository };
    let me: string;
    try { me = (await github.account(apiBase, token)).login; } catch (error) {
      return { ok: false, message: `you cannot push to ${label}, and GitHub did not accept the saved token to look for your fork (${(error as Error).message})` };
    }
    // 1. a remote that already points at a repository of yours
    forkRemote = remotes.find((remote) => sameRepository(remote)?.owner.toLowerCase() === me.toLowerCase()) ?? null;
    if (!forkRemote) {
      // 2. your fork on GitHub, 3. or a new one
      let fork;
      try {
        fork = (await github.forks(host, token)).mine;
        if (!fork) { fork = await github.createFork(host, token); created = true; }
      } catch (error) {
        return { ok: false, message: `you cannot push to ${label}, and Chrono could not find or create your fork: ${(error as Error).message}` };
      }
      const ssh = /^(git@|ssh:\/\/)/.test(refused.url);
      const url = ssh ? fork.sshUrl : fork.cloneUrl;
      const existing = remotes.find((remote) => remote.url.replace(/\.git$/, "").toLowerCase() === url.replace(/\.git$/, "").toLowerCase());
      if (existing) forkRemote = existing;
      else {
        const names = new Set(remotes.map((remote) => remote.name));
        const name = [me, "fork", `${me}-fork`].find((candidate) => !names.has(candidate)) ?? `fork-${Date.now()}`;
        const added = await runGit(dir, ["remote", "add", name, url]);
        if (added.code !== 0) return { ok: false, message: `could not add your fork ${fork.fullName} as a remote: ${added.stderr.trim()}` };
        forkRemote = { name, url };
      }
    }
  } else {
    // No token: a remote of the same repository under another owner is most
    // likely your fork; pushing there is the only way to know.
    forkRemote = remotes.find((remote) => sameRepository(remote) !== null) ?? null;
    if (!forkRemote) return { ok: false, message: `you cannot push to ${label}: add a GitHub token in Settings → Hosting connections so Chrono can find or create your fork, or add your fork as a remote (Forks & upstreams)` };
  }

  // A new fork takes GitHub a few seconds to copy; its URL answers
  // "not found" until then.
  const attempts = created ? 8 : 1;
  let last = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(options.retryDelayMs ?? 5000);
    const pushed = await runGit(dir, ["push", "--recurse-submodules=check", forkRemote.name, `refs/heads/${branch}:refs/heads/${branch}`]);
    if (pushed.code === 0) {
      await runGit(dir, ["config", `branch.${branch}.pushRemote`, forkRemote.name]);
      return { ok: true, remote: forkRemote.name, message: `${label} refused the push, so ${branch} went to your ${created ? "new " : ""}fork (remote ${forkRemote.name}); its pushes go there from now on` };
    }
    const lines = pushed.stderr.trim().split("\n").map((line) => line.trim());
    last = lines.find((line) => /\[(remote )?rejected\]/.test(line)) ?? lines.find((line) => /^fatal:/.test(line)) ?? lines.filter((line) => /^(error|remote):/.test(line)).shift() ?? pushed.stderr.trim();
    if (/non-fast-forward|fetch first/.test(last)) last += ` (your fork's ${branch} has commits this one does not: pull them from ${forkRemote.name} first)`;
    if (!/not found|does not appear to be a git repository|could not read from remote/i.test(last)) break;
  }
  return { ok: false, message: `you cannot push to ${label}, and pushing to your fork (remote ${forkRemote.name}) failed too: ${last}` };
}
