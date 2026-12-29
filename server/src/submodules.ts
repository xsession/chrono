// Recursive submodule overview ("project map") for superprojects with deep
// submodule hierarchies (e.g. Renode: 15+ submodules, 3–4 levels deep).
//
// One `git submodule status --recursive` lists every node; each initialized
// submodule then gets one `status --porcelain=v2 --branch` (in a bounded
// pool) for branch / upstream / dirty counts. Nested submodules are reported
// as their own nodes, so a parent's change count ignores dirty children
// (`--ignore-submodules=dirty`) but still counts a moved gitlink.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "./lib/errors.ts";
import { checkedStdout, gitErrorText, repositoryRoot, runGit, worktreeStatus, type WorktreeStatus } from "./lib/git.ts";
import { finishStream, runGitStreaming } from "./lib/streams.ts";
import { gitProcessEnv } from "./lib/gitCredentials.ts";
import { isPermissionDenied, pushToFork } from "./forkPush.ts";

export type SubmoduleState = "ok" | "drift" | "uninitialized" | "conflict";

export interface SubmoduleNode {
  /** Path relative to the superproject root that was asked for. */
  path: string;
  /** Last path segment, for compact display. */
  name: string;
  /** Path of the nearest enclosing submodule, or null for top-level ones. */
  parent: string | null;
  depth: number;
  state: SubmoduleState;
  /** Commit checked out in the submodule (or recorded commit if uninitialized). */
  commit: string;
  /** Commit the parent repository records, when it differs from `commit`. */
  recorded: string | null;
  /** How far the checkout is from the recorded commit (ahead = new commits in the submodule). */
  drift: { ahead: number; behind: number } | null;
  branch: string | null;
  upstream: string | null;
  /** The remote the branch pushes to when that is not the one it pulls from (branch.<name>.pushRemote). */
  pushTo?: string | null;
  ahead: number;
  behind: number;
  /** Tracked files changed in this submodule (staged or not), excluding nested submodule contents. */
  changes: number;
  untracked: number;
  conflicts: number;
  url: string | null;
  /** Number of direct child submodules. */
  children: number;
  /** Descendant nodes that need attention (dirty, drifted, uninitialized, conflicted). */
  attentionBelow: number;
  /** Branch the submodule follows (.gitmodules `branch`, else origin's default) and
   *  how many commits the checked-out commit is behind its last-fetched tip. */
  tracking: { branch: string; behind: number } | null;
}

export interface SubmoduleTree {
  root: string;
  nodes: SubmoduleNode[];
  maxDepth: number;
  totals: { all: number; dirty: number; drift: number; uninitialized: number; conflict: number; detached: number; outdated: number };
  /** Superprojects enclosing `root`, outermost first (for breadcrumbs). */
  superprojects: Array<{ path: string; name: string }>;
}

export async function pool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Parses one line of `git submodule status` output. */
export function parseSubmoduleStatusLine(line: string): { status: string; commit: string; path: string; describe: string } | null {
  if (!line.trim()) return null;
  const status = line.slice(0, 1);
  const rest = line.slice(1);
  const match = /^([0-9a-f]{40,64}) (.+?)(?: \((.*)\))?$/.exec(rest);
  if (!match) return null;
  return { status, commit: match[1], path: match[2], describe: match[3] ?? "" };
}

/** Parses `git status --porcelain=v2 --branch` output into counters. */
export function parsePorcelainV2(text: string) {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let changes = 0;
  let untracked = 0;
  let conflicts = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("# branch.head ")) {
      const value = line.slice(14).trim();
      branch = value === "(detached)" ? null : value;
    } else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18).trim();
    else if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+) -(\d+)/.exec(line);
      if (match) { ahead = Number(match[1]); behind = Number(match[2]); }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) changes += 1;
    else if (line.startsWith("u ")) conflicts += 1;
    else if (line.startsWith("? ")) untracked += 1;
  }
  return { branch, upstream, ahead, behind, changes, untracked, conflicts };
}

/** Walks `--show-superproject-working-tree` upwards, outermost first. */
export async function superprojectChain(root: string): Promise<Array<{ path: string; name: string }>> {
  const chain: Array<{ path: string; name: string }> = [];
  let current = root;
  for (let guard = 0; guard < 16; guard += 1) {
    const output = await runGit(current, ["rev-parse", "--show-superproject-working-tree"]);
    const parent = output.code === 0 ? output.stdout.trim() : "";
    if (!parent || parent === current) break;
    chain.unshift({ path: parent, name: path.basename(parent) });
    current = parent;
  }
  return chain;
}

interface Gitlink { path: string; recorded: string; stage: number; parent: string | null; depth: number }

/** Gitlinks of one repository (mode 160000 index entries), relative to it. */
async function gitlinksOf(repo: string): Promise<Array<{ path: string; sha: string; stage: number }>> {
  // Spelled like nestedCommit.submodulesOf: requests that arrive together
  // (submodule tree, fork tree) then share one git process per repository.
  const output = await runGit(repo, ["ls-files", "-s", "-z"]);
  if (output.code !== 0) return [];
  const result: Array<{ path: string; sha: string; stage: number }> = [];
  for (const record of output.stdout.split("\0")) {
    if (!record.startsWith("160000 ")) continue;
    const match = /^160000 ([0-9a-f]+) (\d)\t(.+)$/s.exec(record);
    if (match) result.push({ sha: match[1], stage: Number(match[2]), path: match[3] });
  }
  return result;
}

/** True when `dir` is itself the top of a checked-out repository (an
 *  uninitialized submodule is an empty folder inside the parent's work tree,
 *  where `git -C dir` would silently answer for the parent). */
export async function checkedOutHead(dir: string): Promise<string | null> {
  const output = await runGit(dir, ["rev-parse", "--show-toplevel", "HEAD"]);
  if (output.code !== 0) return null;
  const [top, head] = output.stdout.trim().split("\n");
  return top && path.resolve(top) === path.resolve(dir) ? head?.trim() ?? null : null;
}

/** Walks gitlinks recursively (parallel per level) without the
 *  per-submodule dirty scan `git submodule status --recursive` performs. */
export async function walkGitlinks(root: string): Promise<Array<Gitlink & { head: string | null }>> {
  const all: Array<Gitlink & { head: string | null }> = [];
  const visit = async (repoRelative: string | null, depth: number): Promise<void> => {
    if (depth > 32) return;
    const repoAbsolute = repoRelative ? path.join(root, repoRelative) : root;
    const links = await gitlinksOf(repoAbsolute);
    // Conflicted gitlinks appear once per stage; keep the "ours" (2) entry.
    const unique = new Map<string, { path: string; sha: string; stage: number }>();
    for (const link of links) {
      const existing = unique.get(link.path);
      if (!existing || link.stage === 2) unique.set(link.path, { ...link, stage: existing ? Math.max(existing.stage, link.stage) : link.stage });
    }
    await pool([...unique.values()], 8, async (link) => {
      const relative = repoRelative ? `${repoRelative}/${link.path}` : link.path;
      const head = await checkedOutHead(path.join(root, relative));
      all.push({ path: relative, recorded: link.sha, stage: link.stage, parent: repoRelative, depth, head });
      if (head) await visit(relative, depth + 1);
    });
  };
  await visit(null, 0);
  return all.sort((a, b) => a.path.localeCompare(b.path));
}

/** Paths of every checked-out submodule, nested ones included. */
export async function initializedSubmodules(root: string): Promise<string[]> {
  return (await walkGitlinks(root)).filter((link) => link.head).map((link) => link.path);
}

/** Submodules whose recorded commit is checked out detached and is on no
 *  remote: pushing their parents would publish pointers nobody can fetch. */
export async function unpublishedDetached(root: string): Promise<string[]> {
  const links = (await walkGitlinks(root)).filter((link) => link.head && link.head === link.recorded);
  const found: string[] = [];
  await pool(links, 6, async (link) => {
    const absolute = path.join(root, link.path);
    if ((await runGit(absolute, ["symbolic-ref", "-q", "HEAD"])).code === 0) return; // on a branch: pushed with it
    const unpushed = await runGit(absolute, ["rev-list", "--count", link.head!, "--not", "--remotes"]);
    if (unpushed.code === 0 && Number(unpushed.stdout.trim()) > 0) found.push(link.path);
  });
  return found.sort();
}

