// Safety snapshots: a copy of the uncommitted work, kept before Chrono runs
// something that would throw it away (discard, clean, hard reset, dropping a
// stash, aborting a merge…).
//
// A snapshot has the shape of a git stash commit: the working tree (W) with
// the commit it was based on, the index (I) and the untracked files (U) as
// parents. It is kept by a ref under refs/chrono/safety, so garbage collection
// leaves it alone and no push sends it. It is built with a temporary index:
// taking one changes neither the files nor what is staged. Restoring uses
// git's own three-way `stash apply`, so it also works after HEAD moved.
//
// Not kept: ignored files, and files over MAX_FILE_BYTES (listed in `skipped`).
// `git config chrono.safetySnapshots false` turns the whole thing off.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError, invalidError } from "./lib/errors.ts";
import { checked, checkedStdout, hasHead, repositoryRoot, runGit, worktreeStatus } from "./lib/git.ts";
import { submodulesOf } from "./nestedCommit.ts";
import { initializedSubmodules } from "./submodules.ts";
import { discard } from "./gkOps.ts";

const REFS = "refs/chrono/safety";
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_SNAPSHOTS = 50;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
const IDENTITY = { GIT_AUTHOR_NAME: "Chrono", GIT_AUTHOR_EMAIL: "chrono@localhost", GIT_COMMITTER_NAME: "Chrono", GIT_COMMITTER_EMAIL: "chrono@localhost" };

/** A submodule as it was: the commit and branch it had checked out, and its own snapshot. */
interface SubmoduleState { path: string; snapshot: string | null; branch: string | null; commit: string }

interface Meta {
  label: string;
  at: string;
  kind: "files" | "stash";
  count: number;
  files: string[]; // the first ones, for the list
  skipped: string[];
  submodules: SubmoduleState[];
  stashMessage?: string;
}

export interface SafetySnapshot extends Meta { id: string }
/** What a guarded action reports: the snapshot it can be restored from. */
export interface SafetyNote { id: string; label: string; count: number; skipped: string[] }
export interface RestoreResult {
  status: "restored" | "conflicts" | "needs_replace";
  message: string;
  /** needs_replace: files changed since, which restoring would replace; conflicts: files to resolve */
  files: string[];
}

const lines0 = (text: string) => text.split("\0").filter(Boolean);
const safeId = (id: string) => { if (!/^\d{13}-[a-z0-9]{4}$/.test(id)) throw invalidError("unknown safety snapshot"); return id; };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

async function isOn(root: string): Promise<boolean> {
  return (await runGit(root, ["config", "--type=bool", "--get", "chrono.safetySnapshots"])).stdout.trim() !== "false";
}

/** Uncommitted changes below `paths` (all when null); submodules are left to their own snapshots. */
async function changesOf(root: string, paths: string[] | null): Promise<Array<{ code: string; path: string }>> {
  const submodules = new Set(await submodulesOf(root));
  const out = await checkedStdout(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", ...(paths ? ["--", ...paths] : [])], LITERAL);
  return lines0(out).map((entry) => ({ code: entry.slice(0, 2), path: entry.slice(3) }))
    .filter((entry) => !entry.path.endsWith("/") && !submodules.has(entry.path)); // "dir/": another repository inside this one
}

/** Runs `work` with a scratch folder that is removed afterwards. */
async function withScratch<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chrono-safety-"));
  try { return await work(dir); } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}

const commitTree = async (root: string, tree: string, parents: string[], message: string) =>
  (await checkedStdout(root, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message], IDENTITY)).trim();

async function keep(root: string, commit: string): Promise<string> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
  await checked(root, ["update-ref", `${REFS}/${id}`, commit, ""]);
  const all = (await runGit(root, ["for-each-ref", "--sort=-refname", "--format=%(refname)", `${REFS}/`])).stdout.split("\n").filter(Boolean);
  for (const [index, ref] of all.entries()) {
    const at = Number(ref.slice(REFS.length + 1, REFS.length + 14));
    if (index >= MAX_SNAPSHOTS || Date.now() - at > MAX_AGE_MS) await runGit(root, ["update-ref", "-d", ref]);
  }
  return id;
}

