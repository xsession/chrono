// Merging or rebasing the same-named branch in many submodules at once.
//
// Work that spans a superproject often lives on one branch name in several
// submodules (docs/user-guide in eight of them). Bringing it back is the same
// two commands in each, with a different target where one submodule calls its
// main line `main` and another `master`. This runs them for every selected
// submodule, after a preview that says what each would do.
import fs from "node:fs";
import path from "node:path";
import { AppError } from "./lib/errors.ts";
import { repositoryRoot, runGit } from "./lib/git.ts";
import { predictConflicts } from "./features.ts";
import { checkedOutHead, pool, resolveTargets } from "./submodules.ts";

export type IntegrateMode = "merge" | "rebase";

export interface IntegratePlanRow {
  path: string;
  initialized: boolean;
  /** The branch checked out, or null on a detached HEAD. */
  current: string | null;
  /** Local branches, and those only a remote has. */
  branches: string[];
  remoteOnly: string[];
  /** The branch its remote calls the main line (main, master…), when known. */
  defaultBranch: string | null;
}

export interface IntegrateRequest {
  targets: string[];
  mode: IntegrateMode;
  /** The branch with the work. */
  source: string;
  /** Merge into / rebase onto this branch; empty: the default branch of each submodule. */
  target: string;
  /** Only say what would happen. */
  preview?: boolean;
  /** Leave a submodule that conflicts in that state, to be resolved there (default: undo it). */
  keepConflicts?: boolean;
  /** Merge: always make a merge commit. */
  noFastForward?: boolean;
  /** Stage the new commit of each submodule in the repository that contains it. */
  record?: boolean;
}

export interface IntegrateResult {
  path: string;
  /** conflict: it does (or would) not go through without resolving. */
  status: "ok" | "skipped" | "failed" | "conflict";
  message: string;
  source?: string;
  target?: string;
  /** Commits that are (or would be) brought over. */
  commits?: number;
  conflicts?: string[];
  before?: string;
  after?: string;
}

