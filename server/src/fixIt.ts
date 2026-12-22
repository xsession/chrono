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
import { planConflicts, solveAndContinue, solveConflicts, startSubmoduleMerge, type SolvedConflict } from "./conflictSolver.ts";
import { pushTarget } from "./gkOps.ts";
import { repositoryOperationState } from "./operationState.ts";
import { takeSnapshot } from "./snapshots.ts";
import { aroundSubmoduleUpdate, detachedPlan, fixDetached, initializedSubmodules, readModulesFile, submoduleBulk, walkGitlinks } from "./submodules.ts";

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
    // A plain rebase would flatten merge commits: merge first then, or replay the merges too.
    fixes: !ahead ? [merge] : merges ? [merge, { ...rebase, id: "rebase_remote_merges", label: "Put my commits on top, merges included", steps: [`Rebase your ${plural(ahead, "commit")} onto ${theirs}, making your merge commits again`, "Conflicts you solved in those merges can come up again", ...again] }] : [rebase, merge],
  };
}

// --- Conflicts of a merge or rebase that have one right answer -------------------

const PLANNED: Record<Exclude<SolvedConflict["how"], "manual">, string> = {
  current: "take the commit that contains the other", incoming: "take the commit that contains the other", checked_out: "record the merge it has checked out",
  existing_merge: "use the merge that is already there", merge: "merge both sides inside the submodule", line_endings: "combine both changes, only line endings clash", gitmodules: "keep both sides' submodule entries", resolved_in_file: "stage it, it is resolved already",
};

async function openConflicts(root: string, sub: string): Promise<Problem | null> {
  const dir = path.join(root, sub);
  const state = await repositoryOperationState(dir);
  if (!state.hasConflicts) return null;
  const plan = await planConflicts(dir);
  const solvable = plan.filter((item) => item.solved);
  const manual = plan.filter((item) => !item.solved);
  const fixes: Fix[] = [];
  const steps = solvable.slice(0, 8).map((item) => `${item.path}: ${item.how === "merge" && !/merge cleanly/.test(item.reason) ? item.reason : PLANNED[item.how as keyof typeof PLANNED]}`);
  if (solvable.length > 8) steps.push(`… and ${solvable.length - 8} more`);
  if (solvable.some((item) => item.how === "merge")) steps.push("Merges made inside submodules stay on this computer until you push");
  if (solvable.length && (state.operation === "rebase" || state.operation === "cherryPick")) fixes.push({ id: "solve_continue", label: "Solve and carry on", retry: false, params: { sub }, steps: [...steps, `Continue the ${state.operation === "rebase" ? "rebase" : "cherry-pick"}, and do the same at every stop`, "Stop where only you can decide"] });
  if (solvable.length) fixes.push({ id: "solve_conflicts", label: `Solve ${plural(solvable.length, "conflict")}`, retry: false, params: { sub }, steps: [...steps, manual.length ? `Leave ${manual.slice(0, 3).map((item) => item.path).join(", ")}${manual.length > 3 ? "…" : ""} to you` : "Stage the result; you look at it and continue"] });
  for (const item of manual.filter((entry) => entry.canStartMerge)) fixes.push({ id: "start_submodule_merge", label: `Start the merge inside ${item.path}`, retry: false, params: { sub, path: item.path }, steps: [`Merge the two commits in ${item.path}`, "Resolve the files there, as in any repository", "Come back: Chrono records the merged commit here"] });
  if (!fixes.length) return null;
  return {
    id: "conflicts", severity: "error", title: `${plural(plan.length, "conflict")}${sub ? ` in ${sub}` : ""}, ${solvable.length ? `${solvable.length} of which Chrono can solve` : "to be merged inside a submodule"}`,
    cause: manual.length ? manual.slice(0, 4).map((item) => `${item.path}: ${item.reason}`).join(" ") : "Each of them has one answer that keeps the work of both sides.",
    fixes,
  };
}

// --- Checkouts left behind by a merge or rebase ----------------------------------