/** Keeps a copy of the uncommitted changes below `paths` (all when null), and
 *  of the named submodules. Returns null when there is nothing to keep. */
export async function takeSnapshot(inputPath: string, label: string, paths: string[] | null = null, submodules: string[] = []): Promise<SafetyNote | null> {
  const root = await repositoryRoot(inputPath);
  const changes = await changesOf(root, paths);
  const states: SubmoduleState[] = [];
  let inside = 0;
  const skipped: string[] = [];
  for (const sub of submodules) {
    const dir = path.join(root, sub);
    const commit = (await runGit(dir, ["rev-parse", "-q", "--verify", "HEAD"])).stdout.trim();
    if (!commit) continue;
    const own = await takeSnapshot(dir, label);
    inside += own?.count ?? 0;
    skipped.push(...(own?.skipped ?? []).map((file) => `${sub}/${file}`));
    states.push({ path: sub, snapshot: own?.id ?? null, branch: (await runGit(dir, ["symbolic-ref", "-q", "HEAD"])).stdout.trim() || null, commit });
  }

  // Too large to copy on the side.
  const kept: typeof changes = [];
  let total = 0;
  for (const change of changes) {
    const size = await fs.lstat(path.join(root, change.path)).then((stat) => stat.size, () => 0);
    if (size > MAX_FILE_BYTES || total + size > MAX_TOTAL_BYTES) { skipped.push(change.path); continue; }
    total += size;
    kept.push(change);
  }
  if (!kept.length && !states.length) return skipped.length ? { id: "", label, count: 0, skipped } : null;

  const id = await withScratch(async (dir) => {
    const list = async (name: string, files: string[]) => {
      const file = path.join(dir, name);
      await fs.writeFile(file, files.join("\0"));
      return [`--pathspec-from-file=${file}`, "--pathspec-file-nul"];
    };
    const headExists = await hasHead(root);
    const emptyTree = async () => (await checkedStdout(root, ["write-tree"], { GIT_INDEX_FILE: path.join(dir, "empty") })).trim();
    const base = headExists ? (await checkedStdout(root, ["rev-parse", "HEAD"])).trim() : await commitTree(root, await emptyTree(), [], "Chrono: no commits yet");

    // The index: only the kept paths may differ from HEAD.
    const index = { ...LITERAL, GIT_INDEX_FILE: path.join(dir, "index") };
    const realIndex = path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-path", "index"])).trim());
    const unmerged = (await runGit(root, ["ls-files", "--unmerged", "-z"])).stdout.length > 0;
    const copied = !unmerged && await fs.copyFile(realIndex, index.GIT_INDEX_FILE).then(() => true, () => false);
    if (!copied) await checked(root, ["read-tree", base], index);
    else {
      const keptPaths = new Set(kept.map((change) => change.path));
      const staged = lines0(await checkedStdout(root, ["diff-index", "--cached", "--name-only", "--no-renames", "-z", base], index));
      const others = staged.filter((file) => !keptPaths.has(file));
      if (others.length) await checked(root, ["reset", "-q", base, ...await list("others", others)], index);
    }
    const indexTree = (await checkedStdout(root, ["write-tree"], index)).trim();

    // The working tree, then the untracked files on their own.
    // (A file staged as deleted but still on disk is listed as both: it is untracked.)
    const untracked = kept.filter((change) => change.code === "??").map((change) => change.path);
    const loose = new Set(untracked);
    const tracked = kept.filter((change) => change.code !== "??" && !loose.has(change.path)).map((change) => change.path);
    if (tracked.length) {
      // A path that is in neither the index nor on disk any more has nothing to add.
      const known = new Set(lines0((await runGit(root, ["ls-files", "-z"], index)).stdout));
      const present: string[] = [];
      for (const file of tracked) if (known.has(file) || await fs.lstat(path.join(root, file)).then(() => true, () => false)) present.push(file);
      if (present.length) await checked(root, ["add", "-A", "-f", ...await list("tracked", present)], index);
    }
    const workTree = (await checkedStdout(root, ["write-tree"], index)).trim();
    const parents = [base, await commitTree(root, indexTree, [base], `index: ${label}`)];
    if (untracked.length) {
      const own = { ...LITERAL, GIT_INDEX_FILE: path.join(dir, "untracked-index") };
      await checked(root, ["add", "-f", ...await list("untracked", untracked)], own);
      parents.push(await commitTree(root, (await checkedStdout(root, ["write-tree"], own)).trim(), [], `untracked files: ${label}`));
    }
    const meta: Meta = { label, at: new Date().toISOString(), kind: "files", count: kept.length + inside, files: kept.slice(0, 200).map((change) => change.path), skipped: skipped.slice(0, 50), submodules: states };
    return keep(root, await commitTree(root, workTree, parents, `Chrono safety snapshot: ${label}\n\n${JSON.stringify(meta)}`));
  });
  return { id, label, count: kept.length + inside, skipped };
}