const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const lastLine = (text: string) => lines(text).pop() ?? "";
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function branchName(value: string, what: string): string {
  const name = value.trim();
  if (!name || name.startsWith("-") || /[\s~^:?*[\\]|\.\.|@\{|^\/|\/$|\.lock$/.test(name)) throw new AppError("invalid", `invalid ${what} branch name: ${value}`);
  return name;
}

async function remotesOf(repo: string): Promise<string[]> {
  const names = lines((await runGit(repo, ["remote"])).stdout);
  return [...names.filter((name) => name === "origin"), ...names.filter((name) => name !== "origin")];
}

async function defaultBranchOf(repo: string, remotes: string[], local: string[]): Promise<string | null> {
  for (const remote of remotes) {
    const head = (await runGit(repo, ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`])).stdout.trim();
    if (head.startsWith(`${remote}/`)) return head.slice(remote.length + 1);
  }
  return ["main", "master", "develop", "trunk"].find((name) => local.includes(name)) ?? null;
}

async function describe(repo: string): Promise<Omit<IntegratePlanRow, "path" | "initialized">> {
  const [current, refs, remotes] = await Promise.all([
    runGit(repo, ["symbolic-ref", "-q", "--short", "HEAD"]),
    runGit(repo, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]),
    remotesOf(repo),
  ]);
  const local: string[] = [];
  const remote = new Set<string>();
  for (const ref of lines(refs.stdout)) {
    if (ref.startsWith("refs/heads/")) local.push(ref.slice(11));
    else {
      const owner = remotes.find((name) => ref.startsWith(`refs/remotes/${name}/`));
      const name = owner ? ref.slice(`refs/remotes/${owner}/`.length) : "";
      if (name && name !== "HEAD") remote.add(name);
    }
  }
  return {
    current: current.code === 0 ? current.stdout.trim() : null,
    branches: local.sort(),
    remoteOnly: [...remote].filter((name) => !local.includes(name)).sort(),
    defaultBranch: await defaultBranchOf(repo, remotes, local),
  };
}

/** The branches of every selected submodule, for choosing what to merge where. */
export async function integratePlan(inputPath: string, targets: string[]): Promise<IntegratePlanRow[]> {
  const root = await repositoryRoot(inputPath);
  const picked = await resolveTargets(root, targets);
  return pool(picked, 6, async (link) => {
    const absolute = path.join(root, link.path);
    if (!(await checkedOutHead(absolute))) return { path: link.path, initialized: false, current: null, branches: [], remoteOnly: [], defaultBranch: null };
    return { path: link.path, initialized: true, ...(await describe(absolute)) };
  });
}

/** `refs/heads/<name>`, else the branch of that name a remote has. */
async function findBranch(repo: string, name: string, remotes: string[]): Promise<{ ref: string; local: boolean; remote: string | null } | null> {
  if ((await runGit(repo, ["rev-parse", "-q", "--verify", `refs/heads/${name}^{commit}`])).code === 0) return { ref: `refs/heads/${name}`, local: true, remote: null };
  for (const remote of remotes) {
    if ((await runGit(repo, ["rev-parse", "-q", "--verify", `refs/remotes/${remote}/${name}^{commit}`])).code === 0) return { ref: `refs/remotes/${remote}/${name}`, local: false, remote };
  }
  return null;
}

async function inProgress(repo: string): Promise<string | null> {
  const gitDir = (await runGit(repo, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  if (!gitDir) return null;
  const marks: Array<[string, string]> = [["MERGE_HEAD", "merge"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]];
  return marks.find(([file]) => fs.existsSync(path.join(gitDir, file)))?.[1] ?? null;
}

const count = async (repo: string, range: string) => Number((await runGit(repo, ["rev-list", "--count", range])).stdout.trim()) || 0;
const conflicted = async (repo: string) => lines((await runGit(repo, ["diff", "--name-only", "--diff-filter=U"])).stdout);

async function integrateOne(repo: string, linkPath: string, request: IntegrateRequest): Promise<IntegrateResult> {
  const result = (status: IntegrateResult["status"], message: string, more: Partial<IntegrateResult> = {}): IntegrateResult => ({ path: linkPath, status, message, ...more });
  const before = await checkedOutHead(repo);
  if (!before) return result("skipped", "not initialized");
  const remotes = await remotesOf(repo);
  const state = await describe(repo);
  const targetName = request.target || state.defaultBranch;
  if (!targetName) return result("skipped", "its default branch is not known: choose the target branch by name");
  const names = { source: request.source, target: targetName };
  if (request.source === targetName) return result("skipped", `${targetName} is the target here`, names);
  const source = await findBranch(repo, request.source, remotes);
  if (!source) return result("skipped", `no branch ${request.source} here`, names);
  const target = await findBranch(repo, targetName, remotes);
  if (!target) return result("skipped", `no branch ${targetName} here`, names);

  const merge = request.mode === "merge";
  const ahead = await count(repo, `${target.ref}..${source.ref}`); // commits of the work
  const behind = await count(repo, `${source.ref}..${target.ref}`); // commits the work does not have
  if (merge && ahead === 0) return result("skipped", `${targetName} already has all of ${request.source}`, names);
  if (!merge && behind === 0) return result("skipped", `${request.source} is already on top of ${targetName}`, names);
  const commits = ahead;
  const fastForward = merge && behind === 0 && !request.noFastForward;
  const what = merge
    ? `${plural(ahead, "commit")} into ${targetName}${fastForward ? " · fast-forward" : " · merge commit"}`
    : `${plural(ahead, "commit")} of ${request.source} onto ${targetName} (${plural(behind, "new commit")} there)`;

  const running = await inProgress(repo);
  if (running) return result("skipped", `a ${running} is in progress here: finish or abort it first`, { ...names, commits });
  const dirty = lines((await runGit(repo, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty"])).stdout).length;
  if (dirty) return result("skipped", `${plural(dirty, "uncommitted change")}: commit or stash first`, { ...names, commits });

  if (request.preview) {
    if (fastForward) return result("ok", what, { ...names, commits });
    // predictConflicts: for a merge, `source` goes into `target`; for a rebase, `target` is replayed onto `source`.
    const prediction = merge ? await predictConflicts(repo, "merge", source.ref, target.ref) : await predictConflicts(repo, "rebase", target.ref, source.ref);
    if (!prediction.clean) return result("conflict", `${what} · ${plural(prediction.files.length, "file")} would conflict${prediction.approximate ? " (estimate)" : ""}`, { ...names, commits, conflicts: prediction.files });
    return result("ok", `${what}${prediction.supported ? "" : " · conflicts not predicted (needs git 2.38)"}`, { ...names, commits });
  }

  // The branch that receives the result: the target of a merge, the work of a rebase.
  const receiving = merge ? { name: targetName, at: target } : { name: request.source, at: source };
  const back = async () => { await runGit(repo, state.current ? ["switch", state.current] : ["switch", "--detach", before]); };
  if (state.current !== receiving.name) {
    const out = receiving.at.local
      ? await runGit(repo, ["switch", receiving.name])
      : await runGit(repo, ["switch", "-c", receiving.name, "--track", `${receiving.at.remote}/${receiving.name}`]);
    if (out.code !== 0) return result("failed", lastLine(out.stderr) || `could not switch to ${receiving.name}`, { ...names, commits });
  }
  const noEditor = { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };
  const run = merge
    ? await runGit(repo, ["merge", "--no-edit", ...(request.noFastForward ? ["--no-ff"] : []), "-m", `Merge branch '${request.source}' into ${targetName}`, source.ref], noEditor)
    : await runGit(repo, ["rebase", target.ref], noEditor);
  if (run.code === 0) {
    const after = (await checkedOutHead(repo)) ?? before;
    const done = merge ? `merged ${what}` : `rebased ${what}`;
    return result("ok", `${done} · ${receiving.name} is at ${after.slice(0, 8)}`, { ...names, commits, before, after });
  }
  const files = await conflicted(repo);
  const stillRunning = await inProgress(repo);
  if (!stillRunning) {
    // Refused before it began (untracked files in the way, a hook…): nothing to undo but the switch.
    await back();
    return result("failed", lastLine(run.stderr) || lastLine(run.stdout) || `${request.mode} failed`, { ...names, commits });
  }
  if (request.keepConflicts) {
    return result("conflict", `${plural(files.length, "file")} in conflict on ${receiving.name}: open this submodule to resolve and continue the ${request.mode}`, { ...names, commits, conflicts: files, before });
  }
  await runGit(repo, [request.mode, "--abort"]);
  await back();
  return result("conflict", `${plural(files.length, "file")} in conflict: undone, nothing changed here`, { ...names, commits, conflicts: files });
}

/** Merges `source` into the target branch, or rebases it onto it, in every selected submodule. */
export async function integrateBranches(inputPath: string, given: IntegrateRequest): Promise<IntegrateResult[]> {
  if (given.mode !== "merge" && given.mode !== "rebase") throw new AppError("invalid", `unknown mode ${String(given.mode)}`);
  if (!given.targets.length) throw new AppError("invalid", "select at least one submodule");
  const request: IntegrateRequest = { ...given, source: branchName(given.source, "source"), target: given.target.trim() ? branchName(given.target, "target") : "" };
  const root = await repositoryRoot(inputPath);
  const picked = await resolveTargets(root, request.targets);
  const results = new Map<string, IntegrateResult>();
  // Nested ones first: a submodule that contains others is merged when theirs are done.
  const depths = [...new Set(picked.map((link) => link.depth))].sort((a, b) => b - a);
  for (const depth of depths) {
    await pool(picked.filter((link) => link.depth === depth), request.preview ? 6 : 3, async (link) => {
      try {
        results.set(link.path, await integrateOne(path.join(root, link.path), link.path, request));
      } catch (error) {
        results.set(link.path, { path: link.path, status: "failed", message: lastLine(String((error as Error).message ?? error)) });
      }
    });
    if (request.record && !request.preview) {
      for (const link of picked.filter((entry) => entry.depth === depth)) {
        const result = results.get(link.path);
        if (result?.status !== "ok" || !result.after || result.after === link.recorded) continue;
        const parent = link.parent ? path.join(root, link.parent) : root;
        const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
        const staged = await runGit(parent, ["add", "--", relative]);
        result.message += staged.code === 0 ? ` · staged in ${link.parent ?? "the superproject"}` : ` · not staged: ${lastLine(staged.stderr)}`;
      }
    }
  }
  return picked.map((link) => results.get(link.path)!);
}
