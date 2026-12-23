// Core git repository operations.
//
// Ported from `src-tauri/src/backend/cli.rs`. Returns the same camelCase shapes
// the frontend `types.ts` already defines.

import { lfsAuto } from "./lfs.ts";
import { aroundSubmoduleUpdate, attachDetachedSubmodules } from "./submodules.ts";
import path from "node:path";
import { invalidError } from "./lib/errors.ts";
import {
  parseStatusV2,
  STATUS_ARGS,
  worktreeStatus,
  type WorktreeStatus,
  checked,
  checkedStdout,
  COMMIT_FORMAT,
  hasGitmodules,
  hasHead,
  parseCommits,
  repositoryRoot,
  runGit,
  type CommandResult,
  type CommitRecord, HISTORY_ALL_REFS } from "./lib/git.ts";
import { commitSubmodules, stagePathsNested, unstagePathsNested } from "./nestedCommit.ts";

export interface RepositorySummary {
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  /** A .gitmodules file exists: the "with submodules" steps have something to do. */
  hasSubmodules: boolean;
}

export interface FileChange {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  conflicted: boolean;
  /** Set when `path` is a submodule: what changed inside it. */
  submodule?: SubmoduleChange;
}

/** What changed in a submodule, so the UI can show more than "modified". */
export interface SubmoduleChange {
  /** Absolute path of the submodule checkout (run git there for its files). */
  root: string;
  /** Commit the superproject's HEAD records, and the submodule's checked-out commit. */
  recorded: string | null;
  head: string | null;
  /** The checked-out commit differs from the recorded one. */
  newCommits: boolean;
  /** Commits on top of the recorded one (newest first, at most SUBMODULE_COMMITS). */
  commits: Array<{ sha: string; subject: string }>;
  /** More commits than listed, or the submodule moved backwards / sideways. */
  moreCommits: boolean;
  movedBack: boolean;
  /** Changed files inside the submodule, relative to it (nested submodules included). */
  changes: FileChange[];
}

const SUBMODULE_COMMITS = 20;
const SUBMODULE_DEPTH = 4;

export interface BranchRecord {
  name: string;
  target: string;
  current: boolean;
  remote: boolean;
  upstream: string | null;
  /** Committer date of the tip (ISO), for sorting by date. */
  date: string;
}

export interface RemoteRecord {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface CloneRequest {
  url: string;
  destination: string;
  depth?: number | null;
  filter?: "blob:none" | "tree:0" | null;
  sparse?: boolean;
  branch?: string | null;
  singleBranch?: boolean;
  /** Clone every submodule too, nested ones included (default on). */
  recurseSubmodules?: boolean;
  /** Set up Git LFS and download LFS files when the repository uses it (default on). */
  lfs?: boolean;
  username?: string | null;
  token?: string | null;
}

export interface AuthRequest {
  username?: string | null;
  token?: string | null;
}

export interface WorkflowRequest {
  operation: string;
  args: string[];
}

/** `quick` leaves the working tree alone: reading it takes long in a repository
 *  with many files or submodules, and the name, branch and position are enough
 *  to show the repository. `dirty` is then false: not known yet. */
export async function repositorySummary(inputPath: string, quick = false): Promise<RepositorySummary> {
  const root = await repositoryRoot(inputPath);
  const branchResult = await runGit(root, ["branch", "--show-current"]);
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() : "";
  const headResult = await runGit(root, ["rev-parse", "HEAD"]);
  const head = headResult.code === 0 ? headResult.stdout.trim() : null;

  if (quick) {
    // "<ahead>\t<behind>"; fails without an upstream, which counts as 0 and 0.
    const counts = head ? await runGit(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]) : null;
    const [ahead, behind] = counts?.code === 0 ? counts.stdout.trim().split(/\s+/).map((value) => Number.parseInt(value, 10) || 0) : [0, 0];
    return { name: path.basename(root) || "repository", path: root, branch: branch.length > 0 ? branch : null, head, ahead: ahead ?? 0, behind: behind ?? 0, dirty: false, hasSubmodules: hasGitmodules(root) };
  }

  const status = await worktreeStatus(root) ?? parseStatusV2(await checkedStdout(root, STATUS_ARGS));
  const { ahead, behind } = status;
  const dirty = status.entries.length > 0;

  return {
    name: path.basename(root) || "repository",
    path: root,
    branch: branch.length > 0 ? branch : null,
    head,
    ahead,
    behind,
    dirty,
    hasSubmodules: hasGitmodules(root),
  };
}