/** Keeps a stash that is about to be dropped. */
async function snapshotStash(root: string, ref: string, label: string): Promise<SafetyNote | null> {
  const [commit, ...parents] = (await runGit(root, ["rev-list", "--parents", "-n", "1", ref, "--"])).stdout.trim().split(" ");
  if (!commit || parents.length < 2) return null;
  const message = (await checkedStdout(root, ["log", "-1", "--format=%gs", "-g", ref, "--"]).catch(() => "")).trim() || (await checkedStdout(root, ["log", "-1", "--format=%s", commit])).trim();
  const files = lines0(await checkedStdout(root, ["diff", "--name-only", "-z", parents[0], commit]));
  if (parents[2]) files.push(...lines0(await checkedStdout(root, ["ls-tree", "-r", "--name-only", "-z", parents[2]])));
  const meta: Meta = { label, at: new Date().toISOString(), kind: "stash", count: files.length, files: files.slice(0, 200), skipped: [], submodules: [], stashMessage: message };
  const copy = await commitTree(root, `${commit}^{tree}`, parents, `Chrono safety snapshot: ${label}\n\n${JSON.stringify(meta)}`);
  return { id: await keep(root, copy), label, count: files.length, skipped: [] };
}

// ---------------------------------------------------------------------------
// Around the actions that lose work
// ---------------------------------------------------------------------------

/** How each file was left by the guarded action, per snapshot: files nobody
 *  touched since can be put back without asking. */
const leftAs = new Map<string, Map<string, string>>();
const stampOf = (file: string) => fs.lstat(file).then((stat) => `${stat.mtimeMs}:${stat.size}`, () => "gone");

export interface GuardOptions {
  /** only these paths are at risk (null: everything) */
  paths?: string[] | null;
  /** submodules the action resets */
  submodules?: string[];
  /** a stash about to be dropped, instead of the working tree */
  stash?: string;
  /** keep it, without offering to restore it right away */
  quiet?: boolean;
}

/** Takes a snapshot, then runs the action. The result carries a `safety` note
 *  when something was kept. When the snapshot cannot be taken nothing runs. */
export async function guarded<T>(inputPath: string, label: string, options: GuardOptions, run: () => Promise<T>): Promise<T> {
  let note: SafetyNote | null = null;
  let root: string;
  try { root = await repositoryRoot(inputPath); } catch { return run(); }
  if (await isOn(root)) {
    try {
      note = options.stash !== undefined ? await snapshotStash(root, options.stash, label) : await takeSnapshot(root, label, options.paths ?? null, options.submodules ?? []);
    } catch (error) {
      throw new AppError("command", `Nothing was changed: Chrono could not keep a safety copy first (${(error as Error).message}). To go on without one, run: git config chrono.safetySnapshots false`);
    }
  }
  const result = await run();
  if (!note) return result;
  if (note.id && options.stash === undefined && note.count <= 500) {
    const stamps = new Map<string, string>();
    for (const file of await filesOf(root, note.id).catch(() => [] as string[])) stamps.set(file, await stampOf(path.join(root, file)));
    leftAs.set(note.id, stamps);
    if (leftAs.size > 20) leftAs.delete(leftAs.keys().next().value as string);
  }
  return !options.quiet && result && typeof result === "object" && !Array.isArray(result) ? { ...result, safety: note } : result;
}