export async function submoduleTree(inputPath: string): Promise<SubmoduleTree> {
  const root = await repositoryRoot(inputPath);
  const [links, superprojects] = await Promise.all([walkGitlinks(root), superprojectChain(root)]);

  const modulesCache = new Map<string, Promise<ModulesFile>>();
  const modulesOf = (repo: string) => { let cached = modulesCache.get(repo); if (!cached) { cached = readModulesFile(repo); modulesCache.set(repo, cached); } return cached; };

  // A full `git status` in every submodule is what made this slow (30
  // submodules: 30 working-tree scans). A repository's status already says
  // which of its submodules have changes inside, all the way down, so only
  // those are scanned; clean ones get their branch from a cheap ref query.
  const byLink = new Map(links.map((link) => [link.path, link]));
  const statusCache = new Map<string, Promise<WorktreeStatus | null>>();
  const statusOf = (repo: string) => { let cached = statusCache.get(repo); if (!cached) { cached = worktreeStatus(repo).catch(() => null); statusCache.set(repo, cached); } return cached; };
  const reportCache = new Map<string, Promise<Set<string> | null>>();
  /** Submodules of `repo` with changes inside, or null when its status cannot
   *  tell (git is configured to ignore submodule changes there). */
  const dirtyChildren = (repo: string) => {
    let cached = reportCache.get(repo);
    if (!cached) {
      cached = (async () => {
        const [ignoreConfig, ignoreModules, status] = await Promise.all([
          runGit(repo, ["config", "--get-regexp", "^(submodule\\..*\\.ignore|diff\\.ignoresubmodules)$"]),
          runGit(repo, ["config", "-f", ".gitmodules", "--get-regexp", "\\.ignore$"]),
          statusOf(repo),
        ]);
        if (!status || ignoreConfig.stdout.trim() || ignoreModules.stdout.trim()) return null;
        return new Set(status.entries.filter((entry) => entry.submodule && (entry.submodule.modified || entry.submodule.untracked)).map((entry) => entry.path));
      })();
      reportCache.set(repo, cached);
    }
    return cached;
  };
  const cleanCache = new Map<string, Promise<boolean>>();
  const cleanInside = (linkPath: string): Promise<boolean> => {
    let cached = cleanCache.get(linkPath);
    if (!cached) {
      cached = (async () => {
        const link = byLink.get(linkPath)!;
        if (link.parent && await cleanInside(link.parent)) return true;
        const report = await dirtyChildren(link.parent ? path.join(root, link.parent) : root);
        return report !== null && !report.has(link.parent ? link.path.slice(link.parent.length + 1) : link.path);
      })();
      cleanCache.set(linkPath, cached);
    }
    return cached;
  };

  const nodes = await pool(links, 8, async (link): Promise<SubmoduleNode> => {
    const absolute = path.join(root, link.path);
    const state: SubmoduleState = link.stage !== 0 ? "conflict" : !link.head ? "uninitialized" : link.head !== link.recorded ? "drift" : "ok";
    const node: SubmoduleNode = {
      path: link.path,
      name: link.path.split("/").pop() ?? link.path,
      parent: link.parent,
      depth: link.depth,
      state,
      commit: link.head ?? link.recorded,
      recorded: null,
      drift: null,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      changes: 0,
      untracked: 0,
      conflicts: 0,
      url: null,
      children: 0,
      attentionBelow: 0,
      tracking: null,
    };
    const parentAbsolute = link.parent ? path.join(root, link.parent) : root;
    const relativeToParent = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
    const modules = await modulesOf(parentAbsolute);
    if (!link.head) {
      node.url = modules.get(relativeToParent)?.url ?? null;
      return node;
    }
    // One ref query gives the branch, its upstream with ahead/behind, and the
    // remote's default branch (every git process is costly on a slow drive).
    const [url, refs, clean] = await Promise.all([
      runGit(absolute, ["config", "--get", "remote.origin.url"]),
      runGit(absolute, ["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(symref:short)%00%(push:remotename)%00%(upstream:remotename)", "refs/heads", "refs/remotes/origin/HEAD"]),
      cleanInside(link.path),
    ]);
    const refLines = refs.stdout.split("\n").map((line) => line.split("\0"));
    const current = refLines.find((fields) => fields[0] === "*");
    if (current) {
      node.branch = current[1].replace(/^refs\/heads\//, "") || null;
      node.upstream = current[2] || null;
      node.ahead = Number(/ahead (\d+)/.exec(current[3] ?? "")?.[1] ?? 0);
      node.behind = Number(/behind (\d+)/.exec(current[3] ?? "")?.[1] ?? 0);
      if (current[5] && current[5] !== current[6]) node.pushTo = current[5];
    }
    const originDefault = refLines.find((fields) => fields[1] === "refs/remotes/origin/HEAD")?.[4]?.replace(/^origin\//, "") ?? "";
    if (!clean) {
      const status = await statusOf(absolute);
      if (status) {
        node.branch = status.branch;
        node.upstream = status.upstream;
        node.ahead = status.ahead;
        node.behind = status.behind;
        for (const entry of status.entries) {
          if (entry.code === "??") node.untracked += 1;
          else if (entry.code.includes("U") || entry.code === "AA" || entry.code === "DD") node.conflicts += 1;
          // A nested submodule that is only dirty inside is its own node's
          // business; one that moved to another commit is a change here.
          else if (!entry.submodule || entry.submodule.commit) node.changes += 1;
        }
      }
    }
    const configured = modules.get(relativeToParent)?.branch ?? "";
    const wanted = originDefault
      ? { branch: configured && configured !== "." ? configured : originDefault, remote: "origin" }
      : await trackingBranch(modules, relativeToParent, absolute); // no origin/HEAD: look at the other remotes
    if (wanted) {
      if (node.upstream === `${wanted.remote}/${wanted.branch}`) {
        // The checked-out branch tracks it: the counts are already known.
        node.tracking = { branch: wanted.branch, behind: node.behind };
      } else {
        const behind = await runGit(absolute, ["rev-list", "--count", `HEAD..refs/remotes/${wanted.remote}/${wanted.branch}`]);
        if (behind.code === 0) node.tracking = { branch: wanted.branch, behind: Number(behind.stdout.trim()) || 0 };
      }
    }
    node.url = url.code === 0 ? url.stdout.trim() || null : null;
    if (state === "drift") {
      node.recorded = link.recorded;
      const counts = await runGit(absolute, ["rev-list", "--left-right", "--count", `${link.recorded}...${link.head}`]);
      const match = /^(\d+)\s+(\d+)/.exec(counts.stdout.trim());
      if (counts.code === 0 && match) node.drift = { behind: Number(match[1]), ahead: Number(match[2]) };
    }
    return node;
  });

  const byPath = new Map(nodes.map((node) => [node.path, node]));
  const needsAttention = (node: SubmoduleNode) => node.state !== "ok" || node.changes > 0 || node.untracked > 0 || node.conflicts > 0;
  for (const node of nodes) {
    if (node.parent) byPath.get(node.parent)!.children += 1;
    if (needsAttention(node)) {
      for (let cursor = node.parent; cursor; cursor = byPath.get(cursor)?.parent ?? null) byPath.get(cursor)!.attentionBelow += 1;
    }
  }

  return {
    root,
    nodes,
    maxDepth: nodes.reduce((max, node) => Math.max(max, node.depth + 1), 0),
    totals: {
      all: nodes.length,
      dirty: nodes.filter((node) => node.changes > 0 || node.untracked > 0).length,
      drift: nodes.filter((node) => node.state === "drift").length,
      uninitialized: nodes.filter((node) => node.state === "uninitialized").length,
      conflict: nodes.filter((node) => node.state === "conflict" || node.conflicts > 0).length,
      detached: nodes.filter((node) => node.state !== "uninitialized" && !node.branch).length,
      outdated: nodes.filter((node) => (node.tracking?.behind ?? 0) > 0).length,
    },
    superprojects,
  };
}

export type SubmoduleAction = "init" | "update" | "update_remote" | "sync" | "fetch" | "deinit";

/** Runs an action on one submodule (relative path, possibly nested) or, with
 *  an empty target, on every submodule recursively. Nested paths are executed
 *  from their enclosing submodule because `git submodule` only accepts paths
 *  of the repository it runs in. */
export async function submoduleAction(inputPath: string, action: SubmoduleAction, target: string) {
  const root = await repositoryRoot(inputPath);
  if (target && (path.isAbsolute(target) || target.split(/[\\/]/).includes(".."))) throw new AppError("invalid", "Submodule path must be relative to the repository");
  let cwd = root;
  let relative = target;
  if (target) {
    const list = (await walkGitlinks(root)).map((entry) => entry.path);
    if (!list.includes(target)) throw new AppError("invalid", `${target} is not a submodule of this repository`);
    const parent = list.filter((candidate) => target.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0];
    if (parent) { cwd = path.join(root, parent); relative = target.slice(parent.length + 1); }
  }
  const scope = relative ? ["--", relative] : [];
  const args: Record<SubmoduleAction, string[]> = {
    init: ["submodule", "update", "--init", "--recursive", ...scope],
    update: ["submodule", "update", "--init", "--recursive", ...scope],
    update_remote: ["submodule", "update", "--init", "--recursive", "--remote", ...scope],
    sync: ["submodule", "sync", "--recursive", ...scope],
    fetch: [],
    deinit: ["submodule", "deinit", ...scope],
  };
  if (action === "deinit" && !relative) throw new AppError("invalid", "Pick one submodule to deinitialize");
  if (action === "fetch") {
    const where = target ? path.join(root, target) : root;
    return checkedStdout(where, target ? ["fetch", "--all", "--prune"] : ["fetch", "--all", "--prune", "--recurse-submodules=yes"]);
  }
  if (action === "init" || action === "update" || action === "update_remote") {
    const updated = await aroundSubmoduleUpdate(root, target ? [target] : [], action === "update_remote", async () => ({ stdout: await checkedStdout(cwd, args[action]) }));
    return updated.stdout;
  }
  return checkedStdout(cwd, args[action]);
}

// ---------------------------------------------------------------------------
// Removing a submodule from its parent repository: unregister it (deinit),
// drop the gitlink and its .gitmodules entry (git rm, both staged for the
// next commit), and delete the repository data git keeps under
// .git/modules. Local work that would be lost blocks it unless forced.
// ---------------------------------------------------------------------------

export interface SubmoduleRemovalCheck {
  path: string;
  initialized: boolean;
  /** Nested submodules that go with it. */
  nested: string[];
  /** Where removing it loses work: "<path>: <what>". */
  risks: string[];
  /** Repository data that would be deleted (absolute), if any. */
  gitDir: string | null;
}

async function locateSubmodule(root: string, target: string) {
  if (!target || path.isAbsolute(target) || target.split(/[\\/]/).includes("..")) throw new AppError("invalid", "Pick one submodule by its path relative to the repository");
  const links = await walkGitlinks(root);
  const link = links.find((entry) => entry.path === target);
  if (!link) throw new AppError("invalid", `${target} is not a submodule of this repository`);
  const parent = link.parent ?? "";
  const cwd = parent ? path.join(root, parent) : root;
  const relative = parent ? target.slice(parent.length + 1) : target;
  const nested = links.filter((entry) => entry.path.startsWith(`${target}/`));
  const name = (await readModulesFile(cwd)).get(relative)?.name ?? relative;
  return { link, cwd, relative, nested, name };
}

/** The submodule's git directory, only if it lies inside the parent's
 *  modules folder (never a path the parent does not own). */
async function moduleGitDir(cwd: string, name: string, checkout: string | null): Promise<string | null> {
  const modules = path.resolve(cwd, (await checkedStdout(cwd, ["rev-parse", "--git-common-dir"])).trim(), "modules");
  const candidates: string[] = [];
  if (checkout) {
    const own = await runGit(checkout, ["rev-parse", "--absolute-git-dir"]);
    if (own.code === 0) candidates.push(own.stdout.trim());
  }
  candidates.push(path.join(modules, name));
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(modules + path.sep)) continue;
    try { if ((await fs.stat(resolved)).isDirectory()) return resolved; } catch { /* not there */ }
  }
  return null;
}

/** What a repository holds that exists nowhere else. */
async function localWork(where: string, checkedOut: boolean): Promise<string[]> {
  const found: string[] = [];
  if (checkedOut) {
    const status = await runGit(where, ["status", "--porcelain", "--ignore-submodules=dirty"]);
    const lines = status.stdout.split("\n").filter(Boolean);
    if (lines.length) found.push(`${lines.length} uncommitted or untracked file(s)`);
  }
  const unpushed = await runGit(where, ["rev-list", "--count", ...(checkedOut ? ["HEAD"] : []), "--branches", "--not", "--remotes"]);
  const count = Number(unpushed.stdout.trim()) || 0;
  if (unpushed.code === 0 && count > 0) found.push(`${count} commit(s) on no remote`);
  if ((await runGit(where, ["rev-parse", "-q", "--verify", "refs/stash"])).code === 0) found.push("stashed changes");
  return found;
}

