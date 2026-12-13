// Fix-it: turns a failed git action into a cause, a plan and a button.
//
// `diagnose` reads the error text together with the state of the repository,
// and only reports what the repository confirms. Without an error it is a
// check-up: problems that will bite later (a submodule commit nobody can
// fetch, a shallow history, a lock left by a crash). `applyFix` checks again
// before it changes anything. Nothing here force pushes, deletes commits or
// rewrites commits that are already on the remote.

import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { AppError, invalidError } from "./lib/errors.ts";
import { checked, checkedStdout, gitErrorText, hasGitmodules, repositoryRoot, runGit } from "./lib/git.ts";
import { appendStream, finishStream, runGitStreaming } from "./lib/streams.ts";
import { predictConflicts } from "./features.ts";
import { pushTarget } from "./gkOps.ts";
import { takeSnapshot } from "./snapshots.ts";
import { initializedSubmodules, readModulesFile, submoduleBulk, walkGitlinks } from "./submodules.ts";

export interface Fix {
  /** what applyFix runs; "open_hosting" is a screen of the app instead */
  id: string;
  label: string;
  /** the plan, in order */
  steps: string[];
  params: Record<string, string>;
  /** run the failed action again afterwards */
  retry: boolean;
}
export interface Problem { id: string; title: string; cause: string; severity: "error" | "warning" | "info"; fixes: Fix[] }
export interface FixResult {
  message: string;
  /** a fix to run once the action was tried again (put stashed changes back) */
  after?: { fix: string; params: Record<string, string> };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const REJECTED = /\[rejected\][^[\]]*\((non-fast-forward|fetch first)\)|tip of your current branch is behind|remote contains work that you do not/i;
const STALE = /\[rejected\][^[\]]*\(stale info\)/i;
const LOGIN = /could not read (Username|Password)|Authentication failed|the login for \S+ was refused|Permission denied \(publickey/i;
const UNTRACKED = /untracked working tree files would be (overwritten|removed)/i;
const LOCAL = /local changes to the following files would be overwritten|commit your changes or stash them|You have unstaged changes|your index contains uncommitted changes/i;
const NO_UPSTREAM = /no tracking information for the current branch|has no upstream branch/i;
const SHALLOW = /shallow update not allowed|refusing to merge unrelated histories|no merge base|shallow/i;
const PIN = /not our ref|did not contain|reference is not a tree|unable to find current revision in submodule|Unable to checkout '[0-9a-f]+' in submodule|can\s*not be found on any remote/i;
// `git stash` says nothing at all when the index is locked.
const LOCK = /\.lock\b|failed \(exit code \d+\)/i;

/** `sub` (a path from the client) as a folder: the repository itself or one of its submodules. */
async function folderOf(root: string, sub: string): Promise<string> {
  if (!sub) return root;
  if (!(await initializedSubmodules(root)).includes(sub)) throw invalidError(`${sub} is not a checked-out submodule`);
  return path.join(root, sub);
}

/** The repository and the submodules the text talks about. */
async function mentioned(root: string, text: string): Promise<string[]> {
  if (!hasGitmodules(root)) return [""];
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return ["", ...(await initializedSubmodules(root)).filter((sub) => new RegExp(`(^|[^\\w./-])${escape(sub)}($|[^\\w/-])`).test(text) || text.includes(path.join(root, sub)))];
}

// --- Push rejected: the remote has commits this branch lacks ------------------

async function behindRemote(root: string, sub: string, retry: boolean): Promise<Problem | null> {
  const dir = path.join(root, sub);
  const target = await pushTarget(dir);
  if (!target.branch || !target.pushTo) return null;
  const name = target.upstream?.startsWith(`${target.pushTo}/`) ? target.upstream.slice(target.pushTo.length + 1) : target.branch;
  const theirs = `${target.pushTo}/${name}`;
  await runGit(dir, ["fetch", target.pushTo, name]);
  const counts = /^(\d+)\s+(\d+)/.exec((await runGit(dir, ["rev-list", "--left-right", "--count", `HEAD...refs/remotes/${theirs}`])).stdout.trim());
  if (!counts || counts[2] === "0") return null;
  const [ahead, behind] = [Number(counts[1]), Number(counts[2])];
  const where = sub ? ` (submodule ${sub})` : "";
  const title = `${theirs} has ${plural(behind, "commit")} you do not have${where}`;
  if ((await runGit(dir, ["merge-base", "HEAD", `refs/remotes/${theirs}`])).code !== 0) {
    const shallow = (await runGit(dir, ["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";
    return shallow ? null : { id: "unrelated", title, severity: "error", cause: `${target.branch} and ${theirs} share no history at all, so neither can be added to the other. Check that ${target.pushTo} is the right repository.`, fixes: [] };
  }
  const prediction = await predictConflicts(dir, "merge", `refs/remotes/${theirs}`, null);
  const conflicts = prediction.supported && !prediction.clean;
  const warn = conflicts ? [`Conflicts are likely in ${prediction.files.slice(0, 5).join(", ")}${prediction.files.length > 5 ? "…" : ""}: Chrono stops there so you can resolve them`] : [];
  const again = retry ? ["Push again"] : [];
  const params = { sub, remote: target.pushTo, name, branch: target.branch };
  const merges = Number((await runGit(dir, ["rev-list", "--merges", "--count", `refs/remotes/${theirs}..HEAD`])).stdout.trim()) > 0;
  const rebase: Fix = { id: "rebase_remote", label: "Put my commits on top", params, retry, steps: [`Rebase your ${plural(ahead, "commit")} onto ${theirs}`, ...warn, ...again] };
  const merge: Fix = { id: "merge_remote", label: ahead ? "Merge them in" : "Fast-forward", params, retry: retry && ahead > 0, steps: [ahead ? `Merge ${theirs} into ${target.branch} with a merge commit` : `Move ${target.branch} forward to ${theirs}`, ...warn, ...(ahead ? again : [])] };
  return {
    id: "behind", title, severity: "error",
    cause: `Someone pushed to ${theirs} since you last pulled, and git does not overwrite their commits. ${ahead ? `You have ${plural(ahead, "commit")} that ${ahead === 1 ? "is" : "are"} not there yet.` : "You have nothing new to push."}`,
    // Rebasing would flatten merge commits: merge first then.
    fixes: !ahead ? [merge] : merges ? [merge] : [rebase, merge],
  };
}

// --- Submodule commits the .gitmodules URL does not have ----------------------

const sameUrl = (a: string, b: string) => {
  const plain = (url: string) => url.trim().replace(/^[a-z+]+:\/\/(?:[^@/]*@)?/i, "").replace(/^[^@/\s]+@([^:/]+):/, "$1/").replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
  return plain(a) === plain(b);
};
/** A URL without the user name or token in it: .gitmodules is committed. */
const publicUrl = (url: string) => url.replace(/^(https?:\/\/)[^@/]*@/i, "$1");

async function remotesWith(dir: string, commit: string): Promise<string[]> {
  const names = (await runGit(dir, ["remote"])).stdout.split("\n").map((name) => name.trim()).filter(Boolean);
  const refs = (await runGit(dir, ["for-each-ref", "--format=%(refname)", "--contains", commit, "refs/remotes"])).stdout.split("\n").filter(Boolean);
  return names.filter((name) => refs.some((ref) => ref.startsWith(`refs/remotes/${name}/`)));
}

async function submodulePins(root: string, all: boolean, retry: boolean): Promise<Problem[]> {
  if (!hasGitmodules(root)) return [];
  const problems: Problem[] = [];
  const links = await walkGitlinks(root);
  for (const link of links) {
    const parent = link.parent ? path.join(root, link.parent) : root;
    const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
    const dir = path.join(root, link.path);
    const entry = (await readModulesFile(parent)).get(relative);
    if (!entry?.url) continue;
    const short = link.recorded.slice(0, 8);
    const missing: Problem = {
      id: "pin_missing", severity: "error", title: `${link.path}: commit ${short} cannot be downloaded`,
      cause: `The parent repository asks for commit ${short}, but ${publicUrl(entry.url)} does not have it. Whoever recorded it has not pushed it there, or pushed it to another repository. Asking them to push it is the real fix.`,
      fixes: [{ id: "update_remote", label: "Use the newest commit instead", retry: false, params: { sub: link.path }, steps: [`Check out the newest commit of ${link.path}'s branch`, "The parent then shows the submodule as changed; commit that if it works"] }],
    };
    if (!link.head) {
      // Not checked out. After a failed update its repository exists, without the commit.
      const gitDir = (await runGit(parent, ["rev-parse", "--git-path", `modules/${entry.name}`])).stdout.trim();
      if (all || !gitDir || !existsSync(path.resolve(parent, gitDir))) continue;
      if ((await runGit(null, ["--git-dir", path.resolve(parent, gitDir), "cat-file", "-e", `${link.recorded}^{commit}`])).code === 0) continue;
      problems.push(missing);
      continue;
    }
    let having = await remotesWith(dir, link.recorded);
    const urls = new Map<string, string>();
    for (const name of (await runGit(dir, ["remote"])).stdout.split("\n").map((value) => value.trim()).filter(Boolean)) urls.set(name, (await runGit(dir, ["remote", "get-url", name])).stdout.trim());
    // A relative URL (../lib.git) was resolved by git when the submodule was initialized.
    const wanted = /^\.\.?\//.test(entry.url) ? (await runGit(parent, ["config", "--get", `submodule.${entry.name}.url`])).stdout.trim() || entry.url : entry.url;
    const official = [...urls].filter(([, url]) => sameUrl(url, wanted)).map(([name]) => name);
    if (official.some((name) => having.includes(name))) continue;
    if (official.length) {
      await runGit(dir, ["fetch", official[0]]); // it may have arrived since the last fetch
      having = await remotesWith(dir, link.recorded);
      if (having.includes(official[0])) continue;
    }
    if (having.length) {
      const from = having.map((name) => ({ name, url: publicUrl(urls.get(name) ?? "") })).filter((remote) => remote.url && !/^(\.|\/|[A-Za-z]:[\\/])/.test(remote.url) || having.length === 1);
      problems.push({
        id: "pin_elsewhere", severity: "warning", title: `${link.path}: a fresh clone cannot get commit ${short}`,
        cause: `.gitmodules sends everyone to ${publicUrl(entry.url)}, but commit ${short} is only on ${having.join(", ")}. It works here because this copy already has it.`,
        fixes: from.map((remote) => ({ id: "point_url", label: `Use ${remote.name} in .gitmodules`, retry, params: { sub: link.path, remote: remote.name }, steps: [`Set the URL of ${link.path} to ${remote.url} in ${link.parent ? `${link.parent}/` : ""}.gitmodules`, "Commit and push that file so others get it", "Your submodule's own remotes stay as they are"] })),
      });
      continue;
    }
    // Checked out at some other commit, because the recorded one never arrived.
    if ((await runGit(dir, ["cat-file", "-e", `${link.recorded}^{commit}`])).code !== 0) { problems.push(missing); continue; }
    // On no remote at all. That is normal until the parent itself is pushed.
    const published = (await runGit(parent, ["rev-parse", "-q", "--verify", `@{upstream}:${relative}`])).stdout.trim() === link.recorded;
    if (!published && all) continue;
    problems.push({
      id: "pin_unpushed", severity: published ? "error" : "warning", title: `${link.path}: commit ${short} is on no remote`,
      cause: published ? `The parent repository is already pushed and points at commit ${short}, which exists only on this computer. Everyone else's submodule update fails.` : `The parent points at commit ${short}, which exists only on this computer, so git refuses to push the parent.`,
      fixes: [{ id: "push_submodule", label: `Push ${link.path}`, retry, params: { sub: link.path }, steps: [`Push the current branch of ${link.path}`, "If you may not write there, Chrono pushes to your fork", ...(retry ? ["Try again"] : [])] }],
    });
  }
  return problems;
}

// --- Shallow history ----------------------------------------------------------

async function shallowHistory(root: string, subs: string[], error: boolean): Promise<Problem | null> {
  const shallow: string[] = [];
  await Promise.all(subs.map(async (sub) => { if ((await runGit(path.join(root, sub), ["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true") shallow.push(sub); }));
  if (!shallow.length) return null;
  shallow.sort();
  const names = shallow.map((sub) => sub || "this repository");
  return {
    id: "shallow", severity: error ? "error" : "info",
    title: shallow.length === 1 ? `${names[0] === "this repository" ? "This repository" : names[0]} has only part of its history` : `${shallow.length} repositories have only part of their history`,
    cause: `A shallow clone holds only the newest commits. Older history is missing from the graph, and merging, comparing or pushing to another repository can fail.${shallow.length > 1 ? ` (${names.join(", ")})` : ""}`,
    fixes: [{ id: "unshallow", label: "Download the full history", retry: error, params: { subs: shallow.join("\n") }, steps: [`Fetch the missing commits${shallow.length > 1 ? " of each one" : ""} (this can be large)`, ...(error ? ["Try again"] : [])] }],
  };
}

// --- Lock files ---------------------------------------------------------------

const OLD_ENOUGH_MS = 60_000;

/** Git processes that may be using `root`, or null when that cannot be told apart from others. */
async function gitProcesses(root: string): Promise<string[]> {
  if (process.platform === "linux") {
    const found: string[] = [];
    for (const pid of await fs.readdir("/proc").catch(() => [] as string[])) {
      if (!/^\d+$/.test(pid)) continue;
      const command = (await fs.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
      if (!/(^|\/)git(-[a-z-]+)?$/.test(command[0] ?? "")) continue;
      const cwd = await fs.readlink(`/proc/${pid}/cwd`).catch(() => "");
      if (!cwd || `${cwd}/`.startsWith(`${root}/`) || command.some((part) => part === root || part.startsWith(`${root}/`))) found.push(`git ${command.slice(1).find((part) => /^[a-z-]+$/.test(part) && !part.startsWith("-")) ?? ""} (process ${pid})`);
    }
    return found;
  }
  const { execFile } = await import("node:child_process");
  const [program, args] = process.platform === "win32" ? ["tasklist", ["/FI", "IMAGENAME eq git.exe", "/NH"]] as const : ["ps", ["-A", "-o", "comm="]] as const;
  return new Promise((resolve) => execFile(program, [...args], (error, stdout) => {
    if (error) return resolve(["an unknown program"]);
    resolve(stdout.split("\n").map((line) => line.trim()).filter((line) => /(^|\/)git(\.exe)?(\s|$)/.test(line)));
  }));
}

/** `file` if it is a lock inside this repository's git folder. */
async function lockInside(root: string, file: string): Promise<{ file: string; age: number } | null> {
  const common = await fs.realpath(path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-common-dir"])).trim()));
  const folder = await fs.realpath(path.dirname(file)).catch(() => "");
  if (!file.endsWith(".lock") || !folder || !(folder === common || folder.startsWith(common + path.sep))) return null;
  const stat = await fs.lstat(file).catch(() => null);
  return stat?.isFile() ? { file, age: Date.now() - stat.mtimeMs } : null;
}

async function staleLocks(root: string, text: string | null): Promise<Problem[]> {
  const gitDir = path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-dir"])).trim());
  const named = text ? [...text.matchAll(/((?:[A-Za-z]:)?[\\/][^'"]*?\.lock)\b/g)].map((match) => match[1]) : [];
  const candidates = new Set([...named, ...["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"].map((name) => path.join(gitDir, name))]);
  const problems: Problem[] = [];
  for (const candidate of candidates) {
    const lock = await lockInside(root, candidate);
    if (!lock || (!text && lock.age < OLD_ENOUGH_MS)) continue;
    const name = path.basename(lock.file);
    const users = await gitProcesses(root);
    const free = !users.length && lock.age >= OLD_ENOUGH_MS;
    if (!free && !text) continue;
    problems.push({
      id: "lock", severity: "error", title: free ? `A crashed git left ${name} behind` : `Another git program is using this repository`,
      cause: free ? `${lock.file} is ${Math.round(lock.age / 60_000)} minutes old and no git program is using this repository. Until it is gone, git refuses to change anything.` : users.length ? `${users.join(", ")} is still running. Wait for it to finish, then try again.` : `${name} was made ${Math.round(lock.age / 1000)} seconds ago, so something may still be using it. Try again in a minute; if it is still there, Chrono can remove it.`,
      fixes: free ? [{ id: "remove_lock", label: "Remove the lock", retry: Boolean(text), params: { file: lock.file }, steps: [`Check again that no git program is running here`, `Delete ${name} (it holds nothing you need)`, ...(text ? ["Try again"] : [])] }] : [],
    });
  }
  return problems;
}

// --- Files in the way -----------------------------------------------------------

async function untrackedNamed(root: string, text: string): Promise<string[]> {
  const flat = ` ${text.replace(/\s+/g, " ")} `;
  const files = (await checkedStdout(root, ["ls-files", "--others", "-z"])).split("\0").filter(Boolean);
  return files.filter((file) => flat.includes(` ${file} `));
}

// ---------------------------------------------------------------------------

/** What is wrong, worst first. `error` is the failed action's label and message; null is a check-up. */
export async function diagnose(inputPath: string, error: string | null): Promise<Problem[]> {
  const root = await repositoryRoot(inputPath);
  const problems: Problem[] = [];
  if (error === null) {
    problems.push(...await staleLocks(root, null), ...await submodulePins(root, true, false));
    const shallow = await shallowHistory(root, ["", ...(hasGitmodules(root) ? await initializedSubmodules(root) : [])], false);
    if (shallow) problems.push(shallow);
    const rank = { error: 0, warning: 1, info: 2 };
    return problems.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }
  if (LOCK.test(error)) problems.push(...await staleLocks(root, error));
  if (REJECTED.test(error)) for (const sub of await mentioned(root, error)) { const found = await behindRemote(root, sub, true); if (found) problems.push(found); }
  if (STALE.test(error)) problems.push({ id: "stale", severity: "error", title: "The remote branch moved since you last looked", cause: "Someone pushed after your last fetch. Force pushing now would delete their commits, so git stopped. Fetch, look at the new commits in the graph, and force push again only if they really should go.", fixes: [] });
  if (PIN.test(error)) problems.push(...await submodulePins(root, false, true));
  if (SHALLOW.test(error)) { const found = await shallowHistory(root, await mentioned(root, error), true); if (found) problems.push(found); }
  if (LOGIN.test(error)) problems.push({
    id: "login", severity: "error", title: "The server did not accept your login",
    cause: /publickey/i.test(error) ? "The server does not know any of this computer's SSH keys. Add your key to your account there, or use an https address with an access token." : /could not read/i.test(error) ? "The server wants a login and Chrono has none saved for it." : "The saved access token was refused. It may have expired, been revoked, or lack write access.",
    fixes: [{ id: "open_hosting", label: "Open Hosting connections", retry: false, params: {}, steps: ["Add or replace the access token for this server", "Then run the action again"] }],
  });
  if (UNTRACKED.test(error)) {
    const files = await untrackedNamed(root, error);
    if (files.length) problems.push({
      id: "untracked", severity: "error", title: `${plural(files.length, "untracked file")} would be overwritten`,
      cause: `The commit you are switching to has its own ${files.slice(0, 5).join(", ")}${files.length > 5 ? "…" : ""}, and yours ${files.length === 1 ? "is" : "are"} not saved in git.`,
      fixes: [{ id: "set_aside", label: "Set my files aside", retry: true, params: { files: files.join("\n") }, steps: ["Keep a safety snapshot of those files", "Remove them from the folder", "Try again", "Get them back any time from Safety snapshots"] }],
    });
  } else if (LOCAL.test(error)) {
    const dirty = (await runGit(root, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"])).stdout.trim();
    if (dirty) problems.push({
      id: "local_changes", severity: "error", title: "Your uncommitted changes are in the way",
      cause: "The action has to change files you have edited, and git does not overwrite them.",
      fixes: [{ id: "stash", label: "Stash, try again, put back", retry: true, params: {}, steps: ["Stash your changes", "Try again", "Put your changes back on top"] }],
    });
  }
  if (NO_UPSTREAM.test(error)) {
    const target = await pushTarget(root);
    const branch = target.branch;
    const remotes = [target.pushTo, ...target.remotes.map((remote) => remote.name)].filter((name, index, list): name is string => Boolean(name) && list.indexOf(name) === index);
    for (const remote of branch ? remotes : []) {
      if ((await runGit(root, ["rev-parse", "-q", "--verify", `refs/remotes/${remote}/${branch}`])).code !== 0) continue;
      problems.push({ id: "upstream", severity: "error", title: `${branch} does not know which remote branch to follow`, cause: `There is a ${remote}/${branch}, but this branch is not connected to it.`, fixes: [{ id: "set_upstream", label: `Follow ${remote}/${branch}`, retry: true, params: { remote, branch: branch! }, steps: [`Connect ${branch} to ${remote}/${branch}`, "Try again"] }] });
      break;
    }
  }
  return problems;
}

const text = (params: Record<string, unknown>, name: string): string => {
  const value = params[name];
  if (typeof value !== "string" || value.startsWith("-") || value.includes("\0")) throw invalidError(`invalid ${name}`);
  return value;
};

/** Runs one fix. Everything it depends on is checked again first. */
export async function applyFix(inputPath: string, fix: string, params: Record<string, unknown>, streamId: string | null = null): Promise<FixResult> {
  const root = await repositoryRoot(inputPath);
  const run = async (dir: string, args: string[]): Promise<{ code: number; stderr: string; stdout: string }> => {
    if (!streamId) return runGit(dir, args);
    appendStream(streamId, `$ git ${args.join(" ")}\n`);
    return runGitStreaming(dir, args, streamId);
  };
  let code = 1;
  try {
    const result = await apply(root, fix, params, run);
    code = 0;
    return result;
  } finally {
    if (streamId) finishStream(streamId, code);
  }
}

async function apply(root: string, fix: string, params: Record<string, unknown>, run: (dir: string, args: string[]) => Promise<{ code: number; stderr: string; stdout: string }>): Promise<FixResult> {
  switch (fix) {
    case "rebase_remote":
    case "merge_remote": {
      const dir = await folderOf(root, text(params, "sub"));
      const branch = (await runGit(dir, ["branch", "--show-current"])).stdout.trim();
      if (branch !== text(params, "branch")) throw invalidError(`${text(params, "branch")} is no longer checked out`);
      const theirs = `${text(params, "remote")}/${text(params, "name")}`;
      await checked(dir, ["rev-parse", "--verify", `refs/remotes/${theirs}`]);
      const args = fix === "rebase_remote" ? ["rebase", "--autostash", theirs] : ["merge", "--autostash", "--no-edit", theirs];
      const out = await run(dir, args);
      const conflicts = (await runGit(dir, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout.split("\0").filter(Boolean);
      if (conflicts.length) throw new AppError("command", `Stopped for conflicts in ${conflicts.slice(0, 5).join(", ")}${conflicts.length > 5 ? "…" : ""}. Resolve them in Conflicts${text(params, "sub") ? ` (open ${text(params, "sub")})` : ""}, continue, then push. Your uncommitted changes come back at the end.`);
      if (out.code !== 0) throw new AppError("command", gitErrorText(out.stderr) || `git ${args[0]} failed`);
      return { message: fix === "rebase_remote" ? `Your commits are on top of ${theirs}` : `${theirs} is merged in` };
    }
    case "point_url": {
      const sub = text(params, "sub");
      const dir = await folderOf(root, sub);
      const link = (await walkGitlinks(root)).find((candidate) => candidate.path === sub)!;
      const parent = link.parent ? path.join(root, link.parent) : root;
      const relative = link.parent ? sub.slice(link.parent.length + 1) : sub;
      const entry = (await readModulesFile(parent)).get(relative);
      const url = publicUrl((await checkedStdout(dir, ["remote", "get-url", text(params, "remote")])).trim());
      if (!entry || !url) throw invalidError(`${sub} is not in .gitmodules`);
      const untouched = !(await runGit(parent, ["status", "--porcelain", "--", ".gitmodules"])).stdout.trim();
      await checked(parent, ["config", "-f", ".gitmodules", `submodule.${entry.name}.url`, url]);
      // Only the parent's note of it: `submodule sync` would rewrite the submodule's own remote.
      await checked(parent, ["config", `submodule.${entry.name}.url`, url]);
      if (untouched) await checked(parent, ["add", "--", ".gitmodules"]);
      return { message: `${sub} now comes from ${url}. ${untouched ? ".gitmodules is staged: commit" : "Stage and commit .gitmodules"} and push it.` };
    }
    case "push_submodule": {
      const sub = text(params, "sub");
      await folderOf(root, sub);
      const [result] = await submoduleBulk(root, "push", [sub]);
      if (result?.status !== "ok") throw new AppError("command", `${sub} was not pushed: ${result?.message ?? "no result"}`);
      return { message: `${sub}: ${result.message}` };
    }
    case "update_remote": {
      const sub = text(params, "sub");
      const [result] = await submoduleBulk(root, "update_remote", [sub]);
      if (result?.status !== "ok") throw new AppError("command", `${sub}: ${result?.message ?? "no result"}`);
      // A failed first update leaves a HEAD but no files, and git then sees nothing to do.
      const dir = await folderOf(root, sub);
      if ((await fs.readdir(dir)).every((name) => name === ".git")) await checked(dir, ["reset", "--hard", "-q"]);
      return { message: `${sub} is ${result.message}; the parent shows it as changed` };
    }
    case "unshallow": {
      const subs = text(params, "subs").split("\n");
      const done: string[] = [];
      const failed: string[] = [];
      for (const sub of subs) {
        const dir = await folderOf(root, sub);
        if ((await runGit(dir, ["rev-parse", "--is-shallow-repository"])).stdout.trim() !== "true") continue;
        const branch = (await runGit(dir, ["branch", "--show-current"])).stdout.trim();
        const remotes = (await runGit(dir, ["remote"])).stdout.split("\n").filter(Boolean);
        const remote = (branch && (await runGit(dir, ["config", "--get", `branch.${branch}.remote`])).stdout.trim()) || (remotes.includes("origin") ? "origin" : remotes[0]);
        const out = await run(dir, ["fetch", "--unshallow", ...(remote ? [remote] : [])]);
        if (out.code === 0) done.push(sub || "this repository"); else failed.push(`${sub || "this repository"}: ${gitErrorText(out.stderr)}`);
      }
      if (failed.length) throw new AppError("command", `${done.length ? `${done.join(", ")} done. ` : ""}Could not get the full history of ${failed.join("; ")}`);
      return { message: `Full history downloaded${done.length > 1 ? ` for ${done.length} repositories` : ""}` };
    }
    case "remove_lock": {
      const lock = await lockInside(root, text(params, "file"));
      if (!lock) return { message: "The lock is already gone" };
      const users = await gitProcesses(root);
      if (users.length || lock.age < OLD_ENOUGH_MS) throw invalidError(`The lock was not removed: ${users.length ? `${users.join(", ")} is running` : "it was just made again, so a git program is using it"}`);
      await fs.unlink(lock.file);
      return { message: `Removed ${path.basename(lock.file)}` };
    }
    case "set_aside": {
      const untracked = new Set((await checkedStdout(root, ["ls-files", "--others", "-z"])).split("\0").filter(Boolean));
      const files = text(params, "files").split("\n").filter((file) => untracked.has(file));
      if (!files.length) return { message: "Those files are already gone" };
      const note = await takeSnapshot(root, "Set untracked files aside", files);
      // Ignored files are not in a snapshot, nor are very large ones: those stay where they are.
      if (!note?.id || note.count !== files.length) throw invalidError(`Not every file could be copied first (ignored files and files over 100 MB are not kept), so none was removed. Move ${files.slice(0, 5).join(", ")} away yourself.`);
      await checked(root, ["clean", "-f", "-q", "--", ...files], { GIT_LITERAL_PATHSPECS: "1" });
      return { message: `${plural(files.length, "file")} set aside in a safety snapshot` };
    }
    case "stash": {
      const before = (await runGit(root, ["rev-parse", "-q", "--verify", "refs/stash"])).stdout.trim();
      await checked(root, ["stash", "push", "-m", "Chrono: set aside to try again"]);
      const commit = (await runGit(root, ["rev-parse", "-q", "--verify", "refs/stash"])).stdout.trim();
      if (!commit || commit === before) return { message: "Nothing to stash" };
      return { message: "Changes stashed", after: { fix: "unstash", params: { commit } } };
    }
    case "unstash": {
      const commit = text(params, "commit");
      const position = (await checkedStdout(root, ["stash", "list", "--format=%H"])).split("\n").indexOf(commit);
      if (position < 0) throw invalidError("that stash is gone");
      const out = await runGit(root, ["stash", "pop", `stash@{${position}}`]);
      if (out.code !== 0) throw new AppError("command", `Your changes did not go back on cleanly. They are still in the stash list (stash@{${position}}): ${gitErrorText(out.stderr) || "resolve the conflicts first"}`);
      return { message: "Your changes are back" };
    }
    case "set_upstream": {
      const ref = `${text(params, "remote")}/${text(params, "branch")}`;
      await checked(root, ["branch", "--set-upstream-to", ref, text(params, "branch")]);
      return { message: `${text(params, "branch")} now follows ${ref}` };
    }
    default:
      throw invalidError(`unknown fix: ${fix}`);
  }
}