/** The submodules "Discard" resets, nested ones first. */
export async function submodulesAtRisk(inputPath: string, files: string[] | null, all: boolean): Promise<string[]> {
  if (files === null && !all) return [];
  const root = await repositoryRoot(inputPath);
  const own = new Set(await submodulesOf(root));
  if (!own.size) return [];
  const top = files === null ? ((await worktreeStatus(root))?.entries ?? []).filter((entry) => entry.submodule && own.has(entry.path)).map((entry) => entry.path) : files.filter((file) => own.has(file));
  if (!top.length) return [];
  return (await initializedSubmodules(root)).filter((sub) => top.some((parent) => sub === parent || sub.startsWith(`${parent}/`))).sort((a, b) => b.length - a.length);
}

// ---------------------------------------------------------------------------
// List, restore, delete
// ---------------------------------------------------------------------------

function parseMeta(message: string): Meta | null {
  try {
    const meta = JSON.parse(message.slice(message.indexOf("\n\n") + 2)) as Meta;
    return typeof meta.label === "string" && Array.isArray(meta.files) ? meta : null;
  } catch { return null; }
}

export async function listSnapshots(inputPath: string): Promise<SafetySnapshot[]> {
  const root = await repositoryRoot(inputPath);
  const out = await runGit(root, ["for-each-ref", "--sort=-refname", "--format=%(refname)%1f%(contents)%1e", `${REFS}/`]);
  return out.stdout.split("\u001e").map((record) => record.trim()).filter(Boolean).flatMap((record) => {
    const [ref, message] = record.split("\u001f");
    const meta = parseMeta(message ?? "");
    return meta ? [{ ...meta, id: ref.slice(REFS.length + 1) }] : [];
  });
}

export async function deleteSnapshot(inputPath: string, id: string): Promise<void> {
  const root = await repositoryRoot(inputPath);
  await checked(root, ["update-ref", "-d", `${REFS}/${safeId(id)}`]);
}

async function load(root: string, id: string): Promise<{ commit: string; parents: string[]; meta: Meta }> {
  const [commit, ...parents] = (await runGit(root, ["rev-list", "--parents", "-n", "1", `${REFS}/${safeId(id)}`, "--"])).stdout.trim().split(" ");
  const meta = commit ? parseMeta(await checkedStdout(root, ["log", "-1", "--format=%B", commit])) : null;
  if (!meta || parents.length < 2) throw invalidError("this safety snapshot no longer exists");
  return { commit, parents, meta };
}

/** Every file a snapshot holds. */
async function filesOf(root: string, id: string): Promise<string[]> {
  const { commit, parents } = await load(root, id);
  const files = new Set<string>();
  for (const tree of [commit, parents[1]]) for (const file of lines0(await checkedStdout(root, ["diff", "--name-only", "--no-renames", "-z", parents[0], tree]))) files.add(file);
  if (parents[2]) for (const file of lines0(await checkedStdout(root, ["ls-tree", "-r", "--name-only", "-z", parents[2]]))) files.add(file);
  return [...files];
}

/** Files of the snapshot that have uncommitted changes now: `edited` ones were touched since the action. */
async function inTheWay(root: string, id: string): Promise<{ all: string[]; edited: string[] }> {
  const held = new Set(await filesOf(root, id));
  const all = (await changesOf(root, null)).map((change) => change.path).filter((file) => held.has(file));
  const stamps = leftAs.get(id);
  const edited: string[] = [];
  for (const file of all) if (!stamps || stamps.get(file) !== await stampOf(path.join(root, file))) edited.push(file);
  return { all, edited };
}

/** Puts a snapshot back. Files changed since are only replaced with
 *  `replace`, and what they hold now is kept in a new snapshot first. */
