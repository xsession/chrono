// Commits that reach into submodules, at any depth.
//
// Committing a superproject while a submodule has changes normally records the
// submodule's old commit and leaves its edits behind ("modified content", the
// "-dirty" state). Chrono instead treats the submodule's staged changes as part
// of the commit: each submodule with staged changes gets its own normal commit,
// deepest first, and every parent then stages the submodule's new commit id
// before committing itself. Staging a submodule from its parent stages the
// changes inside it, so "Stage all & commit" works the same way.

import { existsSync } from "node:fs";
import path from "node:path";
import { invalidError } from "./lib/errors.ts";
import { hasHead, runGit } from "./lib/git.ts";
import { branchForCommit } from "./submodules.ts";

export interface NestedCommit {
  /** Submodule path relative to the repository the commit started in. */
  path: string;
  commit: string;
  /** Committed on a detached HEAD: no branch points at the new commit. */
  detached: boolean;
  /** Branch that was checked out first because it pointed at the old HEAD. */
  attachedTo: string | null;
}

export interface NestedCommitOptions {
  message: string;
  signoff?: boolean;
  noVerify?: boolean;
  /** Environment for every git commit (author/committer identity). */
  env?: Record<string, string>;
}

export class NestedCommitError extends Error {
  readonly repository: string;
  readonly output: string;
  readonly exitCode: number;
  readonly done: NestedCommit[];
  constructor(repository: string, output: string, exitCode: number, done: NestedCommit[]) {
    super(`commit in submodule ${repository} failed`);
    this.repository = repository;
    this.output = output;
    this.exitCode = exitCode;
    this.done = done;
  }
}

const MAX_DEPTH = 8;

/** Initialised submodules of `dir` (gitlinks with a checkout), relative paths. */
export async function submodulesOf(dir: string): Promise<string[]> {
  const listed = await runGit(dir, ["ls-files", "-s", "-z"]);
  if (listed.code !== 0) return [];
  const paths: string[] = [];
  for (const entry of listed.stdout.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const relative = entry.slice(tab + 1);
    // A conflicted gitlink is listed once per stage.
    if (!paths.includes(relative) && existsSync(path.join(dir, relative, ".git"))) paths.push(relative);
  }
  return paths;
}