export async function repositoryRemotes(inputPath: string): Promise<RemoteRecord[]> {
  const output = await checkedStdout(inputPath, ["remote", "-v"]);
  const records = new Map<string, RemoteRecord>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
    if (!match) continue;
    const [, name, url, kind] = match;
    const previous = records.get(name) ?? { name, fetchUrl: "", pushUrl: "" };
    if (kind === "fetch") previous.fetchUrl = url;
    else previous.pushUrl = url;
    records.set(name, previous);
  }
  return [...records.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function repositoryHistory(inputPath: string, limit: number): Promise<CommitRecord[]> {
  const root = await repositoryRoot(inputPath);
  if (!(await hasHead(root))) return []; // unborn HEAD: no commits, not an error
  const clamped = String(Math.min(Math.max(limit, 1), 5000));
  const result = await checkedStdout(root, [
    "log",
    "--date=iso-strict",
    `--pretty=format:${COMMIT_FORMAT}`,
    "-n",
    clamped,
  ]);
  return parseCommits(result);
}

export interface HistoryPage {
  commits: CommitRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Load one bounded slice of the all-refs history. The cursor is an opaque
 * decimal offset for now; keeping it server-owned lets the UI move through
 * large histories without loading the whole repository in one request. */
export async function repositoryHistoryPage(
  inputPath: string,
  limit: number,
  cursor: string | null,
): Promise<HistoryPage> {
  const root = await repositoryRoot(inputPath);
  if (!(await hasHead(root))) return { commits: [], nextCursor: null, hasMore: false }; // unborn HEAD: no commits, not an error
  const offset = cursor === null || cursor.trim() === "" ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw invalidError("invalid history cursor");
  const pageSize = Math.min(Math.max(limit, 1), 1000);
  const result = await checkedStdout(root, [
    "log",
    ...HISTORY_ALL_REFS,
    "--date-order",
    "--date=iso-strict",
    `--pretty=format:${COMMIT_FORMAT}`,
    "-n",
    String(pageSize + 1),
    "--skip",
    String(offset),
  ]);
  const parsed = parseCommits(result);
  const hasMore = parsed.length > pageSize;
  const page = hasMore ? parsed.slice(0, pageSize) : parsed;
  // A stash is a commit with the index (and untracked files) as extra
  // parents. Those helper commits are not history: hide them and the lines to
  // them, so the graph shows one node per stash. The cursor still counts them,
  // because it is git's own --skip offset.
  const internal = await stashInternals(root);
  const commits = internal.size
    ? page.filter((commit) => !internal.has(commit.id)).map((commit) => (commit.parents.some((parent) => internal.has(parent)) ? { ...commit, parents: commit.parents.filter((parent) => !internal.has(parent)) } : commit))
    : page;
  return {
    commits,
    nextCursor: hasMore ? String(offset + page.length) : null,
    hasMore,
  };
}

/** The index and untracked-files commits behind every stash entry. */
async function stashInternals(root: string): Promise<Set<string>> {
  const listed = await runGit(root, ["log", "-g", "--format=%P", "refs/stash", "--"]);
  const internal = new Set<string>();
  if (listed.code !== 0) return internal; // no stashes
  for (const line of listed.stdout.split("\n")) {
    const parents = line.trim().split(" ").filter(Boolean);
    for (const parent of parents.slice(1)) internal.add(parent);
  }
  return internal;
}

export async function repositoryStatus(inputPath: string): Promise<FileChange[]> {
  const root = await repositoryRoot(inputPath);
  return statusAt(root, SUBMODULE_DEPTH);
}

/** `known`: the status of `root`, when the scan of its superproject already has it. */
async function statusAt(root: string, depth: number, known?: WorktreeStatus): Promise<FileChange[]> {
  if (!(await hasHead(root))) return []; // unborn HEAD: nothing to compare against
  // The same status calls as the summary and the worktree list, so one git
  // process serves all of them when a repository opens.
  const status = known ?? await worktreeStatus(root) ?? parseStatusV2(await checkedStdout(root, STATUS_ARGS));
  const changes: FileChange[] = status.entries.map((entry) => {
    const index = entry.code[0] ?? " ";
    const worktree = entry.code[1] ?? " ";
    return {
      path: entry.path,
      indexStatus: index,
      worktreeStatus: worktree,
      conflicted:
        index === "U" ||
        worktree === "U" ||
        (index === "A" && worktree === "A") ||
        (index === "D" && worktree === "D"),
    };
  });
  if (depth > 0) await describeSubmodules(root, changes, depth, status.nested);
  return changes;
}

/** Fill in `submodule` for the changed entries that are submodules (gitlinks). */
async function describeSubmodules(root: string, changes: FileChange[], depth: number, scanned?: Map<string, WorktreeStatus>): Promise<void> {
  const candidates = changes.filter((change) => !change.conflicted && change.indexStatus !== "?" && change.indexStatus !== "D" && change.worktreeStatus !== "D");
  if (!candidates.length) return;
  // Gitlinks have mode 160000 in the index; one call for all candidates.
  const staged = await runGit(root, ["ls-files", "-s", "-z", "--", ...candidates.map((change) => `:(literal)${change.path}`)]);
  const gitlinks = new Map<string, string>(); // path → sha in the index
  for (const entry of staged.stdout.split("\0")) {
    const match = /^160000 ([0-9a-f]+) \d\t(.+)$/.exec(entry);
    if (match) gitlinks.set(match[2], match[1]);
  }
  if (!gitlinks.size) return;
  await Promise.all(candidates.filter((change) => gitlinks.has(change.path)).map(async (change) => {
    const subRoot = path.join(root, change.path);
    const [recordedOut, headOut, nested] = await Promise.all([
      runGit(root, ["rev-parse", "--verify", "--quiet", `HEAD:${change.path}`]),
      runGit(subRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]),
      statusAt(subRoot, depth - 1, scanned?.get(change.path)).catch(() => [] as FileChange[]),
    ]);
    const recorded = recordedOut.stdout.trim() || null;
    const head = headOut.stdout.trim() || null;
    const info: SubmoduleChange = { root: subRoot, recorded, head, newCommits: Boolean(head && recorded !== head), commits: [], moreCommits: false, movedBack: false, changes: nested };
    if (head && recorded && recorded !== head) {
      const log = await runGit(subRoot, ["log", "--format=%H%x1f%s", "-n", String(SUBMODULE_COMMITS + 1), `${recorded}..${head}`]);
      const rows = log.code === 0 ? log.stdout.split("\n").filter(Boolean).map((line) => { const [sha, subject] = line.split("\x1f"); return { sha, subject: subject ?? "" }; }) : [];
      info.moreCommits = rows.length > SUBMODULE_COMMITS;
      info.commits = rows.slice(0, SUBMODULE_COMMITS);
      // Nothing on top of the recorded commit: the checkout went back or sideways.
      info.movedBack = log.code === 0 && rows.length === 0;
    }
    change.submodule = info;
  }));
}

export async function repositoryBranches(inputPath: string): Promise<BranchRecord[]> {
  const result = await checkedStdout(inputPath, [
    "for-each-ref",
    "--format=%(refname:short)%1f%(objectname)%1f%(HEAD)%1f%(upstream:short)%1f%(refname)%1f%(committerdate:iso-strict)%1e",
    "refs/heads",
    "refs/remotes",
  ]);
  const branches: BranchRecord[] = [];
  for (const chunk of result.split("\u001e")) {
    const fields = chunk.trim().split("\u001f");
    if (fields.length !== 6) continue;
    branches.push({
      name: fields[0],
      target: fields[1],
      current: fields[2] === "*",
      remote: fields[4].startsWith("refs/remotes/"),
      upstream: fields[3].length > 0 ? fields[3] : null,
      date: fields[5],
    });
  }
  return branches;
}

/** Staging a submodule also stages the changes inside it (nestedCommit.ts). */
export async function stagePaths(inputPath: string, files: string[]): Promise<void> {
  if (files.length === 0) return;
  await stagePathsNested(await repositoryRoot(inputPath), files);
}

export async function unstagePaths(inputPath: string, files: string[]): Promise<void> {
  if (files.length === 0) return;
  await unstagePathsNested(await repositoryRoot(inputPath), files);
}

export async function createCommit(inputPath: string, message: string): Promise<string> {
  if (message.trim().length === 0) throw invalidError("commit message is empty");
  await commitSubmodules(await repositoryRoot(inputPath), { message });
  await checked(inputPath, ["commit", "-m", message]);
  return (await checkedStdout(inputPath, ["rev-parse", "HEAD"])).trim();
}

export async function fetchRepository(inputPath: string, _auth?: AuthRequest): Promise<CommandResult> {
  return checked(inputPath, ["fetch", "--all", "--prune", "--tags"]);
}

export async function pullRepository(inputPath: string): Promise<CommandResult> {
  return checked(inputPath, ["pull", "--ff-only"]);
}

export async function pushRepository(inputPath: string, _auth?: AuthRequest): Promise<CommandResult> {
  return checked(inputPath, ["push"]);
}

export async function cloneRepository(request: CloneRequest): Promise<RepositorySummary> {
  if (!request.url.trim() || !request.destination.trim()) {
    throw invalidError("clone URL and destination are required");
  }
  const url = withAuth(request.url, request.username, request.token);
  const options: string[] = [];
  if (request.depth && Number.isSafeInteger(request.depth) && request.depth > 0) options.push(`--depth=${request.depth}`);
  if (request.filter === "blob:none" || request.filter === "tree:0") options.push(`--filter=${request.filter}`);
  if (request.sparse) options.push("--sparse");
  if (request.branch && !request.branch.startsWith("-") && !/\s/.test(request.branch)) options.push("--branch", request.branch);
  if (request.singleBranch) options.push("--single-branch");
  if (request.recurseSubmodules !== false) options.push("--recurse-submodules");
  await checked(null, ["clone", ...options, "--", url, request.destination]);
  // A recursive clone leaves every submodule detached at its recorded commit;
  // where that commit is a branch tip (the usual case), use the branch.
  if (request.recurseSubmodules !== false) await attachDetachedSubmodules(request.destination).catch(() => undefined);
  // A repository that uses LFS gets it set up and its LFS files downloaded,
  // even when git-lfs is not configured globally (a failure only means the
  // LFS view will offer it again; the clone itself succeeded).
  if (request.lfs !== false) await lfsAuto(request.destination).catch(() => undefined);
  return repositorySummary(request.destination);
}

function withAuth(url: string, username?: string | null, token?: string | null): string {
  if (!token) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      parsed.username = username && username.length > 0 ? username : "oauth2";
      parsed.password = token;
      return parsed.toString();
    }
  } catch {
    // not a URL we understand; leave as-is
  }
  return url;
}