export async function restoreSnapshot(inputPath: string, id: string, replace = false): Promise<RestoreResult> {
  const root = await repositoryRoot(inputPath);
  const { commit, parents, meta } = await load(root, id);
  if (meta.kind === "stash") {
    await checked(root, ["stash", "store", "-m", meta.stashMessage || "restored stash", commit]);
    return { status: "restored", message: "The stash is back in the stash list", files: [] };
  }
  if ((await runGit(root, ["ls-files", "--unmerged", "-z"])).stdout) throw invalidError("there are unresolved conflicts: resolve them (or abort the merge) before restoring");

  const here = await inTheWay(root, id);
  const subs = [] as Array<SubmoduleState & { dir: string }>;
  const edited = [...here.edited];
  for (const sub of meta.submodules) {
    const dir = path.join(root, sub.path);
    if ((await runGit(dir, ["rev-parse", "-q", "--verify", `${sub.commit}^{commit}`])).code !== 0) continue; // no longer checked out
    subs.push({ ...sub, dir });
    const moved = (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim() !== sub.commit;
    const inner = moved ? (await changesOf(dir, null)).map((change) => change.path) : sub.snapshot ? (await inTheWay(dir, sub.snapshot)).edited : [];
    edited.push(...inner.map((file) => `${sub.path}/${file}`));
  }
  if (edited.length && !replace) return { status: "needs_replace", message: `${plural(edited.length, "file")} changed since then`, files: edited.slice(0, 200) };

  const notes: string[] = [];
  const conflicts: string[] = [];
  for (const sub of subs.sort((a, b) => a.path.length - b.path.length)) {
    if ((await runGit(sub.dir, ["rev-parse", "HEAD"])).stdout.trim() !== sub.commit) {
      if (await takeSnapshot(sub.dir, `Before restoring “${meta.label}”`)) await discard(sub.dir, null);
      const onBranch = sub.branch && (await runGit(sub.dir, ["rev-parse", "-q", "--verify", sub.branch])).stdout.trim() === sub.commit;
      await checked(sub.dir, onBranch ? ["switch", "-q", sub.branch!.replace(/^refs\/heads\//, "")] : ["switch", "-q", "--detach", sub.commit]);
    }
    if (sub.snapshot) {
      const inner = await restoreSnapshot(sub.dir, sub.snapshot, true);
      if (inner.status === "conflicts") conflicts.push(...inner.files.map((file) => `${sub.path}/${file}`));
    }
  }

  const files = await filesOf(root, id);
  if (files.length) {
    if (here.edited.length && await takeSnapshot(root, `Before restoring “${meta.label}”`, here.edited)) notes.push("what those files held is in a new safety snapshot");
    if (here.all.length) await discard(root, here.all);
    if (!(await hasHead(root))) await writeOut(root, [commit, ...parents.slice(2)]);
    else {
      const sameBase = (await checkedStdout(root, ["rev-parse", "HEAD"])).trim() === parents[0];
      let out = sameBase ? await runGit(root, ["stash", "apply", "--quiet", "--index", commit]) : null;
      if (!out || out.code !== 0) out = await runGit(root, ["stash", "apply", "--quiet", commit]);
      const unmerged = lines0((await runGit(root, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout);
      conflicts.push(...unmerged);
      if (out.code !== 0 && !unmerged.length) throw new AppError("command", `Could not restore: ${out.stderr.replace(/\s+/g, " ").trim() || "git stash apply failed"}. The safety snapshot is still there.`);
    }
  }
  if (conflicts.length) return { status: "conflicts", message: `Restored, but ${plural(conflicts.length, "file")} also changed in a commit since: resolve the conflicts`, files: conflicts };
  return { status: "restored", message: `Restored ${plural(meta.count, "file")}${notes.length ? `; ${notes.join(", ")}` : ""}`, files: [] };
}

/** A repository without commits has nothing to merge with: write the files out. */
async function writeOut(root: string, trees: string[]): Promise<void> {
  await withScratch(async (dir) => {
    for (const [position, tree] of trees.entries()) {
      const env = { GIT_INDEX_FILE: path.join(dir, `out-${position}`) };
      await checked(root, ["read-tree", tree], env);
      await checked(root, ["checkout-index", "-a", "-f"], env);
    }
  });
}