async function staleCheckouts(root: string): Promise<Problem | null> {
  if (!hasGitmodules(root) || (await repositoryOperationState(root)).operation) return null;
  const behind: string[] = [];
  for (const link of await walkGitlinks(root)) {
    if (!link.head || link.stage !== 0 || link.head === link.recorded) continue;
    const parent = link.parent ? path.join(root, link.parent) : root;
    if (behind.some((other) => link.path.startsWith(`${other}/`))) continue; // moves with its parent
    const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
    // Recorded by the parent's commit (not just staged), and newer than the checkout.
    if ((await runGit(parent, ["rev-parse", "-q", "--verify", `HEAD:${relative}`])).stdout.trim() !== link.recorded) continue;
    if ((await runGit(path.join(root, link.path), ["merge-base", "--is-ancestor", link.head, link.recorded])).code === 0) behind.push(link.path);
  }
  if (!behind.length) return null;
  return {
    id: "stale_checkout", severity: "warning", title: `${plural(behind.length, "submodule")} still ${behind.length === 1 ? "has" : "have"} an older commit checked out`,
    cause: `A merge, rebase or pull moved ${behind.slice(0, 5).join(", ")}${behind.length > 5 ? "…" : ""} forward in the parent, but not the files on disk. You are building old code, and "stage all" would quietly take the parent back to the old commit.`,
    fixes: [{ id: "sync_checkouts", label: "Check out the recorded commits", retry: false, params: { subs: behind.join("\n") }, steps: ["Check out the commit the parent records in each", "Put branches back where that loses nothing", "Uncommitted changes stop it, they are never overwritten"] }],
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
/** Git programs that run for hours or only read: none of them holds a lock of the index or a ref. */
const HARMLESS = /\b(fsmonitor--daemon|credential[a-z-]*|cat-file|rev-parse|rev-list|for-each-ref|ls-files|ls-tree|ls-remote)\b/;

/** `tasklist` cannot tell what a git.exe is doing or where, so ask for the command lines. */
export function windowsGitProcesses(json: string): string[] {
  const parsed = JSON.parse(json.trim() || "[]") as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed])
    .map((item) => item as { ProcessId?: number; CommandLine?: string | null })
    .filter((item) => item.ProcessId && !HARMLESS.test(item.CommandLine ?? ""))
    .map((item) => `git (process ${item.ProcessId})`);
}

/** Git processes that stay: Chrono's own quick status calls come and go all the
 *  time and must not make a dead lock look alive. */
async function gitProcesses(root: string): Promise<string[]> {
  let users = await gitProcessesNow(root);
  for (let look = 0; look < 3 && users.length; look += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const now = new Set(await gitProcessesNow(root));
    users = users.filter((user) => now.has(user));
  }
  return users;
}

/** Git processes that may be using `root`, or null when that cannot be told apart from others. */
async function gitProcessesNow(root: string): Promise<string[]> {
  if (process.platform === "linux") {
    const found: string[] = [];
    for (const pid of await fs.readdir("/proc").catch(() => [] as string[])) {
      if (!/^\d+$/.test(pid)) continue;
      const command = (await fs.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
      if (!/(^|\/)git(-[a-z-]+)?$/.test(command[0] ?? "")) continue;
      if (HARMLESS.test(command.slice(1).join(" "))) continue;
      const cwd = await fs.readlink(`/proc/${pid}/cwd`).catch(() => "");
      if (!cwd || `${cwd}/`.startsWith(`${root}/`) || command.some((part) => part === root || part.startsWith(`${root}/`))) found.push(`git ${command.slice(1).find((part) => /^[a-z-]+$/.test(part) && !part.startsWith("-")) ?? ""} (process ${pid})`);
    }
    return found;
  }
  const { execFile } = await import("node:child_process");
  if (process.platform === "win32") {
    const query = "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"Name='git.exe'\" | Select-Object ProcessId,CommandLine)";
    const found = await new Promise<string[] | null>((resolve) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
      try { resolve(error ? null : windowsGitProcesses(stdout)); } catch { resolve(null); }
    }));
    if (found) return found;
  }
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