/** Runs a checkout with the working tree's changes stashed first and popped
 *  back on top afterwards, so changes that touch the same files as the other
 *  branch do not block it. Only when needed: a change to a file the checkout
 *  rewrites (one that differs between HEAD and any of `targets`); otherwise
 *  git carries the changes over by itself. If popping conflicts, the changes
 *  stay in the stash too and the message says so. */
async function withAutostash<T extends { message: string | null }>(inputPath: string, label: string, targets: string[], run: () => Promise<T>): Promise<T> {
  if (!(await hasHead(inputPath))) return run();
  const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
  const changed = new Set(lines(await checkedStdout(inputPath, ["diff", "--name-only", "--ignore-submodules=dirty", "HEAD"])));
  if (!changed.size) return run();
  let needed = false;
  for (const target of targets) {
    const touched = await runGit(inputPath, ["diff", "--name-only", "--no-renames", "HEAD", target, "--"]);
    if (touched.code === 0 && lines(touched.stdout).some((file) => changed.has(file))) { needed = true; break; }
  }
  if (!needed) return run();
  const dirty = changed.size;
  await checked(inputPath, ["stash", "push", "--quiet", "-m", `Chrono autostash: ${label}`]);
  const pop = async () => {
    const popped = await runGit(inputPath, ["stash", "pop", "--quiet"]);
    return popped.code === 0;
  };
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await pop();
    throw error;
  }
  const files = dirty === 1 ? "1 changed file was" : `${dirty} changed files were`;
  const note = (await pop())
    ? `your ${files} stashed and put back on top`
    : `your ${files} stashed, but putting them back on top conflicted: resolve the conflicts; the changes are also kept in the stash (stash@{0}) until you drop it`;
  return { ...result, message: result.message ? `${result.message}; ${note}` : `${note.charAt(0).toUpperCase()}${note.slice(1)}` };
}