/** A merge, rebase, cherry-pick or revert that is under way in `dir`. */
async function operationInProgress(dir: string): Promise<string | null> {
  const gitDir = (await runGit(dir, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  if (!gitDir) return null;
  if (existsSync(path.join(gitDir, "rebase-merge")) || existsSync(path.join(gitDir, "rebase-apply"))) return "rebase";
  if (existsSync(path.join(gitDir, "MERGE_HEAD"))) return "merge";
  if (existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry-pick";
  if (existsSync(path.join(gitDir, "REVERT_HEAD"))) return "revert";
  return null;
}

async function hasConflicts(dir: string): Promise<boolean> {
  return (await runGit(dir, ["ls-files", "--unmerged"])).stdout.trim().length > 0;
}

async function hasAnyChange(dir: string): Promise<boolean> {
  const status = await runGit(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  return status.code === 0 && status.stdout.length > 0;
}

async function hasStaged(dir: string): Promise<boolean> {
  // Exit code 1: the index differs from HEAD (or, before the first commit, from empty).
  return (await runGit(dir, ["diff", "--cached", "--quiet", "--ignore-submodules=none"])).code === 1;
}

/** Stage everything inside `dir`, nested submodules first. */
async function stageInside(dir: string, depth: number, label: string): Promise<void> {
  // `git add -A` would mark unresolved conflicts as resolved, markers and all.
  if (await hasConflicts(dir)) throw invalidError(`${label} has unresolved conflicts: resolve them inside the submodule first (staging it from here would mark them resolved)`);
  if (depth < MAX_DEPTH) {
    for (const sub of await submodulesOf(dir)) {
      const absolute = path.join(dir, sub);
      if (await hasAnyChange(absolute)) await stageInside(absolute, depth + 1, `${label}/${sub}`);
    }
  }
  const added = await runGit(dir, ["add", "-A"]);
  if (added.code !== 0) throw invalidError(`could not stage changes in ${dir}: ${added.stderr.trim()}`);
}

/** Unstage everything inside `dir`, nested submodules too. */
async function unstageInside(dir: string, depth: number): Promise<void> {
  if (depth < MAX_DEPTH) {
    for (const sub of await submodulesOf(dir)) await unstageInside(path.join(dir, sub), depth + 1);
  }
  // `git reset` would also end a merge, cherry-pick or revert under way in the
  // submodule (it removes MERGE_HEAD and friends): leave such an index alone.
  if (await operationInProgress(dir)) return;
  if (await hasHead(dir)) await runGit(dir, ["reset", "-q"]);
  else await runGit(dir, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "."]);
}

/** `git add` that, for a submodule path, stages the changes inside it as well. */
export async function stagePathsNested(root: string, files: string[]): Promise<void> {
  if (!files.length) return;
  const subs = new Set(await submodulesOf(root));
  for (const file of files) {
    const clean = file.replace(/[\\/]+$/, "");
    if (subs.has(clean) && await hasAnyChange(path.join(root, clean))) await stageInside(path.join(root, clean), 1, clean);
  }
  const added = await runGit(root, ["add", "--", ...files]);
  if (added.code !== 0) throw invalidError(added.stderr.trim() || "git add failed");
}

/** `git restore --staged` that, for a submodule path, also unstages inside it. */
export async function unstagePathsNested(root: string, files: string[]): Promise<void> {
  if (!files.length) return;
  const subs = new Set(await submodulesOf(root));
  for (const file of files) {
    const clean = file.replace(/[\\/]+$/, "");
    if (subs.has(clean)) await unstageInside(path.join(root, clean), 1);
  }
  const restored = (await hasHead(root))
    ? await runGit(root, ["restore", "--staged", "--", ...files])
    : await runGit(root, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...files]);
  if (restored.code !== 0) throw invalidError(restored.stderr.trim() || "git restore --staged failed");
}

/** Whether any submodule below `root` has staged changes waiting to be committed. */
export async function hasStagedSubmodules(root: string, depth = 0): Promise<boolean> {
  if (depth >= MAX_DEPTH) return false;
  for (const sub of await submodulesOf(root)) {
    const absolute = path.join(root, sub);
    if (await hasStaged(absolute) || await hasStagedSubmodules(absolute, depth + 1)) return true;
  }
  return false;
}

/**
 * Commit every submodule below `root` that has staged changes, deepest first,
 * and stage each one's new commit id in its parent. The caller then commits
 * `root` itself. Throws NestedCommitError when a submodule commit fails (for
 * example a hook); commits made before the failure stay.
 */
export async function commitSubmodules(root: string, options: NestedCommitOptions): Promise<NestedCommit[]> {
  if (!options.message.trim()) throw invalidError("commit message is empty");
  const done: NestedCommit[] = [];
  const visit = async (dir: string, prefix: string, depth: number, parent: { dir: string; relative: string } | null): Promise<boolean> => {
    if (depth < MAX_DEPTH) {
      for (const sub of await submodulesOf(dir)) {
        // A submodule that got a new commit is staged in its parent, which
        // then has a change to commit too.
        if (await visit(path.join(dir, sub), `${prefix}${sub}/`, depth + 1, { dir, relative: sub })) {
          const add = await runGit(dir, ["add", "--", sub]);
          if (add.code !== 0) throw new NestedCommitError(prefix.replace(/\/$/, "") || ".", add.stderr, add.code, done);
        }
      }
    }
    // The repository the commit started in is committed by the caller.
    if (depth === 0 || !parent) return false;
    return (await hasStaged(dir)) ? commitHere(dir, prefix, parent) : false;
  };
  const commitHere = async (dir: string, prefix: string, parent: { dir: string; relative: string }): Promise<boolean> => {
    // A commit made now would conclude that operation with this message.
    const busy = await operationInProgress(dir);
    if (busy) throw new NestedCommitError(prefix.replace(/\/$/, ""), `A ${busy} is under way in this submodule. Finish or abort it there first: committing from the parent repository would conclude it with the parent's commit message.`, 1, done);
    // On a detached HEAD the commit would be on no branch: use the branch
    // whose tip this checkout sits on (the tracked one first).
    const placed = await branchForCommit(parent.dir, parent.relative, dir);
    const attachedTo = placed.attached ? placed.branch : null;
    const args = ["commit", "-m", options.message];
    if (options.signoff) args.push("--signoff");
    if (options.noVerify) args.push("--no-verify");
    const result = await runGit(dir, args, options.env ?? {});
    const where = prefix.replace(/\/$/, "");
    if (result.code !== 0) throw new NestedCommitError(where, [result.stdout, result.stderr].filter(Boolean).join("\n"), result.code, done);
    const sha = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
    const detached = (await runGit(dir, ["symbolic-ref", "-q", "HEAD"])).code !== 0;
    done.push({ path: where, commit: sha, detached, attachedTo });
    return true;
  };
  await visit(root, "", 0, null);
  return done;
}