const LOCKS = ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"];

/** The git folders of all submodules, nested ones too: `modules/a/modules/b`.
 *  Found on disk, so also when git cannot open the submodule any more. */
async function moduleFolders(gitDir: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 24 || found.length > 2000) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.some((entry) => entry.name === "HEAD" && entry.isFile()) && entries.some((entry) => entry.name === "objects")) {
      found.push(dir);
      if (entries.some((entry) => entry.name === "modules" && entry.isDirectory())) await visit(path.join(dir, "modules"), depth + 1);
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) await visit(path.join(dir, entry.name), depth + 1); // names with slashes
  };
  await visit(path.join(gitDir, "modules"), 0);
  return found;
}

/** Locks on branches (refs/heads/main.lock) stop commits and fetches just the same. */
async function refLocks(gitDir: string): Promise<string[]> {
  const names = await fs.readdir(path.join(gitDir, "refs"), { recursive: true }).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".lock")).map((name) => path.join(gitDir, "refs", name));
}

async function staleLocks(root: string, text: string | null): Promise<Problem[]> {
  const gitDir = path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-dir"])).trim());
  const common = path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-common-dir"])).trim());
  const folders = [gitDir, ...await moduleFolders(common)];
  const named = text ? [...text.matchAll(/((?:[A-Za-z]:)?[\\/][^'"]*?\.lock)\b/g)].map((match) => match[1]) : [];
  const candidates = new Set([...named, ...folders.flatMap((dir) => LOCKS.map((name) => path.join(dir, name))), ...(await Promise.all([common, ...folders.slice(1)].map(refLocks))).flat()]);
  const problems: Problem[] = [];
  const old: string[] = [];
  let users: string[] | null = null;
  for (const candidate of candidates) {
    const lock = await lockInside(root, candidate);
    // One git is using right now elsewhere in the tree is nobody's problem.
    if (!lock || (lock.age < OLD_ENOUGH_MS && !named.includes(candidate) && (!text || path.dirname(candidate) !== gitDir))) continue;
    const name = path.basename(lock.file);
    users ??= await gitProcesses(root);
    const free = !users.length && lock.age >= OLD_ENOUGH_MS;
    if (!free && !text) continue;
    if (free) old.push(lock.file);
    problems.push({
      id: "lock", severity: "error", title: free ? `A crashed git left ${name} behind` : `Another git program is using this repository`,
      cause: free ? `${lock.file} is ${Math.round(lock.age / 60_000)} minutes old and no git program is using this repository. Until it is gone, git refuses to change anything.` : users.length ? `${users.join(", ")} is still running. Wait for it to finish, then try again.` : `${name} was made ${Math.round(lock.age / 1000)} seconds ago, so something may still be using it. Try again in a minute; if it is still there, Chrono can remove it.`,
      fixes: free ? [{ id: "remove_lock", label: "Remove the lock", retry: Boolean(text), params: { file: lock.file }, steps: [`Check again that no git program is running here`, `Delete ${name} (it holds nothing you need)`, ...(text ? ["Try again"] : [])] }] : [],
    });
  }
  if (old.length < 2) return problems;
  // An interrupted update of many submodules leaves one in each: one fix for all.
  const where = (file: string) => path.relative(common, file).split(path.sep).join("/").replaceAll("modules/", "");
  return [{
    id: "lock", severity: "error", title: `A crashed git left ${old.length} lock files behind`,
    cause: `${old.slice(0, 6).map(where).join(", ")}${old.length > 6 ? "…" : ""}: none of them is new and no git program is using this repository. Until they are gone, git refuses to change anything there, and commands that go through all submodules stop at them.`,
    fixes: [{ id: "remove_lock", label: `Remove all ${old.length} locks`, retry: Boolean(text), params: { file: old.join("\n") }, steps: ["Check again that no git program is running here", "Delete the lock files (they hold nothing you need)", ...(text ? ["Try again"] : [])] }],
  }, ...problems.filter((problem) => !problem.fixes.length)];
}

// --- Submodules on no branch ------------------------------------------------------

async function detachedSubmodules(root: string): Promise<Problem | null> {
  if (!hasGitmodules(root)) return null;
  const all = await detachedPlan(root);
  const plans = all.filter((plan) => plan.recommended);
  if (!plans.length) return null;
  const loose = plans.filter((plan) => plan.action === "keep_branch" || /made on the detached HEAD/.test(plan.detail));
  return {
    id: "detached", severity: loose.length ? "warning" : "info",
    title: `${plural(plans.length, "submodule")} ${plans.length === 1 ? "is" : "are"} on no branch (detached HEAD)`,
    cause: `git submodule update always leaves them like that. ${loose.length ? `${loose.map((plan) => plan.path).slice(0, 4).join(", ")}${loose.length > 4 ? "…" : ""} ${loose.length === 1 ? "has" : "have"} commits made there that no branch holds: the next update can lose them.` : "Commits you make there would be on no branch, and the next update could lose them."}${all.length > plans.length ? ` ${all.length - plans.length} more fit no branch exactly; decide about those in Submodules → Fix detached HEADs.` : ""}`,
    fixes: [{ id: "attach_detached", label: plans.length === 1 ? "Put it on its branch" : `Put all ${plans.length} on their branches`, retry: false, params: { subs: plans.map((plan) => plan.path).join("\n") }, steps: [...plans.slice(0, 8).map((plan) => `${plan.path}: ${plan.detail}`), ...(plans.length > 8 ? [`… and ${plans.length - 8} more`] : []), "No file changes: only which branch is checked out"] }],
  };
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
    const [conflicts, stale] = [await openConflicts(root, ""), await staleCheckouts(root)];
    if (conflicts) problems.push(conflicts);
    if (stale) problems.push(stale);
    const detached = await detachedSubmodules(root);
    if (detached) problems.push(detached);
    problems.push(...await staleLocks(root, null), ...await submodulePins(root, true, false));
    const shallow = await shallowHistory(root, ["", ...(hasGitmodules(root) ? await initializedSubmodules(root) : [])], false);
    if (shallow) problems.push(shallow);
    const rank = { error: 0, warning: 1, info: 2 };
    return problems.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }
  for (const sub of await mentioned(root, error)) { const found = await openConflicts(root, sub); if (found) problems.push(found); }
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
    const result = await apply(root, fix, params, run, streamId ? (line) => appendStream(streamId, `${line}\n`) : () => undefined);
    code = 0;
    return result;
  } finally {
    if (streamId) finishStream(streamId, code);
  }
}

async function apply(root: string, fix: string, params: Record<string, unknown>, run: (dir: string, args: string[]) => Promise<{ code: number; stderr: string; stdout: string }>, log: (line: string) => void): Promise<FixResult> {
  switch (fix) {
    case "solve_conflicts": {
      const results = await solveConflicts(await folderOf(root, text(params, "sub")), null, log);
      const left = results.filter((item) => !item.solved);
      return { message: `${plural(results.length - left.length, "conflict")} solved and staged. ${left.length ? `Left for you in Conflicts: ${left.slice(0, 5).map((item) => item.path).join(", ")}${left.length > 5 ? "…" : ""}` : "Look at the result, then continue"}` };
    }
    case "solve_continue": {
      const result = await solveAndContinue(await folderOf(root, text(params, "sub")), log);
      const done = `${plural(result.solved, "conflict")} solved`;
      if (result.finished) return { message: `${done}, and it ran through to the end` };
      return { message: result.remaining.length ? `${done}. Stopped: ${result.remaining.slice(0, 3).map((item) => `${item.path}: ${item.reason}`).join(" ")}` : `${done}. Stopped where the plan says to edit` };
    }
    case "start_submodule_merge":
      return { message: await startSubmoduleMerge(await folderOf(root, text(params, "sub")), text(params, "path"), log) };
    case "attach_detached": {
      const subs = new Set(text(params, "subs").split("\n"));
      const results = await fixDetached(root, (await detachedPlan(root)).filter((plan) => plan.recommended && subs.has(plan.path)));
      for (const result of results) log(`${result.path}: ${result.message}`);
      const failed = results.filter((result) => result.status === "failed");
      if (failed.length) throw new AppError("command", failed.map((result) => `${result.path}: ${result.message}`).join("; "));
      return { message: `${plural(results.filter((result) => result.status === "ok").length, "submodule")} back on a branch` };
    }
    case "sync_checkouts": {
      const subs = text(params, "subs").split("\n");
      const known = await initializedSubmodules(root);
      for (const sub of subs) if (!known.includes(sub)) throw invalidError(`${sub} is not a checked-out submodule`);
      const failed: string[] = [];
      for (const sub of subs) {
        const parent = known.filter((other) => sub.startsWith(`${other}/`)).sort((a, b) => b.length - a.length)[0] ?? "";
        const cwd = path.join(root, parent);
        const relative = parent ? sub.slice(parent.length + 1) : sub;
        await aroundSubmoduleUpdate(cwd, [relative], true, () => checked(cwd, ["submodule", "update", "--recursive", "--", relative]), log).catch((error) => failed.push(`${sub}: ${(error as Error).message}`));
      }
      if (failed.length) throw new AppError("command", failed.join("; "));
      return { message: `${plural(subs.length, "submodule")} brought to the recorded commit` };
    }
    case "rebase_remote":
    case "rebase_remote_merges":
    case "merge_remote": {
      const dir = await folderOf(root, text(params, "sub"));
      const branch = (await runGit(dir, ["branch", "--show-current"])).stdout.trim();
      if (branch !== text(params, "branch")) throw invalidError(`${text(params, "branch")} is no longer checked out`);
      const theirs = `${text(params, "remote")}/${text(params, "name")}`;
      await checked(dir, ["rev-parse", "--verify", `refs/remotes/${theirs}`]);
      const rebasing = fix !== "merge_remote";
      const args = rebasing ? ["rebase", "--autostash", ...(fix === "rebase_remote_merges" ? ["--rebase-merges"] : []), theirs] : ["merge", "--autostash", "--no-edit", theirs];
      const out = await run(dir, args);
      const conflicts = (await runGit(dir, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout.split("\0").filter(Boolean);
      if (conflicts.length) throw new AppError("command", `Stopped for conflicts in ${conflicts.slice(0, 5).join(", ")}${conflicts.length > 5 ? "…" : ""}. Resolve them in Conflicts${text(params, "sub") ? ` (open ${text(params, "sub")})` : ""}, continue, then push. Your uncommitted changes come back at the end.`);
      if (out.code !== 0) throw new AppError("command", gitErrorText(out.stderr) || `git ${args[0]} failed`);
      return { message: rebasing ? `Your commits are on top of ${theirs}` : `${theirs} is merged in` };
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
      const files = text(params, "file").split("\n");
      if (!(await Promise.all(files.map((file) => lockInside(root, file)))).some(Boolean)) return { message: "The lock is already gone" };
      const users = await gitProcesses(root);
      if (users.length) throw invalidError(`The lock was not removed: ${users.join(", ")} is running`);
      const removed: string[] = [];
      let fresh = 0;
      for (const file of files) {
        const lock = await lockInside(root, file); // looked at again right before
        if (!lock) continue;
        if (lock.age < OLD_ENOUGH_MS) { fresh += 1; continue; }
        await fs.unlink(lock.file);
        removed.push(path.basename(lock.file));
      }
      if (fresh && !removed.length) throw invalidError("The lock was not removed: it was just made again, so a git program is using it");
      return { message: `Removed ${removed.length === 1 ? removed[0] : `${removed.length} lock files`}${fresh ? `; ${fresh} made again just now left alone` : ""}` };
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