export async function switchBranch(inputPath: string, branch: string): Promise<{ message: string | null }> {
  if (!branch.trim() || branch.startsWith("-")) throw invalidError("invalid branch name");
  return withAutostash(inputPath, `checkout ${branch}`, [`refs/heads/${branch}`], async () => {
    await checked(inputPath, ["switch", branch]);
    return { message: null };
  });
}

export interface RemoteCheckout {
  /** The local branch that is checked out now. */
  branch: string;
  /** What happened, when it is not simply "a new branch was created". */
  message: string | null;
}

/** Check out a remote branch ("origin/main"). Without a local branch of that
 *  name, creates one that tracks it. With one, checks that one out instead of
 *  failing ("a branch named 'main' already exists"). If it tracks this remote
 *  branch and is only behind, it is fast-forwarded. It is never moved back,
 *  and commits of its own are never dropped. */
export async function checkoutRemoteBranch(inputPath: string, remoteBranch: string): Promise<RemoteCheckout> {
  const name = remoteBranch.trim().replace(/^refs\/remotes\//, "");
  if (!name || name.startsWith("-") || name.includes("\0")) throw invalidError("invalid branch name");
  // Remote names may contain "/", so take the longest remote the name starts with.
  const remotes = (await checkedStdout(inputPath, ["remote"])).split("\n").map((line) => line.trim()).filter(Boolean);
  const remote = remotes.filter((candidate) => name.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0];
  if (!remote) {
    await checked(inputPath, ["switch", "--track", name]);
    return { branch: name, message: null };
  }
  const local = name.slice(remote.length + 1);
  return withAutostash(inputPath, `checkout ${name}`, [`refs/heads/${local}`, `refs/remotes/${name}`], () => checkoutRemoteInto(inputPath, name, local));
}

async function checkoutRemoteInto(inputPath: string, name: string, local: string): Promise<RemoteCheckout> {
  const remoteRef = `refs/remotes/${name}`;
  const localRef = `refs/heads/${local}`;
  if ((await runGit(inputPath, ["rev-parse", "--verify", "--quiet", localRef])).code !== 0) {
    await checked(inputPath, ["switch", "-c", local, "--track", name]);
    return { branch: local, message: null };
  }

  const wasCurrent = (await runGit(inputPath, ["symbolic-ref", "--quiet", "HEAD"])).stdout.trim() === localRef;
  if (!wasCurrent) await checked(inputPath, ["switch", local]);
  const opening = wasCurrent ? `${local} is already checked out` : `Switched to your local ${local}`;
  const counts = (await checkedStdout(inputPath, ["rev-list", "--left-right", "--count", `${localRef}...${remoteRef}`])).trim().split(/\s+/).map(Number);
  const [ahead, behind] = [counts[0] || 0, counts[1] || 0];
  const commits = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;
  const upstream = (await runGit(inputPath, ["for-each-ref", "--format=%(upstream)", localRef])).stdout.trim();
  if (upstream !== remoteRef) {
    if (!ahead && !behind) return { branch: local, message: `${opening}; it is at the same commit as ${name}` };
    const tracks = upstream ? `it tracks ${upstream.replace(/^refs\/(remotes|heads)\//, "")}` : "it tracks no remote branch";
    return { branch: local, message: `${opening}; ${tracks}, not ${name}, so it was left where it is (${commits(ahead)} ahead, ${commits(behind)} behind ${name})` };
  }
  if (!behind) return { branch: local, message: ahead ? `${opening}; it has ${commits(ahead)} that are not on ${name} yet (push to publish them)` : `${opening} and up to date with ${name}` };
  if (ahead) return { branch: local, message: `${opening}; it and ${name} have diverged (${commits(ahead)} ahead, ${commits(behind)} behind): pull to combine them` };
  const forwarded = await runGit(inputPath, ["merge", "--ff-only", "--quiet", remoteRef]);
  if (forwarded.code !== 0) {
    const reason = forwarded.stderr.split("\n").map((line) => line.trim()).find((line) => /^(error|fatal):/.test(line))?.replace(/^(error|fatal):\s*/, "") ?? "git merge --ff-only failed";
    return { branch: local, message: `${opening}; it is ${commits(behind)} behind ${name} but could not be fast-forwarded: ${reason}` };
  }
  return { branch: local, message: `${opening} and fast-forwarded ${commits(behind)} to ${name}` };
}

export async function createBranch(inputPath: string, branch: string): Promise<void> {
  await checked(inputPath, ["switch", "-c", branch]);
}

/** Create a branch at an explicit revision without changing the checked-out branch. */
export async function createBranchAt(inputPath: string, branch: string, revision: string): Promise<void> {
  const name = branch.trim();
  const rev = revision.trim();
  if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.startsWith("-") || name.endsWith("/") || name.includes("..") || name.includes("@{")) {
    throw invalidError("invalid branch name");
  }
  if (!rev || rev.startsWith("-") || rev.includes("\0")) throw invalidError("invalid revision");
  await checked(inputPath, ["branch", name, rev]);
}