export async function submoduleRemovalCheck(inputPath: string, target: string): Promise<SubmoduleRemovalCheck> {
  const root = await repositoryRoot(inputPath);
  const { link, cwd, nested, name } = await locateSubmodule(root, target);
  if (link.stage !== 0) throw new AppError("invalid", `${target} is in a merge conflict; resolve it first`);
  const checkout = link.head ? path.join(root, target) : null;
  const gitDir = await moduleGitDir(cwd, name, checkout);
  const risks: string[] = [];
  const inspect = async (label: string, where: string | null, checkedOut: boolean) => {
    if (!where) return;
    for (const item of await localWork(where, checkedOut)) risks.push(`${label}: ${item}`);
  };
  await inspect(target, checkout ?? gitDir, Boolean(checkout));
  for (const entry of nested) if (entry.head) await inspect(entry.path, path.join(root, entry.path), true);
  return { path: target, initialized: Boolean(link.head), nested: nested.map((entry) => entry.path), risks, gitDir };
}

/** Section of a git-config style text for submodule `name` removed, and
 *  whether any submodule entry is left. */
async function withoutSection(text: string, name: string): Promise<{ text: string; empty: boolean }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chrono-gitmodules-"));
  try {
    const file = path.join(dir, "gitmodules");
    await fs.writeFile(file, text);
    await runGit(null, ["config", "-f", file, "--remove-section", `submodule.${name}`]);
    const left = await runGit(null, ["config", "-f", file, "--get-regexp", "^submodule\\."]);
    const result = await fs.readFile(file, "utf8");
    return { text: result, empty: left.code !== 0 || !left.stdout.trim() };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function removeSubmodule(inputPath: string, target: string, force = false): Promise<string> {
  const root = await repositoryRoot(inputPath);
  const check = await submoduleRemovalCheck(root, target);
  if (check.risks.length && !force) throw new AppError("invalid", `Removing ${target} would lose local work: ${check.risks.join("; ")}`);
  const { cwd, relative, name } = await locateSubmodule(root, target);
  const checkout = path.join(root, target);
  // Old-style submodules keep their .git inside the checkout; move it to
  // .git/modules first so its data is found and deleted like any other.
  if (check.initialized) await runGit(cwd, ["submodule", "absorbgitdirs", "--", relative]);
  const gitDir = check.gitDir ?? await moduleGitDir(cwd, name, check.initialized ? checkout : null);

  // 1. The index, with plumbing: `git rm` and `git submodule deinit` refuse
  //    when .gitmodules has unstaged edits, and would stop halfway. The
  //    staged .gitmodules is rebuilt from the staged copy, so unstaged edits
  //    of the user's stay unstaged.
  const staged = await runGit(cwd, ["ls-files", "-s", "--", ".gitmodules"]);
  const stagedEntry = /^(\d+) ([0-9a-f]+) 0\t/.exec(staged.stdout);
  await checkedStdout(cwd, ["update-index", "--force-remove", "--", relative]);
  if (stagedEntry) {
    const blob = await checkedStdout(cwd, ["cat-file", "blob", stagedEntry[2]]);
    const next = await withoutSection(blob, name);
    if (next.empty && !next.text.trim()) {
      await checkedStdout(cwd, ["update-index", "--force-remove", "--", ".gitmodules"]);
    } else {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chrono-gitmodules-"));
      try {
        const file = path.join(dir, "gitmodules");
        await fs.writeFile(file, next.text);
        const sha = (await checkedStdout(cwd, ["hash-object", "-w", "--", file])).trim();
        await checkedStdout(cwd, ["update-index", "--cacheinfo", `${stagedEntry[1]},${sha},.gitmodules`]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  }

  // 2. The working-tree .gitmodules and the repository's own config.
  const modulesFile = path.join(cwd, ".gitmodules");
  try {
    const next = await withoutSection(await fs.readFile(modulesFile, "utf8"), name);
    if (next.empty && !next.text.trim()) await fs.rm(modulesFile, { force: true });
    else await fs.writeFile(modulesFile, next.text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await runGit(cwd, ["config", "--remove-section", `submodule.${name}`]);

  // 3. The files. Nothing above depends on these, so a folder another
  //    program holds open is reported, not left half-removed.
  const left: string[] = [];
  for (const dir of [checkout, gitDir]) {
    if (!dir) continue;
    try { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
    catch (error) { left.push(`${dir} (${(error as Error).message})`); }
  }
  const where = cwd === root ? "" : ` in ${path.relative(root, cwd).split(path.sep).join("/")}`;
  if (left.length) throw new AppError("command", `${target} is removed from the repository (staged${where}), but these could not be deleted; close programs using them and delete them by hand: ${left.join("; ")}`);
  const nested = check.nested.length ? ` with ${check.nested.length} nested submodule(s)` : "";
  return `Removed submodule ${target}${nested}. The removal is staged${where}; commit it to finish.`;
}

// ---------------------------------------------------------------------------
// Bulk management for large multi-repo trees (Renode-style superprojects):
// one action over a chosen set of submodules, a command run in each of them,
// and a manifest of every pinned commit.
// ---------------------------------------------------------------------------

export type SubmoduleBulkAction = "fetch" | "update" | "update_remote" | "pull" | "push" | "attach" | "record";
export const SUBMODULE_BULK_ACTIONS: SubmoduleBulkAction[] = ["fetch", "update", "update_remote", "pull", "push", "attach", "record"];

export interface SubmoduleBulkResult {
  path: string;
  status: "ok" | "skipped" | "failed";
  message: string;
}

/** Validates targets against the live gitlink list and returns them in
 *  depth order, so parents are updated before their nested submodules. */
export async function resolveTargets(root: string, targets: string[]) {
  const links = await walkGitlinks(root);
  const byPath = new Map(links.map((link) => [link.path, link]));
  const picked = [...new Set(targets)].map((target) => {
    if (!target || path.isAbsolute(target) || target.split(/[\\/]/).includes("..")) throw new AppError("invalid", `invalid submodule path: ${target}`);
    const link = byPath.get(target);
    if (!link) throw new AppError("invalid", `${target} is not a submodule of this repository`);
    return link;
  });
  return picked.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
}

const firstLine = (text: string) => text.trim().split("\n").filter(Boolean).pop() ?? "";

/** Why a push was refused, in words that point at the way out. Matches git's
 *  own messages only: an echoed command line (which names
 *  --recurse-submodules) must never trigger a hint. */
export function pushFailureHint(message: string): string | null {
  if (/\[rejected\][^\n]*\((non-fast-forward|fetch first)\)|tip of your current branch is behind|remote contains work that you do not/i.test(message)) {
    return "the remote branch has commits this branch does not have: Pull first, then Push (or Force push if you mean to replace them)";
  }
  if (/\[rejected\][^\n]*\(stale info\)/i.test(message)) {
    return "the remote branch moved since your last fetch, so the safe force push stopped: Fetch, check what changed, then push again";
  }
  if (/\b403\b|permission to .* denied|write access .* not granted/i.test(message)) {
    return "you cannot push to this remote; push to a fork of your own (Forks & upstreams) or leave this submodule's commits unpushed";
  }
  if (/submodule paths contain changes that can\s*not be found on any remote|can\s*not be found on any remote/i.test(message)) {
    return "push those submodules' commits to a branch first (put a detached submodule on a branch: Submodules → Attach to branch)";
  }
  return null;
}

/** git's own reason for a failed push (not the trailing "hint:" lines), with
 *  the way out when there is one. */
function pushError(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  const reason = lines.find((line) => /\[rejected\]|\[remote rejected\]/.test(line))
    ?? lines.find((line) => /^(fatal|error):/.test(line))
    ?? lines.filter((line) => !/^hint:/.test(line)).pop()
    ?? lines.pop() ?? "push failed";
  const hint = pushFailureHint(stderr);
  return hint ? `${reason} — ${hint}` : reason;
}

/** `.gitmodules` of one repository, keyed by submodule path. */
type ModulesFile = Map<string, { name: string; branch: string | null; url: string | null }>;

export async function readModulesFile(repoAbsolute: string): Promise<ModulesFile> {
  const output = await runGit(repoAbsolute, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\."]);
  const byName = new Map<string, { path?: string; branch?: string; url?: string }>();
  for (const line of output.stdout.split("\n")) {
    const match = /^submodule\.(.+)\.(path|branch|url) (.*)$/.exec(line.trim());
    if (!match) continue;
    const entry = byName.get(match[1]) ?? {};
    entry[match[2] as "path" | "branch" | "url"] = match[3];
    byName.set(match[1], entry);
  }
  const result: ModulesFile = new Map();
  for (const [name, entry] of byName) if (entry.path) result.set(entry.path, { name, branch: entry.branch ?? null, url: entry.url ?? null });
  return result;
}

/** Branch a submodule is meant to follow, and on which remote: the
 *  `.gitmodules` branch, else the remote's default branch. The remote is
 *  `origin` when there is one, else the first remote (a submodule cloned from
 *  a local mirror may have no `origin` at all). */
async function trackingBranch(modules: ModulesFile, relative: string, absolute: string): Promise<{ branch: string; remote: string } | null> {
  const configured = modules.get(relative)?.branch ?? "";
  const viaOrigin = await runGit(absolute, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (viaOrigin.code === 0) return { branch: configured && configured !== "." ? configured : viaOrigin.stdout.trim().replace(/^origin\//, ""), remote: "origin" };
  const remotes = (await runGit(absolute, ["remote"])).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) return null;
  if (configured && configured !== ".") return { branch: configured, remote };
  const head = await runGit(absolute, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  return head.code === 0 ? { branch: head.stdout.trim().slice(remote.length + 1), remote } : null;
}

/** Puts a detached submodule on a branch without moving it: only switches
 *  when a local or remote branch points exactly at the checked-out commit. */
async function attachToBranch(parentAbsolute: string, relative: string, absolute: string): Promise<SubmoduleBulkResult["status"] | string> {
  const current = await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (current.code === 0) return `already on ${current.stdout.trim()}`;
  const head = (await runGit(absolute, ["rev-parse", "HEAD"])).stdout.trim();
  const tracked = await trackingBranch(await readModulesFile(parentAbsolute), relative, absolute);
  const wanted = tracked?.branch ?? null;
  if (tracked && wanted) {
    const upstream = `${tracked.remote}/${wanted}`;
    const local = await runGit(absolute, ["rev-parse", "-q", "--verify", `refs/heads/${wanted}`]);
    if (local.code === 0 && local.stdout.trim() === head) { await checkedStdout(absolute, ["switch", wanted]); return `ok:switched to ${wanted}`; }
    const remote = await runGit(absolute, ["rev-parse", "-q", "--verify", `refs/remotes/${upstream}`]);
    // A local branch that is only behind can be fast-forwarded, but only when
    // HEAD is that branch's tip on the remote: never onto other work.
    if (local.code === 0 && remote.code === 0 && remote.stdout.trim() === head && (await runGit(absolute, ["merge-base", "--is-ancestor", local.stdout.trim(), head])).code === 0) {
      await checkedStdout(absolute, ["branch", "-f", wanted, head]);
      await checkedStdout(absolute, ["switch", wanted]);
      return `ok:fast-forwarded ${wanted} to ${upstream} and switched to it`;
    }
    if (local.code !== 0 && remote.code === 0 && remote.stdout.trim() === head) {
      await checkedStdout(absolute, ["switch", "-c", wanted, "--track", upstream]);
      return `ok:created ${wanted} tracking ${upstream}`;
    }
  }
  const pointing = await runGit(absolute, ["for-each-ref", "--points-at", "HEAD", "--format=%(refname:short)", "refs/heads"]);
  const candidate = pointing.stdout.split("\n").map((line) => line.trim()).filter(Boolean)[0];
  if (candidate) { await checkedStdout(absolute, ["switch", candidate]); return `ok:switched to ${candidate}`; }
  // A remote branch whose tip is HEAD: put a local branch of the same name
  // on it (creating it, or fast-forwarding one that is only behind).
  const remoteTips = (await runGit(absolute, ["for-each-ref", "--points-at", "HEAD", "--format=%(refname)", "refs/remotes"])).stdout
    .split("\n").map((line) => line.trim()).filter((ref) => ref && !ref.endsWith("/HEAD"));
  const preferred = remoteTips.find((ref) => ref.startsWith("refs/remotes/origin/")) ?? remoteTips[0];
  if (preferred) {
    const short = preferred.slice("refs/remotes/".length);
    const name = short.slice(short.indexOf("/") + 1);
    const local = await runGit(absolute, ["rev-parse", "-q", "--verify", `refs/heads/${name}`]);
    if (local.code !== 0) {
      await checkedStdout(absolute, ["switch", "-c", name, "--track", short]);
      return `ok:created ${name} tracking ${short}`;
    }
    if ((await runGit(absolute, ["merge-base", "--is-ancestor", local.stdout.trim(), head])).code === 0) {
      await checkedStdout(absolute, ["branch", "-f", name, head]);
      await checkedStdout(absolute, ["switch", name]);
      return `ok:fast-forwarded ${name} to ${short} and switched to it`;
    }
  }
  return wanted ? `HEAD ${head.slice(0, 8)} is not the tip of ${wanted}; left detached` : "no branch points at HEAD; left detached";
}

/** A submodule is on a branch, or is put on the one whose tip it sits on.
 *  Returns "" when it already was, a note ("switched to main · ") when it was
 *  put on one, or null when it stays detached. */
async function onBranch(parentAbsolute: string, relative: string, absolute: string): Promise<string | null> {
  if ((await runGit(absolute, ["symbolic-ref", "-q", "HEAD"])).code === 0) return "";
  const outcome = await attachToBranch(parentAbsolute, relative, absolute).catch(() => "");
  return outcome.startsWith("ok:") ? `${outcome.slice(3)} · ` : null;
}

/** For a commit about to be made inside a submodule: put a detached checkout
 *  on the branch whose tip it sits on, so the commit lands on a branch.
 *  Returns the branch it is on afterwards, or null when it stays detached. */
export async function branchForCommit(parentAbsolute: string, relative: string, absolute: string): Promise<{ branch: string | null; attached: boolean }> {
  const current = await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (current.code === 0) return { branch: current.stdout.trim(), attached: false };
  const outcome = await attachToBranch(parentAbsolute, relative, absolute).catch(() => "");
  if (!outcome.startsWith("ok:")) return { branch: null, attached: false };
  const now = await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"]);
  return { branch: now.code === 0 ? now.stdout.trim() : null, attached: now.code === 0 };
}

/** `git submodule update` checks out another commit. A submodule on a
 *  detached HEAD whose commits no branch, tag or remote holds would lose
 *  them (they would survive only in the reflog), so those get a branch
 *  first. `always`: also when the checkout is where its parent records it
 *  (a pull or `--remote` can still move it). Returns what was kept. */
export async function keepDetachedWork(inputPath: string, scope: string[] = [], always = false): Promise<string[]> {
  const root = await repositoryRoot(inputPath);
  const inScope = (file: string) => !scope.length || scope.some((target) => !target || target === "." || file === target || file.startsWith(`${target}/`));
  const links = (await walkGitlinks(root)).filter((link) => link.head && (always || link.head !== link.recorded) && inScope(link.path));
  const kept: string[] = [];
  await pool(links, 6, async (link) => {
    const absolute = path.join(root, link.path);
    if ((await runGit(absolute, ["symbolic-ref", "-q", "HEAD"])).code === 0) return; // its branch keeps the commits
    const held = await runGit(absolute, ["for-each-ref", "--count=1", "--contains", "HEAD", "--format=%(refname)"]);
    if (held.code !== 0 || held.stdout.trim()) return;
    const name = `chrono/kept-${link.head!.slice(0, 8)}`;
    if ((await runGit(absolute, ["branch", name, "HEAD"])).code === 0) kept.push(`${link.path}: commits that were on no branch are kept on ${name}`);
  });
  return kept.sort();
}

/** Runs something that updates submodule checkouts: detached work is kept on
 *  a branch first, and afterwards checkouts sitting on a branch tip go back
 *  on that branch. Both are reported in the output. */
export async function aroundSubmoduleUpdate<T extends { stdout: string }>(inputPath: string, scope: string[], always: boolean, run: () => Promise<T>, log?: (text: string) => void): Promise<T> {
  log?.("Checking submodules for work on detached HEADs…");
  const kept = await keepDetachedWork(inputPath, scope, always).catch(() => [] as string[]);
  for (const line of kept) log?.(`  kept: ${line}`);
  // A pull (or update --remote) moves checkouts the user was working in: the
  // branch each was on is put back afterwards where nothing is lost.
  const before = always ? await branchesOfSubmodules(inputPath, scope).catch(() => new Map<string, { branch: string; sha: string }>()) : null;
  const ran = await run();
  if (before?.size) log?.(`Putting ${before.size} submodule(s) back on the branches they were on…`);
  const restored = before?.size ? await restoreSubmoduleBranches(inputPath, before, log).catch(() => [] as string[]) : [];
  log?.("Re-attaching the other detached submodules…");
  const result = await withAttachedSubmodules(inputPath, ran, scope);
  const notes = [...kept, ...restored];
  return notes.length ? { ...result, stdout: `${notes.join("\n")}\n${result.stdout}` } : result;
}

/** The branch every checked-out submodule (within `scope`) is on, and its tip. */
export async function branchesOfSubmodules(inputPath: string, scope: string[] = []): Promise<Map<string, { branch: string; sha: string }>> {
  const root = await repositoryRoot(inputPath);
  const inScope = inScopeOf(scope);
  const found = new Map<string, { branch: string; sha: string }>();
  await pool((await walkGitlinks(root)).filter((link) => link.head && inScope(link.path)), 6, async (link) => {
    const branch = await runGit(path.join(root, link.path), ["symbolic-ref", "-q", "--short", "HEAD"]);
    if (branch.code === 0 && branch.stdout.trim()) found.set(link.path, { branch: branch.stdout.trim(), sha: link.head! });
  });
  return found;
}

/** After `submodule update`: a submodule left detached that was on branch B
 *  before goes back on B when nothing is lost — B at the new commit (switch),
 *  B behind it (fast-forward B), or B ahead of it (B has commits the parent
 *  does not record yet: back to B, the parent shows the submodule as moved).
 *  Diverged ones stay detached and are reported. Shallow ones first. */
export async function restoreSubmoduleBranches(inputPath: string, before: Map<string, { branch: string; sha: string }>, log?: (text: string) => void): Promise<string[]> {
  const root = await repositoryRoot(inputPath);
  const notes: string[] = [];
  const paths = [...before.keys()].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  for (const relative of paths) {
    const { branch } = before.get(relative)!;
    const absolute = path.join(root, relative);
    const note = (text: string) => { notes.push(`${relative}: ${text}`); log?.(`  ${relative}: ${text}`); };
    try {
      if ((await runGit(absolute, ["symbolic-ref", "-q", "HEAD"])).code === 0) continue;
      const head = (await runGit(absolute, ["rev-parse", "HEAD"])).stdout.trim();
      const tip = (await runGit(absolute, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`])).stdout.trim();
      if (!head || !tip) continue;
      const ancestor = async (older: string, newer: string) => (await runGit(absolute, ["merge-base", "--is-ancestor", older, newer])).code === 0;
      if (tip === head) { await checkedStdout(absolute, ["switch", "--quiet", branch]); note(`back on ${branch}`); }
      else if (await ancestor(tip, head)) {
        await checkedStdout(absolute, ["branch", "-f", branch, head]);
        await checkedStdout(absolute, ["switch", "--quiet", branch]);
        note(`fast-forwarded ${branch} to ${head.slice(0, 8)} and back on it`);
      } else if (await ancestor(head, tip)) {
        const ahead = Number((await runGit(absolute, ["rev-list", "--count", `${head}..${tip}`])).stdout.trim()) || 0;
        const switched = await runGit(absolute, ["switch", "--quiet", branch]);
        if (switched.code === 0) note(`back on ${branch}, which is ${plural(ahead, "commit")} ahead of what the parent records (commit the parent to record it)`);
        else note(`left detached at ${head.slice(0, 8)}: switching back to ${branch} failed (${gitErrorText(switched.stderr) || "local changes?"})`);
      } else {
        note(`left detached at ${head.slice(0, 8)}: ${branch} and the recorded commit have diverged (use Fix detached HEADs)`);
      }
    } catch (error) {
      note(`left detached: ${String((error as Error)?.message ?? error).split("\n")[0]}`);
    }
  }
  return notes;
}

/** After `git submodule update` (which always detaches): every checked-out
 *  submodule, within `scope` (paths, nested ones included; all when empty),
 *  whose commit is a branch tip goes back on that branch. Nothing is checked
 *  out or lost: only a branch that already points at the commit, or is
 *  merely behind it, is used. Returns what was attached. */
export async function attachDetachedSubmodules(inputPath: string, scope: string[] = []): Promise<string[]> {
  const root = await repositoryRoot(inputPath);
  const inScope = (file: string) => !scope.length || scope.some((target) => !target || target === "." || file === target || file.startsWith(`${target}/`));
  const links = (await walkGitlinks(root)).filter((link) => link.head && inScope(link.path));
  const attached: string[] = [];
  await pool(links, 6, async (link) => {
    const absolute = path.join(root, link.path);
    if ((await runGit(absolute, ["symbolic-ref", "-q", "HEAD"])).code === 0) return;
    const parentAbsolute = link.parent ? path.join(root, link.parent) : root;
    const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
    try {
      const outcome = await attachToBranch(parentAbsolute, relative, absolute);
      if (outcome.startsWith("ok:")) attached.push(`${link.path}: ${outcome.slice(3)}`);
    } catch { /* leave it detached */ }
  });
  return attached.sort();
}

/** How one detached submodule can be put back on a branch (see detachedPlan). */
export interface DetachedFix {
  path: string;
  /** The detached commit; applying checks it is still checked out. */
  head: string;
  /** switch: a local branch points at HEAD · create: a remote branch does,
   *  make the local one · fast_forward: a local branch is behind HEAD (commits
   *  were made on the detached HEAD), move it up · checkout_tip: HEAD is
   *  behind its branch, check out the branch tip (moves the checkout) ·
   *  keep_branch: commits on no branch, give them a new one · none. */
  action: "switch" | "create" | "fast_forward" | "checkout_tip" | "keep_branch" | "none";
  branch: string | null;
  /** The ref the branch is created from or moved to (create, fast_forward, checkout_tip). */
  from: string | null;
  detail: string;
  /** Safe to do without asking: nothing is checked out differently. */
  recommended: boolean;
  /** Every fix that fits, this one first: one per branch (local or remote)
   *  pointing at HEAD, a new branch per tag on it, and a new branch here. */
  choices?: DetachedFix[];
  /** Tags on the detached commit. */
  tags?: string[];
}

const inScopeOf = (scope: string[]) => (file: string) => !scope.length || scope.some((target) => !target || target === "." || file === target || file.startsWith(`${target}/`));
const isKeptBranch = (name: string) => name.startsWith("chrono/kept-");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The recommended fix (primaryFix) plus every other branch the user may pick. */
async function planOne(parentAbsolute: string, relative: string, absolute: string, display: string, head: string): Promise<DetachedFix> {
  const primary = await primaryFix(parentAbsolute, relative, absolute, display, head);
  const fix = (action: DetachedFix["action"], branch: string, from: string | null, detail: string, recommended: boolean): DetachedFix => ({ path: display, head, action, branch, from, detail, recommended });
  const lines = (out: string) => out.split("\n").filter(Boolean).map((line) => line.split("\0"));
  const locals = new Map(lines((await runGit(absolute, ["for-each-ref", "--format=%(refname:short)%00%(objectname)", "refs/heads"])).stdout) as Array<[string, string]>);
  const pointing = lines((await runGit(absolute, ["for-each-ref", `--points-at=${head}`, "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"])).stdout).map(([ref]) => ref);
  const tags = pointing.filter((ref) => ref.startsWith("refs/tags/")).map((ref) => ref.slice(10));
  const choices: DetachedFix[] = primary.action === "none" ? [] : [primary];
  const add = (choice: DetachedFix) => { if (!choices.some((item) => item.action === choice.action && item.branch === choice.branch)) choices.push(choice); };
  for (const ref of pointing.filter((item) => item.startsWith("refs/heads/"))) {
    const name = ref.slice(11);
    add(fix("switch", name, null, `${name} points at this commit: switch to it`, true));
  }
  for (const ref of pointing.filter((item) => item.startsWith("refs/remotes/") && !item.endsWith("/HEAD"))) {
    const short = ref.slice(13);
    const name = short.slice(short.indexOf("/") + 1);
    const local = locals.get(name);
    if (!local) add(fix("create", name, short, `${short} points at this commit: create ${name} tracking it`, true));
    else if (local !== head && (await runGit(absolute, ["merge-base", "--is-ancestor", local, head])).code === 0) {
      add(fix("fast_forward", name, head, `${short} points at this commit and ${name} is behind it: fast-forward ${name} and switch to it`, true));
    }
  }
  for (const tag of tags) {
    let name = `${tag}-branch`;
    for (let n = 2; locals.has(name); n += 1) name = `${tag}-branch-${n}`;
    if ((await runGit(absolute, ["check-ref-format", "--branch", name])).code === 0) add(fix("keep_branch", name, null, `Tag ${tag} is on this commit: create ${name} here and switch to it (the name can be changed)`, false));
  }
  let fresh = `detached-${head.slice(0, 8)}`;
  for (let n = 2; locals.has(fresh); n += 1) fresh = `detached-${head.slice(0, 8)}-${n}`;
  if (!choices.some((item) => item.action === "keep_branch")) add(fix("keep_branch", fresh, null, `Create a new branch ${fresh} here and switch to it (the name can be changed)`, false));
  // Nothing recommended: the first choice is offered, unticked.
  return { ...(choices[0] ?? primary), choices, tags };
}

async function primaryFix(parentAbsolute: string, relative: string, absolute: string, display: string, head: string): Promise<DetachedFix> {
  const fix = (action: DetachedFix["action"], branch: string | null, from: string | null, detail: string, recommended: boolean): DetachedFix => ({ path: display, head, action, branch, from, detail, recommended });
  const count = async (range: string) => Number((await runGit(absolute, ["rev-list", "--count", range])).stdout.trim()) || 0;
  const isAncestor = async (older: string, newer: string) => (await runGit(absolute, ["merge-base", "--is-ancestor", older, newer])).code === 0;
  const tracked = await trackingBranch(await readModulesFile(parentAbsolute), relative, absolute).catch(() => null);
  const wanted = tracked?.branch ?? null;
  const refs = (await runGit(absolute, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads", "refs/remotes"])).stdout
    .split("\n").filter(Boolean).map((line) => { const [ref, sha] = line.split("\0"); return { ref, sha }; })
    .filter((entry) => !entry.ref.endsWith("/HEAD"));
  const locals = new Map(refs.filter((entry) => entry.ref.startsWith("refs/heads/")).map((entry) => [entry.ref.slice(11), entry.sha]));
  const remotes = refs.filter((entry) => entry.ref.startsWith("refs/remotes/")).map((entry) => ({ short: entry.ref.slice(13), sha: entry.sha }));
  const order = (names: string[]) => [...names].sort((a, b) => Number(b === wanted) - Number(a === wanted) || Number(isKeptBranch(a)) - Number(isKeptBranch(b)) || a.localeCompare(b));

  // 1. A local branch already points at HEAD.
  const pointing = order([...locals].filter(([, sha]) => sha === head).map(([name]) => name));
  if (pointing.length) return fix("switch", pointing[0], null, `${pointing[0]} points at this commit: switch to it`, true);

  // 2. A remote branch points at HEAD: create its local branch, or move a
  //    local one that is only behind.
  const remoteTips = remotes.filter((entry) => entry.sha === head).map((entry) => entry.short);
  const preferredRemote = [...remoteTips].sort((a, b) => Number(b === `${tracked?.remote}/${wanted}`) - Number(a === `${tracked?.remote}/${wanted}`) || Number(b.startsWith("origin/")) - Number(a.startsWith("origin/")) || a.localeCompare(b))[0];
  if (preferredRemote) {
    const name = preferredRemote.slice(preferredRemote.indexOf("/") + 1);
    const local = locals.get(name);
    if (!local) return fix("create", name, preferredRemote, `${preferredRemote} points at this commit: create ${name} tracking it`, true);
    if (await isAncestor(local, head)) return fix("fast_forward", name, head, `${preferredRemote} points at this commit and ${name} is ${await count(`${local}..${head}`)} behind: fast-forward ${name} and switch to it`, true);
  }

  // 3. A branch is behind HEAD: move it up. When HEAD is on a remote, the
  //    commits in between came from there, so only the tracked branch is
  //    moved (never some feature branch that happens to be an ancestor);
  //    otherwise they were made on the detached HEAD and any branch they
  //    were made on top of takes them.
  const onRemote = (await runGit(absolute, ["for-each-ref", "--count=1", "--contains", head, "--format=%(refname)", "refs/remotes"])).stdout.trim() !== "";
  const behindHead: Array<{ name: string; ahead: number }> = [];
  for (const [name, sha] of locals) {
    if (isKeptBranch(name) || (onRemote && name !== wanted)) continue;
    if (await isAncestor(sha, head)) behindHead.push({ name, ahead: await count(`${sha}..${head}`) });
  }
  behindHead.sort((a, b) => Number(b.name === wanted) - Number(a.name === wanted) || a.ahead - b.ahead);
  if (behindHead.length) {
    const best = behindHead[0];
    return fix("fast_forward", best.name, head, onRemote
      ? `${best.name} is ${plural(best.ahead, "commit")} behind this commit: fast-forward ${best.name} and switch to it (nothing is checked out differently)`
      : `${plural(best.ahead, "commit")} made on the detached HEAD ${best.ahead === 1 ? "goes" : "go"} onto ${best.name} (fast-forward, nothing is checked out differently)`, true);
  }

  // 4. The checkout is behind its branch (the parent records an older commit):
  //    checking out the tip moves it, so this is offered, not done by default.
  if (wanted) {
    const localSha = locals.get(wanted);
    const remoteRef = tracked ? `${tracked.remote}/${wanted}` : null;
    const remoteSha = remoteRef ? remotes.find((entry) => entry.short === remoteRef)?.sha : undefined;
    const target = localSha && await isAncestor(head, localSha) && (!remoteSha || await isAncestor(remoteSha, localSha)) ? { ref: wanted, sha: localSha }
      : remoteSha && await isAncestor(head, remoteSha) && (!localSha || await isAncestor(localSha, remoteSha)) ? { ref: remoteRef!, sha: remoteSha }
      : null;
    if (target) {
      const dirty = (await runGit(absolute, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"])).stdout.trim() !== "";
      const behind = await count(`${head}..${target.sha}`);
      return fix("checkout_tip", wanted, target.ref, dirty
        ? `${plural(behind, "commit")} behind ${target.ref}, but it has local changes: commit or stash them first`
        : `${plural(behind, "commit")} behind ${target.ref}: check out ${wanted} at its tip (the parent will show the submodule as moved)`, false);
    }
  }

  // 5. Commits that nothing else holds: a new branch keeps them.
  const held = (await runGit(absolute, ["for-each-ref", "--count=1", "--contains", head, "--format=%(refname)"])).stdout.trim();
  if (!held) {
    const name = `${wanted ?? "detached"}-${head.slice(0, 8)}`;
    return fix("keep_branch", name, null, `Commits on no branch: create ${name} here and switch to it`, true);
  }
  return fix("none", null, null, wanted ? `This commit is not on ${wanted}'s line and no branch can take it without moving code: left as it is` : "No branch fits this commit: left as it is", false);
}

/** Every detached submodule (nested ones included, within `scope`) and how it
 *  can be put back on a branch. Nothing is changed. */
export async function detachedPlan(inputPath: string, scope: string[] = []): Promise<DetachedFix[]> {
  const root = await repositoryRoot(inputPath);
  const inScope = inScopeOf(scope);
  const links = (await walkGitlinks(root)).filter((link) => link.head && inScope(link.path));
  const plans: DetachedFix[] = [];
  await pool(links, 6, async (link) => {
    const absolute = path.join(root, link.path);
    if ((await runGit(absolute, ["symbolic-ref", "-q", "HEAD"])).code === 0) return;
    const parentAbsolute = link.parent ? path.join(root, link.parent) : root;
    const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
    plans.push(await planOne(parentAbsolute, relative, absolute, link.path, link.head!));
  });
  return plans.sort((a, b) => a.path.localeCompare(b.path));
}

/** Applies chosen fixes from detachedPlan. Each one is checked again first: a
 *  submodule that is no longer at the planned commit is skipped. */
export async function fixDetached(inputPath: string, fixes: Array<Pick<DetachedFix, "path" | "head" | "action" | "branch" | "from">>): Promise<SubmoduleBulkResult[]> {
  const root = await repositoryRoot(inputPath);
  const known = new Set((await walkGitlinks(root)).map((link) => link.path));
  const results: SubmoduleBulkResult[] = [];
  // Parents first: their switches never touch nested checkouts, but the order keeps the report readable.
  for (const item of [...fixes].sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path))) {
    const done = (status: SubmoduleBulkResult["status"], message: string) => { results.push({ path: item.path, status, message }); };
    if (!known.has(item.path) || item.action === "none") { done("skipped", "nothing to do"); continue; }
    const absolute = path.join(root, item.path);
    try {
      if ((await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"])).code === 0) { done("skipped", "already on a branch"); continue; }
      const head = (await runGit(absolute, ["rev-parse", "HEAD"])).stdout.trim();
      if (head !== item.head) { done("skipped", "the checkout changed since the plan was made; look again"); continue; }
      const branch = item.branch ?? "";
      if (!branch || (await runGit(absolute, ["check-ref-format", "--branch", branch])).code !== 0) { done("failed", `invalid branch name ${branch}`); continue; }
      const localSha = (await runGit(absolute, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`])).stdout.trim();
      switch (item.action) {
        case "switch":
          if (localSha !== head) { done("skipped", `${branch} moved since the plan was made`); continue; }
          await checkedStdout(absolute, ["switch", "--quiet", branch]);
          done("ok", `switched to ${branch}`);
          break;
        case "create":
          if (localSha) { done("skipped", `${branch} exists by now`); continue; }
          await checkedStdout(absolute, ["switch", "--quiet", "-c", branch, "--track", item.from ?? ""]);
          done("ok", `created ${branch} tracking ${item.from}`);
          break;
        case "fast_forward":
          if (!localSha || (await runGit(absolute, ["merge-base", "--is-ancestor", localSha, head])).code !== 0) { done("skipped", `${branch} is no longer behind this commit`); continue; }
          await checkedStdout(absolute, ["branch", "-f", branch, head]);
          await checkedStdout(absolute, ["switch", "--quiet", branch]);
          done("ok", `moved ${branch} up to ${head.slice(0, 8)} and switched to it`);
          break;
        case "checkout_tip": {
          if ((await runGit(absolute, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"])).stdout.trim()) { done("skipped", "has local changes: commit or stash them first"); continue; }
          const target = (await runGit(absolute, ["rev-parse", "-q", "--verify", `${item.from ?? branch}^{commit}`])).stdout.trim();
          if (!target || (await runGit(absolute, ["merge-base", "--is-ancestor", head, target])).code !== 0) { done("skipped", `${item.from} is no longer ahead of this commit`); continue; }
          if (!localSha) await checkedStdout(absolute, ["switch", "--quiet", "-c", branch, "--track", item.from ?? ""]);
          else {
            if (localSha !== target) {
              if ((await runGit(absolute, ["merge-base", "--is-ancestor", localSha, target])).code !== 0) { done("skipped", `${branch} has commits ${item.from} lacks`); continue; }
              await checkedStdout(absolute, ["branch", "-f", branch, target]);
            }
            await checkedStdout(absolute, ["switch", "--quiet", branch]);
          }
          done("ok", `checked out ${branch} at ${target.slice(0, 8)} (the parent records another commit: record or update it)`);
          break;
        }
        case "keep_branch":
          if (localSha) { done("skipped", `${branch} exists by now`); continue; }
          await checkedStdout(absolute, ["switch", "--quiet", "-c", branch]);
          done("ok", `created ${branch} at ${head.slice(0, 8)} and switched to it`);
          break;
      }
    } catch (error) {
      const text = String((error as Error)?.message ?? error);
      done("failed", gitErrorText(text) || text);
    }
  }
  return results;
}

/** Adds what attachDetachedSubmodules did to a command's output. */
export async function withAttachedSubmodules<T extends { stdout: string }>(inputPath: string, result: T, scope: string[] = []): Promise<T> {
  const attached = await attachDetachedSubmodules(inputPath, scope).catch(() => []);
  if (!attached.length) return result;
  const note = `Back on their branches: ${attached.join("; ")}`;
  return { ...result, stdout: result.stdout ? `${result.stdout.replace(/\s+$/, "")}\n${note}\n` : `${note}\n` };
}

export async function submoduleBulk(inputPath: string, action: SubmoduleBulkAction, targets: string[], onProgress?: (result: SubmoduleBulkResult, done: number, total: number) => void): Promise<SubmoduleBulkResult[]> {
  if (!SUBMODULE_BULK_ACTIONS.includes(action)) throw new AppError("invalid", `unknown bulk action ${action}`);
  if (!targets.length) throw new AppError("invalid", "select at least one submodule");
  const root = await repositoryRoot(inputPath);
  const picked = await resolveTargets(root, targets);
  const results = new Map<string, SubmoduleBulkResult>();
  // One depth level at a time: initializing a parent makes its children exist.
  // Pushing goes the other way, nested ones first, so a parent never
  // publishes a pointer to a commit its submodule's remote does not have yet.
  const depths = [...new Set(picked.map((link) => link.depth))].sort((a, b) => (action === "push" ? b - a : a - b));
  const kept = action === "update" || action === "update_remote"
    ? await keepDetachedWork(root, picked.map((link) => link.path), action === "update_remote").catch(() => [] as string[])
    : [];
  for (const depth of depths) {
    await pool(picked.filter((link) => link.depth === depth), 6, async (link) => {
      const absolute = path.join(root, link.path);
      const parentAbsolute = link.parent ? path.join(root, link.parent) : root;
      const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
      const head = await checkedOutHead(absolute);
      const done = (status: SubmoduleBulkResult["status"], message: string) => {
        const result = { path: link.path, status, message };
        results.set(link.path, result);
        onProgress?.(result, results.size, picked.length);
      };
      try {
        if (!head && action !== "update" && action !== "update_remote") return done("skipped", "not initialized");
        switch (action) {
          case "fetch": {
            const output = await runGit(absolute, ["fetch", "--all", "--prune"]);
            return output.code === 0 ? done("ok", firstLine(output.stderr) || "up to date") : done("failed", firstLine(output.stderr));
          }
          case "update":
          case "update_remote": {
            // Nested submodules of this one are initialized and updated too.
            const args = ["submodule", "update", "--init", "--recursive", ...(action === "update_remote" ? ["--remote"] : []), "--", relative];
            await checkedStdout(parentAbsolute, args);
            const now = await checkedOutHead(absolute);
            return done("ok", now ? `at ${now.slice(0, 8)}` : "updated");
          }
          case "pull": {
            const attachNote = await onBranch(parentAbsolute, relative, absolute);
            if (attachNote === null) return done("skipped", "detached HEAD on a commit that is no branch's tip — attach to a branch first");
            const output = await runGit(absolute, ["pull", "--ff-only"]);
            return output.code === 0 ? done("ok", `${attachNote}${firstLine(output.stdout) || "pulled"}`) : done("failed", firstLine(output.stderr));
          }
          case "push": {
            const attachNote = await onBranch(parentAbsolute, relative, absolute);
            // Only commits that are on no remote need pushing; a submodule
            // whose commit is already on one is left alone (no push, so no
            // 403 from upstream repositories you cannot write to).
            const unpushed = Number((await runGit(absolute, ["rev-list", "--count", "HEAD", "--not", "--remotes"])).stdout.trim()) || 0;
            if (!unpushed) return done("skipped", `${attachNote ?? ""}nothing to push${attachNote === null ? " (detached at a commit already on the remote)" : ""}`);
            if (attachNote === null) return done("skipped", `detached HEAD with ${unpushed} commit${unpushed === 1 ? "" : "s"} on no remote, on no branch's tip — put it on a branch (Attach to branch, or create one there)`);
            const branch = await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"]);
            const name = branch.stdout.trim();
            // Refused for lack of access: push to your fork instead (forkPush.ts).
            const failedPush = async (stderr: string, remote: string) => {
              if (!isPermissionDenied(stderr)) return done("failed", pushError(stderr));
              const fork = await pushToFork(absolute, name, remote);
              return done(fork.ok ? "ok" : "failed", `${attachNote}${fork.message}`);
            };
            // A branch that pushes somewhere else than it pulls from (your fork).
            const pushRemote = (await runGit(absolute, ["config", "--get", `branch.${name}.pushRemote`])).stdout.trim() || (await runGit(absolute, ["config", "--get", "remote.pushDefault"])).stdout.trim();
            if (pushRemote) {
              const tracked = `refs/remotes/${pushRemote}/${name}`;
              const known = (await runGit(absolute, ["rev-parse", "-q", "--verify", tracked])).code === 0;
              const ahead = known ? Number((await runGit(absolute, ["rev-list", "--count", `${tracked}..HEAD`])).stdout.trim()) || 0 : unpushed;
              if (!ahead) return done("skipped", `${attachNote}nothing to push on ${name}`);
              const output = await runGit(absolute, ["push", "--recurse-submodules=check", pushRemote, `refs/heads/${name}:refs/heads/${name}`]);
              return output.code === 0 ? done("ok", `${attachNote}pushed ${ahead} commit${ahead === 1 ? "" : "s"} to ${pushRemote}/${name}`) : failedPush(output.stderr, pushRemote);
            }
            const upstream = await runGit(absolute, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
            if (upstream.code === 0) {
              const ahead = Number((await runGit(absolute, ["rev-list", "--count", "@{upstream}..HEAD"])).stdout.trim()) || 0;
              if (!ahead) return done("skipped", `${attachNote}nothing to push on ${name}`);
              // Nested submodules were pushed first (deepest first); only check them.
              // The refspec is explicit: a branch whose upstream has another name
              // (work → origin/main) is refused by git's default push.default=simple.
              const [toRemote, toRef] = await Promise.all([
                runGit(absolute, ["config", "--get", `branch.${name}.remote`]),
                runGit(absolute, ["config", "--get", `branch.${name}.merge`]),
              ]);
              const explicit = toRemote.stdout.trim() && toRemote.stdout.trim() !== "." && toRef.stdout.trim().startsWith("refs/heads/")
                ? [toRemote.stdout.trim(), `refs/heads/${name}:${toRef.stdout.trim()}`]
                : [];
              const output = await runGit(absolute, ["push", "--recurse-submodules=check", ...explicit]);
              return output.code === 0 ? done("ok", `${attachNote}pushed ${ahead} commit${ahead === 1 ? "" : "s"} to ${upstream.stdout.trim()}`) : failedPush(output.stderr, toRemote.stdout.trim() || upstream.stdout.trim().split("/")[0]);
            }
            const remotes = (await runGit(absolute, ["remote"])).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
            const remote = remotes.includes("origin") ? "origin" : remotes[0];
            if (!remote) return done("skipped", "no remote");
            const output = await runGit(absolute, ["push", "--recurse-submodules=check", "--set-upstream", remote, `refs/heads/${name}:refs/heads/${name}`]);
            return output.code === 0 ? done("ok", `${attachNote}pushed ${name} to ${remote} and set upstream`) : failedPush(output.stderr, remote);
          }
          case "attach": {
            const outcome = await attachToBranch(parentAbsolute, relative, absolute);
            if (outcome.startsWith("ok:")) return done("ok", outcome.slice(3));
            return done("skipped", outcome);
          }
          case "record": {
            if (head === link.recorded) return done("skipped", "already recorded");
            await checkedStdout(parentAbsolute, ["add", "--", relative]);
            return done("ok", `staged ${head!.slice(0, 8)} in ${link.parent ?? "the superproject"}`);
          }
        }
      } catch (error) {
        return done("failed", firstLine(String((error as Error).message ?? error)));
      }
    });
  }
  if (action === "update" || action === "update_remote") {
    // `submodule update` leaves checkouts detached: put those sitting on a
    // branch tip back on it. Once for the whole batch (it walks the tree).
    const attached = await attachDetachedSubmodules(root, picked.map((link) => link.path)).catch(() => []);
    for (const link of picked) {
      const result = results.get(link.path);
      if (!result || result.status !== "ok") continue;
      const own = attached.find((line) => line.startsWith(`${link.path}: `));
      const nested = attached.filter((line) => line.startsWith(`${link.path}/`)).length;
      const saved = kept.find((line) => line.startsWith(`${link.path}: `));
      result.message += `${own ? ` · ${own.slice(link.path.length + 2)}` : ""}${nested ? ` · ${nested} nested back on branches` : ""}${saved ? ` · ${saved.slice(link.path.length + 2)}` : ""}`;
    }
  }
  return picked.map((link) => results.get(link.path)!);
}

export interface ForeachResult {
  path: string;
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

const FOREACH_TIMEOUT_MS = 120_000;
const FOREACH_OUTPUT = 200_000;

/** Runs a shell command in each selected (initialized) submodule, like
 *  `git submodule foreach` but in parallel and with per-repo results. */
export async function submoduleForeach(inputPath: string, command: string, targets: string[]): Promise<ForeachResult[]> {
  if (!command.trim()) throw new AppError("invalid", "enter a command");
  const root = await repositoryRoot(inputPath);
  const picked = await resolveTargets(root, targets);
  const { execFile } = await import("node:child_process");
  const shell = process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", command]] as const : ["/bin/sh", ["-c", command]] as const;
  return pool(picked, 4, async (link) => {
    const absolute = path.join(root, link.path);
    const head = await checkedOutHead(absolute);
    if (!head) return { path: link.path, code: null, stdout: "", stderr: "not initialized — skipped", ms: 0 };
    const started = performance.now();
    return new Promise<ForeachResult>((resolve) => {
      execFile(shell[0], [...shell[1]], {
        cwd: absolute,
        timeout: FOREACH_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...gitProcessEnv(root), name: link.path, sm_path: link.path, displaypath: link.path, sha1: head, toplevel: root },
      }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : 1) : 0;
        const killed = error && (error as { killed?: boolean }).killed;
        resolve({
          path: link.path,
          code,
          stdout: String(stdout ?? "").slice(-FOREACH_OUTPUT),
          stderr: (killed ? `timed out after ${FOREACH_TIMEOUT_MS / 1000}s\n` : "") + String(stderr ?? "").slice(-FOREACH_OUTPUT),
          ms: Math.round(performance.now() - started),
        });
      });
    });
  });
}

export interface SubmoduleManifest {
  root: string;
  head: string | null;
  generatedAt: string;
  submodules: Array<{ path: string; url: string | null; recorded: string; checkedOut: string | null; branch: string | null; state: SubmoduleState }>;
}

/** Every submodule's pinned and checked-out commit: a reproducible snapshot
 *  of a multi-repo tree to share, diff or attach to a bug report. */
export async function submoduleManifest(inputPath: string): Promise<SubmoduleManifest> {
  const tree = await submoduleTree(inputPath);
  const head = await runGit(tree.root, ["rev-parse", "HEAD"]);
  return {
    root: tree.root,
    head: head.code === 0 ? head.stdout.trim() : null,
    generatedAt: new Date().toISOString(),
    submodules: tree.nodes.map((node) => ({
      path: node.path,
      url: node.url,
      recorded: node.recorded ?? node.commit,
      checkedOut: node.state === "uninitialized" ? null : node.commit,
      branch: node.branch,
      state: node.state,
    })),
  };
}

// ---------------------------------------------------------------------------
// Push with submodules, guided: before pushing, find the submodules the push
// would fail on and offer fixes, instead of only reporting git's refusal.
// ---------------------------------------------------------------------------

export type SubmodulePushFix = "rebase" | "merge" | "reset" | "force" | "branch" | "stage-pointer" | "commit-pointer";

export interface SubmodulePushIssue {
  path: string;
  /** diverged: the remote branch has commits this one lacks (push would be
   *  rejected); detached: unpushed commits on no branch; pointer: the parent
   *  records a commit of this submodule that is on no remote and no longer on
   *  its branch. */
  kind: "diverged" | "detached" | "pointer";
  branch: string | null;
  upstream: string | null;
  /** Commits only here / only on the remote branch. */
  ahead: number;
  behind: number;
  /** Of `ahead`, commits whose changes the remote branch already has. */
  redundant: number;
  /** The parent points at a commit of this submodule that no remote has. */
  neededByParent: boolean;
  /** Where the parent records it: in a commit (a new parent commit is needed
   *  once fixed) or only staged. */
  parentRecords: "commit" | "index" | null;
  /** The fixes that apply, best first. */
  fixes: SubmodulePushFix[];
  summary: string;
}

const countOf = async (dir: string, args: string[]) => Number((await runGit(dir, ["rev-list", "--count", ...args])).stdout.trim()) || 0;
const onNoRemote = async (dir: string, sha: string | null) => Boolean(sha) && (await runGit(dir, ["cat-file", "-e", `${sha}^{commit}`])).code === 0 && (await countOf(dir, [sha!, "--not", "--remotes"])) > 0;

/** The remote branch a local branch pushes to: its configured upstream, else
 *  the branch of the same name on `origin` (or the first remote). `target`
 *  is the branch's name on the remote, which may differ from the local one. */
async function upstreamOf(dir: string, branch: string): Promise<{ remote: string; ref: string; target: string } | null> {
  const [remoteName, merge, upstream] = await Promise.all([
    runGit(dir, ["config", "--get", `branch.${branch}.remote`]),
    runGit(dir, ["config", "--get", `branch.${branch}.merge`]),
    runGit(dir, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]),
  ]);
  const configured = remoteName.stdout.trim();
  if (configured && configured !== "." && merge.stdout.trim().startsWith("refs/heads/") && upstream.code === 0 && upstream.stdout.trim()) {
    return { remote: configured, ref: upstream.stdout.trim(), target: merge.stdout.trim().slice("refs/heads/".length) };
  }
  const remotes = (await runGit(dir, ["remote"])).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) return null;
  const ref = `${remote}/${branch}`;
  return (await runGit(dir, ["rev-parse", "-q", "--verify", `refs/remotes/${ref}`])).code === 0 ? { remote, ref, target: branch } : null;
}

export async function submodulePushCheck(inputPath: string, options: { fetch?: boolean } = {}): Promise<{ issues: SubmodulePushIssue[] }> {
  const root = await repositoryRoot(inputPath);
  await attachDetachedSubmodules(root).catch(() => []);
  const links = (await walkGitlinks(root)).filter((link) => link.head && link.stage === 0);
  const issues: SubmodulePushIssue[] = [];
  await pool(links, 6, async (link) => {
    const absolute = path.join(root, link.path);
    const parentAbsolute = link.parent ? path.join(root, link.parent) : root;
    const relative = link.parent ? link.path.slice(link.parent.length + 1) : link.path;
    const headPointer = (await runGit(parentAbsolute, ["rev-parse", "-q", "--verify", `HEAD:${relative}`])).stdout.trim() || null;
    const [indexOrphan, headOrphan] = await Promise.all([onNoRemote(absolute, link.recorded), onNoRemote(absolute, headPointer)]);
    const parentRecords = headOrphan ? "commit" : indexOrphan ? "index" : null;
    const neededByParent = Boolean(parentRecords);
    const unpushed = await countOf(absolute, ["HEAD", "--not", "--remotes"]);
    const branchRef = await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"]);
    const branch = branchRef.code === 0 ? branchRef.stdout.trim() : null;
    const base = { path: link.path, branch, upstream: null as string | null, ahead: 0, behind: 0, redundant: 0, neededByParent, parentRecords: parentRecords as SubmodulePushIssue["parentRecords"] };
    if (unpushed && !branch) {
      issues.push({ ...base, kind: "detached", ahead: unpushed, fixes: ["branch"], summary: `${unpushed} commit${unpushed === 1 ? "" : "s"} on no branch and no remote` });
      return;
    }
    if (unpushed && branch) {
      let upstream = await upstreamOf(absolute, branch);
      if (upstream && options.fetch !== false) {
        await runGit(absolute, ["fetch", "--quiet", upstream.remote]);
        upstream = await upstreamOf(absolute, branch);
      }
      if (upstream) {
        const counts = /^(\d+)\s+(\d+)/.exec((await runGit(absolute, ["rev-list", "--left-right", "--count", `${upstream.ref}...HEAD`])).stdout.trim());
        const behind = counts ? Number(counts[1]) : 0;
        const ahead = counts ? Number(counts[2]) : 0;
        if (behind > 0) {
          const cherry = (await runGit(absolute, ["cherry", upstream.ref, "HEAD"])).stdout.split("\n").filter((line) => line.startsWith("-")).length;
          const redundant = Math.min(cherry, ahead);
          const fixes: SubmodulePushFix[] = redundant === ahead ? ["rebase", "reset", "merge", "force"] : ["rebase", "merge", "force", "reset"];
          issues.push({ ...base, kind: "diverged", upstream: upstream.ref, ahead, behind, redundant, fixes,
            summary: `${upstream.ref} has ${behind} commit${behind === 1 ? "" : "s"} this ${branch} lacks; ${redundant === ahead ? `its ${ahead} own commit${ahead === 1 ? " is" : "s are"} already on ${upstream.ref} with the same changes` : `${ahead} commit${ahead === 1 ? " is" : "s are"} only here${redundant ? ` (${redundant} already on ${upstream.ref} with the same changes)` : ""}`}` });
          return;
        }
      }
    }
    // The parent points at a commit that is neither pushed nor where this
    // submodule is now (for example after a rebase): record the current one.
    if (parentRecords) {
      const pointer = parentRecords === "commit" ? headPointer! : link.recorded;
      const head = (await runGit(absolute, ["rev-parse", "HEAD"])).stdout.trim();
      if (pointer !== head) issues.push({ ...base, kind: "pointer", fixes: [parentRecords === "commit" ? "commit-pointer" : "stage-pointer"],
        summary: `the parent ${parentRecords === "commit" ? "commit" : "index"} points at ${pointer.slice(0, 8)}, which is on no remote; this submodule is now at ${head.slice(0, 8)}` });
    }
  });
  return { issues: issues.sort((a, b) => a.path.localeCompare(b.path)) };
}

export async function submodulePushFix(inputPath: string, target: string, fix: SubmodulePushFix, options: { branch?: string } = {}): Promise<string> {
  const root = await repositoryRoot(inputPath);
  const { link, cwd: parentAbsolute, relative } = await locateSubmodule(root, target);
  if (!link.head) throw new AppError("invalid", `${target} is not checked out`);
  const absolute = path.join(root, target);
  const branchRef = await runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = branchRef.code === 0 ? branchRef.stdout.trim() : null;
  // Work against the remote branch as it is now.
  const known = branch ? await upstreamOf(absolute, branch) : null;
  if (known && ["rebase", "merge", "reset", "force"].includes(fix)) await runGit(absolute, ["fetch", "--quiet", known.remote]);
  const upstream = branch ? await upstreamOf(absolute, branch) : null;
  const before = (await runGit(absolute, ["rev-parse", "HEAD"])).stdout.trim();
  const run = async (args: string[], onFail?: () => Promise<unknown>) => {
    const out = await runGit(absolute, args);
    if (out.code !== 0) {
      if (onFail) await onFail().catch(() => undefined);
      throw new AppError("command", `${target}: ${pushErrorLine(`${out.stdout}\n${out.stderr}`)}`);
    }
    return out;
  };
  const needBranch = () => { if (!branch || !upstream) throw new AppError("invalid", `${target} has no branch with a remote branch to work against`); };
  let done = "";
  switch (fix) {
    case "rebase":
      needBranch();
      await run(["rebase", "--autostash", upstream!.ref], () => runGit(absolute, ["rebase", "--abort"]));
      done = `rebased ${branch} onto ${upstream!.ref}`;
      break;
    case "merge":
      needBranch();
      await run(["merge", "--no-edit", upstream!.ref], () => runGit(absolute, ["merge", "--abort"]));
      done = `merged ${upstream!.ref} into ${branch}`;
      break;
    case "reset":
      needBranch();
      await run(["reset", "--keep", upstream!.ref]);
      done = `${branch} now matches ${upstream!.ref} (your ${branch}-only commits were dropped; they stay in the reflog)`;
      break;
    case "force":
      needBranch();
      await run(["push", "--recurse-submodules=check", `--force-with-lease=refs/heads/${upstream!.target}:${(await runGit(absolute, ["rev-parse", upstream!.ref])).stdout.trim()}`, upstream!.remote, `refs/heads/${branch}:refs/heads/${upstream!.target}`]);
      return `${target}: force-pushed ${branch} to ${upstream!.ref}`;
    case "branch": {
      const name = (options.branch ?? "").trim();
      if (!name || (await runGit(absolute, ["check-ref-format", "--branch", name])).code !== 0) throw new AppError("invalid", "enter a valid branch name");
      await run(["switch", "-c", name]);
      return `${target}: created ${name} here; it is pushed with the rest`;
    }
    case "stage-pointer":
    case "commit-pointer":
      break;
    default:
      throw new AppError("invalid", `unknown fix ${fix}`);
  }
  // Record where the submodule is now in its parent, when the parent pointed
  // at the old (unpushed) commit.
  const after = (await runGit(absolute, ["rev-parse", "HEAD"])).stdout.trim();
  const notes = done ? [`${target}: ${done}`] : [];
  const headPointer = (await runGit(parentAbsolute, ["rev-parse", "-q", "--verify", `HEAD:${relative}`])).stdout.trim();
  const staged = (await gitlinksOf(parentAbsolute)).find((entry) => entry.path === relative)?.sha ?? "";
  const stale = (sha: string) => sha && sha !== after && (sha === before || fix === "stage-pointer" || fix === "commit-pointer");
  if (stale(staged) || fix === "stage-pointer" || fix === "commit-pointer") {
    await checkedStdout(parentAbsolute, ["add", "--", relative]);
    notes.push(`staged ${after.slice(0, 8)} for ${relative} in ${link.parent ?? "the parent"}`);
  }
  if (fix === "commit-pointer" && headPointer !== after) {
    await checkedStdout(parentAbsolute, ["commit", "-q", "-m", `Update submodule ${relative}`, "--", relative]);
    notes.push(`committed the new pointer in ${link.parent ?? "the parent"}`);
  }
  return notes.join("; ") || `${target}: nothing to change`;
}

function pushErrorLine(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  const conflict = lines.find((line) => /^CONFLICT/.test(line));
  if (conflict) return `${conflict} — stopped and undone; resolve it in the submodule yourself, or choose another fix`;
  return lines.find((line) => /\[rejected\]|^(fatal|error):/.test(line)) ?? lines.filter((line) => !/^hint:/.test(line)).pop() ?? "failed";
}

// ---------------------------------------------------------------------------
// Adding a submodule: `git submodule add`, then its own nested submodules.
// The new gitlink and .gitmodules are staged for the user to commit.
// ---------------------------------------------------------------------------

export interface AddSubmoduleOptions {
  url: string;
  /** Folder inside the repository; derived from the URL when empty. */
  path?: string | null;
  /** Branch to check out and record in .gitmodules (the remote's default when empty). */
  branch?: string | null;
  streamId?: string | null;
}

export async function addSubmodule(inputPath: string, options: AddSubmoduleOptions): Promise<string> {
  const root = await repositoryRoot(inputPath);
  const url = options.url.trim();
  if (!url || url.startsWith("-") || /[\0\r\n]/.test(url)) throw new AppError("invalid", "Enter the URL (or local path) of the repository to add as a submodule");
  const derived = url.replace(/[\\/]+$/, "").replace(/\.git$/i, "").split(/[\\/:]/).filter(Boolean).pop() ?? "";
  const target = (options.path ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "") || derived;
  if (!target || target.startsWith("-") || path.isAbsolute(target) || /^[A-Za-z]:/.test(target) || target.split("/").some((part) => part === ".." || part === ".git" || !part) || /[\0\r\n]/.test(target)) {
    throw new AppError("invalid", "The submodule's folder must be a path inside this repository (for example libs/name)");
  }
  const branch = (options.branch ?? "").trim();
  if (branch && (await runGit(root, ["check-ref-format", "--branch", branch])).code !== 0) throw new AppError("invalid", `${branch} is not a valid branch name`);
  const enclosing = (await walkGitlinks(root)).find((link) => target === link.path || target.startsWith(`${link.path}/`));
  if (enclosing) {
    throw new AppError("invalid", enclosing.path === target
      ? `${target} is already a submodule of this repository`
      : `${target} lies inside the submodule ${enclosing.path}: open that submodule and add it there`);
  }
  // git refuses the file transport for submodules by default; a local folder
  // the user picked here is not the untrusted-clone case that guards against.
  const local = /^file:\/\//i.test(url) || path.isAbsolute(url) || /^\.{1,2}[\\/]/.test(url) || /^[A-Za-z]:[\\/]/.test(url);
  const allow = local ? ["-c", "protocol.file.allow=always"] : [];
  const steps = [
    [...allow, "submodule", "add", ...(options.streamId ? ["--progress"] : []), ...(branch ? ["-b", branch] : []), "--", url, target],
    // The new submodule's own submodules, all the way down.
    [...allow, "submodule", "update", "--init", "--recursive", ...(options.streamId ? ["--progress"] : []), "--", target],
  ];
  const fail = (stderr: string): never => {
    const text = gitErrorText(stderr) || "git submodule add failed";
    const hint = /already exists in the index/i.test(text) ? " — that folder is already tracked by this repository; choose another folder"
      : /found locally with remote/i.test(text) ? ` — a submodule was at ${target} before and its data is still under .git/modules; choose another folder, or delete that leftover data first`
      : /already exists and is not a valid git repo|already exists and is not an empty/i.test(text) ? " — that folder already has files in it; choose an empty or new folder"
      : /transport 'file' not allowed/i.test(text) ? " — a nested submodule points at a local folder, which git blocks by default (protocol.file.allow)"
      : "";
    throw new AppError("command", `${text}${hint}`);
  };
  let exitCode = 1;
  try {
    for (const args of steps) {
      const out = options.streamId ? await runGitStreaming(root, args, options.streamId) : await runGit(root, args);
      if (out.code !== 0) { exitCode = out.code; fail(out.stderr); }
    }
    exitCode = 0;
  } finally {
    if (options.streamId) finishStream(options.streamId, exitCode);
  }
  await attachDetachedSubmodules(root, [target]).catch(() => []);
  const absolute = path.join(root, target);
  const [head, onBranch] = await Promise.all([runGit(absolute, ["rev-parse", "HEAD"]), runGit(absolute, ["symbolic-ref", "-q", "--short", "HEAD"])]);
  const nested = (await walkGitlinks(root)).filter((link) => link.path.startsWith(`${target}/`)).length;
  return `Added submodule ${target}${head.code === 0 ? ` at ${head.stdout.trim().slice(0, 8)}` : ""}${onBranch.code === 0 ? ` on ${onBranch.stdout.trim()}` : ""}${nested ? `, with ${nested} nested submodule${nested === 1 ? "" : "s"}` : ""}. It is staged together with .gitmodules: commit to record it.`;
}