export async function resetTo(inputPath: string, revision: string, mode: "soft" | "mixed" | "hard"): Promise<CommandResult> {
  const rev = revision.trim();
  if (!rev || rev.startsWith("-") || rev.includes("\0")) throw invalidError("invalid revision");
  if (mode !== "soft" && mode !== "mixed" && mode !== "hard") throw invalidError("reset mode must be soft, mixed or hard");
  return checked(inputPath, ["reset", `--${mode}`, rev]);
}

export async function runWorkflow(inputPath: string, request: WorkflowRequest): Promise<CommandResult> {
  // `submodule update` leaves submodules detached: detached work is kept on a
  // branch first, and checkouts on a branch tip go back on that branch after.
  if (request.operation === "submodule_update") return aroundSubmoduleUpdate(inputPath, [], false, () => checked(inputPath, workflowArgs(request)));
  if (request.operation === "submodule_init_path" || request.operation === "submodule_update_path") return aroundSubmoduleUpdate(inputPath, [request.args[0] ?? ""], false, () => checked(inputPath, workflowArgs(request)));
  return checked(inputPath, workflowArgs(request));
}

function requireArgs(request: WorkflowRequest, count: number): string[] {
  if (request.args.length < count) {
    throw invalidError(`${request.operation} requires at least ${count} arguments`);
  }
  return request.args.slice(0, count);
}

function workflowArgs(request: WorkflowRequest): string[] {
  switch (request.operation) {
    case "worktree_list":
      return ["worktree", "list", "--porcelain"];
    case "worktree_add": {
      const [location, commit] = requireArgs(request, 2);
      return ["worktree", "add", location, commit];
    }
    case "worktree_remove": {
      const [location] = requireArgs(request, 1);
      return ["worktree", "remove", location];
    }
    case "worktree_prune":
      return ["worktree", "prune", "--verbose"];
    case "sparse_set":
      return ["sparse-checkout", "set", "--cone", ...requireArgs(request, 1)];
    case "sparse_disable":
      return ["sparse-checkout", "disable"];
    case "sparse_add":
      return ["sparse-checkout", "add", ...requireArgs(request, 1).concat(request.args.slice(1)).filter((arg) => !arg.startsWith("-"))];
    case "sparse_reapply":
      return ["sparse-checkout", "reapply"];
    case "sparse_list":
      return ["sparse-checkout", "list"];
    case "submodule_update":
      return ["submodule", "update", "--init", "--recursive"];
    case "submodule_sync":
      return ["submodule", "sync", "--recursive"];
    case "submodule_init_path":
      return ["submodule", "update", "--init", "--recursive", "--", requireArgs(request, 1)[0]];
    case "submodule_update_path":
      return ["submodule", "update", "--init", "--recursive", "--", requireArgs(request, 1)[0]];
    case "stash_list":
      return ["stash", "list"];
    case "stash_push":
      return ["stash", "push", "-u", "-m", request.args[0] ?? "Chrono Next stash"];
    case "stash_pop":
      return request.args.length > 0 ? ["stash", "pop", requireArgs(request, 1)[0]] : ["stash", "pop"];
    case "stash_apply":
      return ["stash", "apply", requireArgs(request, 1)[0]];
    case "stash_drop":
      return ["stash", "drop", requireArgs(request, 1)[0]];
    case "checkout_tag": {
      const [revision] = requireArgs(request, 1);
      if (revision.startsWith("-") || revision.includes("\0")) throw invalidError("invalid revision");
      return ["switch", "--detach", revision];
    }
    case "bisect_start": {
      const [bad, good] = requireArgs(request, 2);
      return ["bisect", "start", bad, good];
    }
    case "bisect_good": {
      const [commit] = requireArgs(request, 1);
      return ["bisect", "good", commit];
    }
    case "bisect_bad": {
      const [commit] = requireArgs(request, 1);
      return ["bisect", "bad", commit];
    }
    case "bisect_reset":
      return ["bisect", "reset"];
    case "reflog":
      return ["reflog", "show", "--date=iso"];
    case "cherry_pick": {
      const [commit] = requireArgs(request, 1);
      return ["cherry-pick", commit];
    }
    case "revert": {
      const [commit] = requireArgs(request, 1);
      return ["revert", "--no-edit", commit];
    }
    case "lfs_locks":
      return ["lfs", "locks"];
    case "lfs_pull":
      return ["lfs", "pull"];
    case "lfs_prune":
      return ["lfs", "prune"];
    case "maintenance":
      return ["maintenance", "run"];
    case "fsck":
      return ["fsck", "--full", "--no-reflogs"];
    default:
      throw invalidError(`unknown workflow: ${request.operation}`);
  }
}
