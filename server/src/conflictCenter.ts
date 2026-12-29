// Three-way Conflict Center: index stages 1/2/3 inspection and resolution.
//
// Ported from `src-tauri/src/conflict_center.rs` (desktop module).

import fs from "node:fs/promises";
import path from "node:path";
import { AppError, invalidError } from "./lib/errors.ts";
import { checkedStdout, runGit, runGitRaw } from "./lib/git.ts";
import { repositoryOperationState } from "./operationState.ts";
import { aiComplete, AiUnavailableError } from "./ai.ts";

const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export interface StageEntry {
  mode: string;
  oid: string;
}

export interface ConflictEntries {
  base?: StageEntry;
  current?: StageEntry;
  incoming?: StageEntry;
}

export interface ConflictStage {
  oid: string;
  mode: string;
  kind: "blob" | "symlink" | "gitlink";
  text: string | null;
  binary: boolean;
  truncated: boolean;
  size: number;
}

export interface ConflictLabels {
  base: string;
  current: string;
  incoming: string;
  /** What each side really is: a branch name, or a commit with its subject. */
  currentRef?: string | null;
  incomingRef?: string | null;
}

/** One side of a submodule conflict, as the submodule itself knows it. */
export interface SubmoduleConflictSide {
  oid: string;
  /** The commit exists in the submodule's checkout (else: fetch it). */
  present: boolean;
  subject: string | null;
  author: string | null;
  date: string | null;
  /** Branches and tags pointing at it (`at`), else the first ones containing it. */
  refs: Array<{ name: string; at: boolean }>;
}

export interface SubmoduleConflictInfo {
  /** What the submodule has checked out right now. */
  checkedOut: string | null;
  base: SubmoduleConflictSide | null;
  current: SubmoduleConflictSide | null;
  incoming: SubmoduleConflictSide | null;
  /** current_ahead: yours contains theirs; incoming_ahead: theirs contains yours. */
  relation: "same" | "current_ahead" | "incoming_ahead" | "diverged" | "unknown";
  currentOnly: Array<{ oid: string; subject: string }>;
  incomingOnly: Array<{ oid: string; subject: string }>;
  currentOnlyCount: number;
  incomingOnlyCount: number;
  suggestion: string;
  /** A side does not contain the common ancestor: it went back or was rewritten. "Newer" is no advice then. */
  wentBack?: boolean;
}

export interface ConflictFileSummary {
  path: string;
  kind: ConflictKind;
  hasBase: boolean;
  hasCurrent: boolean;
  hasIncoming: boolean;
  binary: boolean;
  special: boolean;
  tooLarge: boolean;
}

export interface ConflictFileDetail {
  path: string;
  kind: ConflictKind;
  labels: ConflictLabels;
  base: ConflictStage | null;
  current: ConflictStage | null;
  incoming: ConflictStage | null;
  workingText: string | null;
  workingBinary: boolean;
  workingTruncated: boolean;
  workingSize: number;
  /** Set when the conflicted path is a submodule. */
  submodule?: SubmoduleConflictInfo | null;
}

export type ConflictKind =
  | "content"
  | "addAdd"
  | "currentDeleted"
  | "incomingDeleted"
  | "bothDeleted"
  | "complex";

export interface ConflictResolutionRequest {
  file: string;
  strategy: "current" | "incoming" | "merged" | "working" | "delete";
  content?: string | null;
}

export interface ConflictResolutionResult {
  remaining: number;
  nextPath: string | null;
}

type ConflictMap = Map<string, ConflictEntries>;

export async function parseConflicts(inputPath: string): Promise<ConflictMap> {
  const output = await runGitRaw(inputPath, ["ls-files", "--unmerged", "-z", "--"]);
  if (output.code !== 0) {
    throw new AppError("command", `git ls-files --unmerged: ${output.stderr.trim()}`);
  }
  const conflicts: ConflictMap = new Map();
  for (const record of output.stdout.toString("utf8").split("\0")) {
    if (!record.length) continue;
    const text = record;
    const tab = text.indexOf("\t");
    if (tab < 0) continue;
    const header = text.slice(0, tab);
    const relative = text.slice(tab + 1);
    const fields = header.split(/\s+/).filter((value) => value.length > 0);
    if (fields.length < 3) continue;
    const [mode, oid] = fields;
    const stage = Number.parseInt(fields[2], 10);
    const entry: StageEntry = { mode, oid };
    let entries = conflicts.get(relative);
    if (!entries) {
      entries = {};
      conflicts.set(relative, entries);
    }
    if (stage === 1) entries.base = entry;
    else if (stage === 2) entries.current = entry;
    else if (stage === 3) entries.incoming = entry;
  }
  return conflicts;
}

// Mirrors Rust `path_is_safe`: no absolute path, no `.`/`..` components.
function pathIsSafe(relative: string): boolean {
  if (path.isAbsolute(relative)) return false;
  return relative.split(/[\\/]/).every((part) => part !== "." && part !== "..");
}

function stageKind(mode: string): ConflictStage["kind"] {
  if (mode === "160000") return "gitlink";
  if (mode === "120000") return "symlink";
  return "blob";
}

async function blobSize(inputPath: string, oid: string): Promise<number> {
  const output = await runGitRaw(inputPath, ["cat-file", "-s", oid]);
  if (output.code !== 0) {
    throw new AppError(
      "command",
      `git cat-file -s ${oid}: ${output.stderr.trim()}`,
    );
  }
  const size = Number.parseInt(output.stdout.toString("utf8").trim(), 10);
  if (!Number.isFinite(size)) {
    throw new AppError("invalid", `invalid blob size for ${oid}`);
  }
  return size;
}

function isBinaryBuffer(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true;
  try {
    // Round-trip check equivalent to Rust `str::from_utf8`.
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

async function stageDetail(inputPath: string, entry: StageEntry): Promise<ConflictStage> {
  const kind = stageKind(entry.mode);
  if (kind === "gitlink") {
    return { oid: entry.oid, mode: entry.mode, kind, text: null, binary: false, truncated: false, size: 0 };
  }
  const size = await blobSize(inputPath, entry.oid);
  if (size > MAX_TEXT_BYTES) {
    return { oid: entry.oid, mode: entry.mode, kind, text: null, binary: false, truncated: true, size };
  }
  const output = await runGitRaw(inputPath, ["cat-file", "blob", entry.oid]);
  if (output.code !== 0) {
    throw new AppError("command", `git cat-file blob ${entry.oid}: ${output.stderr.trim()}`);
  }
  const binary = isBinaryBuffer(output.stdout);
  const text = binary ? null : output.stdout.toString("utf8");
  return { oid: entry.oid, mode: entry.mode, kind, text, binary, truncated: false, size };
}

function conflictKind(entries: ConflictEntries): ConflictKind {
  const b = entries.base !== undefined;
  const c = entries.current !== undefined;
  const i = entries.incoming !== undefined;
  if (!b && c && i) return "addAdd";
  if (b && !c && i) return "currentDeleted";
  if (b && c && !i) return "incomingDeleted";
  if (b && c && i) return "content";
  if (b && !c && !i) return "bothDeleted";
  return "complex";
}

async function labels(inputPath: string): Promise<ConflictLabels> {
  const operation = (await repositoryOperationState(inputPath).catch(() => null))?.operation ?? null;
  const [current, incoming] =
    operation === "rebase"
      ? ["Current base", "Replayed commit"]
      : operation === "cherryPick"
        ? ["Current branch", "Cherry-picked commit"]
        : operation === "revert"
          ? ["Current branch", "Revert result"]
          : operation === "merge"
            ? ["Current branch", "Incoming branch"]
            : ["Current version", "Incoming version"];
  const refs = await sideRefs(inputPath, operation).catch(() => ({ currentRef: null, incomingRef: null }));
  return { base: "Base", current, incoming, ...refs };
}

async function sideRefs(inputPath: string, operation: string | null): Promise<{ currentRef: string | null; incomingRef: string | null }> {
  const git = async (args: string[]) => { const out = await runGit(inputPath, args); return out.code === 0 ? out.stdout.trim() : ""; };
  const describe = async (rev: string) => {
    const sha = await git(["rev-parse", "-q", "--verify", `${rev}^{commit}`]);
    if (!sha) return null;
    const name = await git(["name-rev", "--name-only", "--no-undefined", "--exclude=refs/tags/*", sha]);
    const subject = await git(["log", "-1", "--format=%s", sha]);
    return `${name && name !== "undefined" ? `${name} · ` : ""}${sha.slice(0, 8)} ${subject}`.trim();
  };
  const branch = (await git(["symbolic-ref", "-q", "--short", "HEAD"])) || null;
  if (operation === "rebase") {
    const headName = await git(["rev-parse", "--git-path", "rebase-merge/head-name"]).then((file) => (file ? fs.readFile(path.resolve(inputPath, file), "utf8") : "")).catch(() => "");
    const rebased = headName.trim().replace(/^refs\/heads\//, "");
    const replayed = await describe("REBASE_HEAD");
    return { currentRef: await describe("HEAD"), incomingRef: replayed ? `${replayed}${rebased ? ` (from ${rebased})` : ""}` : rebased || null };
  }
  const incoming = operation === "merge" ? await describe("MERGE_HEAD") : operation === "cherryPick" ? await describe("CHERRY_PICK_HEAD") : operation === "revert" ? await describe("REVERT_HEAD") : null;
  return { currentRef: branch ?? (await describe("HEAD")), incomingRef: incoming };
}

/** What the submodule at `relative` knows about the three recorded commits. */
async function submoduleConflictInfo(root: string, relative: string, oids: { base: string | null; current: string | null; incoming: string | null }): Promise<SubmoduleConflictInfo> {
  const dir = path.join(root, relative);
  const checkout = await runGit(dir, ["rev-parse", "--show-toplevel"]);
  const usable = checkout.code === 0 && path.resolve(checkout.stdout.trim()) === path.resolve(dir);
  const git = async (args: string[]) => { if (!usable) return null; const out = await runGit(dir, args); return out.code === 0 ? out.stdout : null; };
  const side = async (oid: string | null): Promise<SubmoduleConflictSide | null> => {
    if (!oid) return null;
    const meta = await git(["log", "-1", "--format=%s%x00%an%x00%cI", `${oid}^{commit}`, "--"]);
    if (meta === null) return { oid, present: false, subject: null, author: null, date: null, refs: [] };
    const [subject, author, date] = meta.trim().split("\0");
    const lines = (out: string | null) => (out ?? "").split("\n").map((line) => line.trim()).filter((line) => line && !line.endsWith("/HEAD"));
    let refs = lines(await git(["for-each-ref", `--points-at=${oid}`, "--format=%(refname:short)", "refs/heads", "refs/remotes", "refs/tags"])).map((name) => ({ name, at: true }));
    if (!refs.length) refs = lines(await git(["for-each-ref", "--count=4", `--contains=${oid}`, "--format=%(refname:short)", "refs/heads", "refs/remotes"])).map((name) => ({ name, at: false }));
    return { oid, present: true, subject: subject ?? null, author: author ?? null, date: date ?? null, refs };
  };
  const [base, current, incoming, head] = await Promise.all([side(oids.base), side(oids.current), side(oids.incoming), git(["rev-parse", "HEAD"])]);
  const info: SubmoduleConflictInfo = { checkedOut: head?.trim() || null, base, current, incoming, relation: "unknown", currentOnly: [], incomingOnly: [], currentOnlyCount: 0, incomingOnlyCount: 0, suggestion: "" };
  if (!usable) { info.suggestion = "The submodule is not checked out here, so its commits cannot be compared: initialize it (Submodules → Update) to see them."; return info; }
  if (!current?.present || !incoming?.present) {
    const missing = [!current?.present && current ? "yours" : null, !incoming?.present && incoming ? "theirs" : null].filter(Boolean).join(" and ");
    info.suggestion = missing ? `The submodule lacks the commit of ${missing}: fetch inside the submodule to compare them.` : "Deleted on one side: keep the submodule, or accept the deletion.";
    return info;
  }
  if (current.oid === incoming.oid) { info.relation = "same"; info.suggestion = "Both sides record the same commit."; return info; }
  const list = async (range: string[]) => ((await git(["log", "-n", "12", "--format=%H%x00%s", ...range, "--"])) ?? "").split("\n").filter(Boolean).map((line) => { const [oid, subject] = line.split("\0"); return { oid, subject: subject ?? "" }; });
  const counts = (await git(["rev-list", "--left-right", "--count", `${current.oid}...${incoming.oid}`]))?.trim().split(/\s+/).map(Number) ?? [0, 0];
  [info.currentOnlyCount, info.incomingOnlyCount] = [counts[0] || 0, counts[1] || 0];
  [info.currentOnly, info.incomingOnly] = await Promise.all([list([current.oid, `^${incoming.oid}`]), list([incoming.oid, `^${current.oid}`])]);
  const n = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;
  if (!info.currentOnlyCount) { info.relation = "incoming_ahead"; info.suggestion = `Theirs is ${n(info.incomingOnlyCount)} ahead of yours and contains all of it: taking theirs loses nothing.`; }
  else if (!info.incomingOnlyCount) { info.relation = "current_ahead"; info.suggestion = `Yours is ${n(info.currentOnlyCount)} ahead of theirs and contains all of it: keeping yours loses nothing.`; }
  else { info.relation = "diverged"; info.suggestion = `Both sides have commits the other lacks (yours ${info.currentOnlyCount}, theirs ${info.incomingOnlyCount}). Taking one side drops the other's commits from this record: merge them inside the submodule, then stage what it has checked out.`; }
  if (oids.base) {
    const contained = await Promise.all([current.oid, incoming.oid].map(async (oid) => (await runGit(dir, ["merge-base", "--is-ancestor", oids.base!, oid])).code === 0));
    if (contained.includes(false)) {
      if ((await git(["rev-parse", "--is-shallow-repository"]))?.trim() === "true") info.suggestion = "This submodule has only part of its history here, so how the two sides relate is not certain: download the full history first.";
      else info.suggestion = `${contained[0] ? "Theirs" : contained[1] ? "Yours" : "Both sides"} went back from ${oids.base.slice(0, 8)} (or rewrote the history). If that was on purpose, taking the newer commit undoes it: check why before you choose.`;
      info.wentBack = true;
    }
  }
  return info;
}

// Mirrors Rust `safe_working_target`: canonicalize an existing ancestor and
// verify the target cannot escape the repository root through symlink parents.
async function safeWorkingTarget(root: string, relative: string): Promise<string> {
  const canonicalRoot = await fs.realpath(root);
  const target = path.join(root, relative);
  let ancestor = path.dirname(target);
  while (true) {
    try {
      await fs.lstat(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw invalidError("conflict path has no existing repository ancestor");
      }
      ancestor = parent;
    }
  }
  const canonicalAncestor = await fs.realpath(ancestor);
  if (
    canonicalAncestor !== canonicalRoot &&
    !canonicalAncestor.startsWith(canonicalRoot + path.sep)
  ) {
    throw invalidError("conflict path escapes the repository through a symbolic-link parent");
  }
  return target;
}

async function readWorking(
  root: string,
  relative: string,
): Promise<{ text: string | null; binary: boolean; truncated: boolean; size: number }> {
  const file = await safeWorkingTarget(root, relative);
  let metadata: import("node:fs").Stats;
  try {
    metadata = await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { text: null, binary: false, truncated: false, size: 0 };
    }
    throw error;
  }
  if (metadata.isSymbolicLink()) return { text: null, binary: false, truncated: false, size: 0 };
  if (!metadata.isFile()) return { text: null, binary: true, truncated: false, size: metadata.size };
  const size = metadata.size;
  if (size > MAX_TEXT_BYTES) return { text: null, binary: false, truncated: true, size };
  const bytes = await fs.readFile(file);
  const binary = isBinaryBuffer(bytes);
  return { text: binary ? null : bytes.toString("utf8"), binary, truncated: false, size };
}

async function summarize(
  inputPath: string,
  relative: string,
  entries: ConflictEntries,
): Promise<ConflictFileSummary> {
  let special = false;
  let tooLarge = false;
  for (const entry of [entries.base, entries.current, entries.incoming]) {
    if (!entry) continue;
    const kind = stageKind(entry.mode);
    special = special || kind !== "blob";
    if (kind !== "gitlink") {
      tooLarge = tooLarge || (await blobSize(inputPath, entry.oid)) > MAX_TEXT_BYTES;
    }
  }
  return {
    path: relative,
    kind: conflictKind(entries),
    hasBase: entries.base !== undefined,
    hasCurrent: entries.current !== undefined,
    hasIncoming: entries.incoming !== undefined,
    binary: false,
    special,
    tooLarge,
  };
}

export async function repositoryConflicts(inputPath: string): Promise<ConflictFileSummary[]> {
  const conflicts = await parseConflicts(inputPath);
  const result: ConflictFileSummary[] = [];
  for (const [relative, entries] of conflicts) {
    result.push(await summarize(inputPath, relative, entries));
  }
  return result;
}

export async function conflictDetail(inputPath: string, relative: string): Promise<ConflictFileDetail> {
  if (!pathIsSafe(relative)) {
    throw invalidError("conflict path is not a safe repository-relative path");
  }
  const conflicts = await parseConflicts(inputPath);
  const entries = conflicts.get(relative);
  if (!entries) throw invalidError(`${relative} is not currently conflicted`);
  const root = await repositoryRootFor(inputPath);
  const working = await readWorking(root, relative);
  const [base, current, incoming] = await Promise.all([
    entries.base ? stageDetail(inputPath, entries.base) : Promise.resolve(null),
    entries.current ? stageDetail(inputPath, entries.current) : Promise.resolve(null),
    entries.incoming ? stageDetail(inputPath, entries.incoming) : Promise.resolve(null),
  ]);
  const gitlink = [base, current, incoming].some((stage) => stage?.kind === "gitlink");
  const submodule = gitlink
    ? await submoduleConflictInfo(root, relative, { base: base?.kind === "gitlink" ? base.oid : null, current: current?.kind === "gitlink" ? current.oid : null, incoming: incoming?.kind === "gitlink" ? incoming.oid : null }).catch(() => null)
    : null;
  return {
    path: relative,
    kind: conflictKind(entries),
    submodule,
    labels: await labels(inputPath),
    base,
    current,
    incoming,
    workingText: working.text,
    workingBinary: working.binary,
    workingTruncated: working.truncated,
    workingSize: working.size,
  };
}

async function repositoryRootFor(inputPath: string): Promise<string> {
  return (await checkedStdout(inputPath, ["rev-parse", "--show-toplevel"])).trim();
}

function selectedStage(entries: ConflictEntries, strategy: string): StageEntry | null {
  if (strategy === "current") return entries.current ?? null;
  if (strategy === "incoming") return entries.incoming ?? null;
  return null;
}

async function removeWorkingPath(root: string, relative: string): Promise<void> {
  const target = await safeWorkingTarget(root, relative);
  let metadata: import("node:fs").Stats;
  try {
    metadata = await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
    throw invalidError("refusing to recursively remove a directory while resolving a file conflict");
  }
  await fs.rm(target);
}

async function stageDeletion(
  inputPath: string,
  root: string,
  relative: string,
  gitlink: boolean,
): Promise<void> {
  if (gitlink) {
    await checkedStdout(inputPath, ["update-index", "--force-remove", "--", relative]);
    return;
  }
  await removeWorkingPath(root, relative);
  await checkedStdout(inputPath, ["add", "-A", "--", relative]);
}

async function resolveSide(
  inputPath: string,
  root: string,
  relative: string,
  entries: ConflictEntries,
  strategy: string,
): Promise<void> {
  const stage = selectedStage(entries, strategy);
  if (!stage) {
    const gitlink = [entries.base, entries.current, entries.incoming].some(
      (entry) => entry && stageKind(entry.mode) === "gitlink",
    );
    await stageDeletion(inputPath, root, relative, gitlink);
    return;
  }
  if (stageKind(stage.mode) === "gitlink") {
    await checkedStdout(inputPath, ["update-index", "--add", "--cacheinfo", stage.mode, stage.oid, relative]);
    return;
  }
  const stageNumber = strategy === "current" ? "2" : "3";
  await checkedStdout(inputPath, ["checkout-index", `--stage=${stageNumber}`, "--force", "--", relative]);
  await checkedStdout(inputPath, ["add", "-A", "--", relative]);
}

async function applyExecutableMode(target: string, entries: ConflictEntries): Promise<void> {
  if (process.platform === "win32") return;
  const executable = [entries.current, entries.incoming, entries.base].some(
    (entry) => entry && entry.mode === "100755",
  );
  if (!executable) return;
  try {
    const permissions = await fs.stat(target);
    if (!permissions.isFile()) return;
    await fs.chmod(target, 0o755);
  } catch {
    // best-effort, matching Rust's ignore-on-error behavior
  }
}

async function resolveMerged(
  inputPath: string,
  root: string,
  relative: string,
  entries: ConflictEntries,
  content: string,
): Promise<void> {
  const special = [entries.base, entries.current, entries.incoming].some(
    (entry) => entry && stageKind(entry.mode) !== "blob",
  );
  if (special) {
    throw invalidError(
      "manual text editing is disabled for symlink and submodule conflicts; choose a side instead",
    );
  }
  const target = await safeWorkingTarget(root, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    const metadata = await fs.lstat(target);
    if (metadata.isSymbolicLink()) await fs.rm(target);
  } catch {
    // missing file: nothing to replace
  }
  await fs.writeFile(target, content);
  await applyExecutableMode(target, entries);
  await checkedStdout(inputPath, ["add", "-A", "--", relative]);
}

export async function resolveConflict(
  inputPath: string,
  request: ConflictResolutionRequest,
): Promise<ConflictResolutionResult> {
  if (!pathIsSafe(request.file)) {
    throw invalidError("conflict path is not a safe repository-relative path");
  }
  const conflicts = await parseConflicts(inputPath);
  const entries = conflicts.get(request.file);
  if (!entries) throw invalidError(`${request.file} is not currently conflicted`);
  const root = await repositoryRootFor(inputPath);

  switch (request.strategy) {
    case "current":
    case "incoming":
      await resolveSide(inputPath, root, request.file, entries, request.strategy);
      break;
    case "merged": {
      const content = request.content;
      if (content === undefined || content === null) {
        throw invalidError("merged resolution requires content");
      }
      await resolveMerged(inputPath, root, request.file, entries, content);
      break;
    }
    case "working":
      await checkedStdout(inputPath, ["add", "-A", "--", request.file]);
      break;
    case "delete": {
      const gitlink = [entries.base, entries.current, entries.incoming].some(
        (entry) => entry && stageKind(entry.mode) === "gitlink",
      );
      await stageDeletion(inputPath, root, request.file, gitlink);
      break;
    }
    default:
      throw invalidError(`unknown conflict resolution strategy: ${request.strategy}`);
  }

  const remaining = await parseConflicts(inputPath);
  const keys = [...remaining.keys()].sort();
  const nextPath =
    keys.find((candidate) => candidate > request.file) ?? keys[0] ?? null;
  return { remaining: keys.length, nextPath };
}

/** Files whose conflict was resolved in the operation still going on. Git
 *  keeps their three versions (the "resolve-undo" record) until the commit,
 *  which is what lets a wrong resolution be taken back. Git older than 2.36
 *  cannot list them: the list is empty there. */
export async function resolvedConflicts(inputPath: string): Promise<string[]> {
  if (!(await repositoryOperationState(inputPath).catch(() => null))?.operation) return [];
  const output = await runGitRaw(inputPath, ["ls-files", "--resolve-undo", "-z", "--"]);
  if (output.code !== 0) return [];
  const open = await parseConflicts(inputPath);
  const files = new Set<string>();
  for (const record of output.stdout.toString("utf8").split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const file = record.slice(tab + 1);
    if (!open.has(file)) files.add(file);
  }
  return [...files].sort();
}

/** Brings a conflict back: the file gets Git's conflict markers again and is
 *  unresolved in the index. Works on a file still in conflict (start over)
 *  and on one already resolved. Edits made to the file since are lost. */
export async function reopenConflict(inputPath: string, relative: string): Promise<void> {
  if (!pathIsSafe(relative)) throw invalidError("conflict path is not a safe repository-relative path");
  const open = await parseConflicts(inputPath);
  if (!open.has(relative) && !(await resolvedConflicts(inputPath)).includes(relative)) {
    throw invalidError(`${relative} has no conflict to bring back: Git only keeps the versions until the commit`);
  }
  const entries = open.get(relative);
  const gitlink = entries && [entries.base, entries.current, entries.incoming].some((entry) => entry && stageKind(entry.mode) === "gitlink");
  if (!gitlink) {
    const merged = await runGit(inputPath, ["checkout", "--merge", "--", relative]);
    if (merged.code === 0) return;
    // A submodule, or a file one side deleted: only the index can go back.
    if (open.has(relative)) throw new AppError("command", `git checkout --merge: ${merged.stderr.trim()}`);
  }
  if (!open.has(relative)) await checkedStdout(inputPath, ["update-index", "--unresolve", "--", relative]);
}

export interface ConflictCommit {
  oid: string;
  subject: string;
  author: string;
  date: string;
}

export interface ConflictHistory {
  current: ConflictCommit[];
  incoming: ConflictCommit[];
  currentCount: number;
  incomingCount: number;
}

const HISTORY_LIMIT = 15;

/** The commits of each side that changed this file since the two parted:
 *  why the conflict is there. For a rebase, cherry-pick or revert the
 *  incoming side is the one commit being applied. */
export async function conflictHistory(inputPath: string, relative: string): Promise<ConflictHistory> {
  if (!pathIsSafe(relative)) throw invalidError("conflict path is not a safe repository-relative path");
  const empty: ConflictHistory = { current: [], incoming: [], currentCount: 0, incomingCount: 0 };
  const operation = (await repositoryOperationState(inputPath).catch(() => null))?.operation ?? null;
  const head = operation === "merge" ? "MERGE_HEAD" : operation === "cherryPick" ? "CHERRY_PICK_HEAD" : operation === "revert" ? "REVERT_HEAD" : operation === "rebase" ? "REBASE_HEAD" : null;
  if (!head) return empty;
  const other = (await runGit(inputPath, ["rev-parse", "-q", "--verify", `${head}^{commit}`])).stdout.trim().split("\n")[0];
  if (!other) return empty;
  const list = async (args: string[]): Promise<ConflictCommit[]> => {
    const out = await runGit(inputPath, ["log", "--format=%H%x00%s%x00%an%x00%cI", ...args]);
    if (out.code !== 0) return [];
    return out.stdout.split("\n").filter(Boolean).map((line) => { const [oid, subject, author, date] = line.split("\0"); return { oid, subject: subject ?? "", author: author ?? "", date: date ?? "" }; });
  };
  const count = async (range: string) => Number.parseInt((await runGit(inputPath, ["rev-list", "--count", range, "--", relative])).stdout.trim(), 10) || 0;
  if (operation !== "merge") {
    const [current, incoming, currentCount] = await Promise.all([
      list(["-n", String(HISTORY_LIMIT), `${other}..HEAD`, "--", relative]),
      list(["-n", "1", other, "--"]),
      count(`${other}..HEAD`),
    ]);
    return { current, incoming, currentCount, incomingCount: incoming.length };
  }
  const [current, incoming, currentCount, incomingCount] = await Promise.all([
    list(["-n", String(HISTORY_LIMIT), `${other}..HEAD`, "--", relative]),
    list(["-n", String(HISTORY_LIMIT), `HEAD..${other}`, "--", relative]),
    count(`${other}..HEAD`),
    count(`HEAD..${other}`),
  ]);
  return { current, incoming, currentCount, incomingCount };
}

// --- A suggested resolution for one conflict (AI assistant) ------------------

export interface ConflictSuggestion {
  /** the lines to put in place of the conflict */
  resolution: string;
  explanation: string;
  confidence: "high" | "medium" | "low";
  source: string;
  model: string;
}

export interface SuggestionRequest {
  current: string;
  incoming: string;
  base?: string | null;
  /** a few lines of the file above and below the conflict */
  before?: string;
  after?: string;
  currentLabel?: string;
  incomingLabel?: string;
}

const SUGGESTION_LIMIT = 24_000;
const SUGGESTION_SYSTEM = `You resolve one Git merge conflict. You get the lines both sides started from (BASE, when known), the two conflicting versions (YOURS and THEIRS) and some lines around them (BEFORE, AFTER) that are not part of the conflict.
Write the lines that replace the conflict so that the intent of both sides is kept. Do not repeat the BEFORE or AFTER lines. Keep the indentation and style of the code. Never output conflict markers.
Answer in exactly this form and nothing else:
CONFIDENCE: high, medium or low
EXPLANATION: one to three short sentences on what each side changed and how you combined them
RESOLUTION:
\`\`\`
the replacement lines
\`\`\`
Say "high" only when the two changes clearly do not contradict each other; say "low" when you had to guess which side is right.
Decide quickly: any reasonable combination is fine, and when unsure give your best one with "low". Do not deliberate at length.`;

/** Reads the assistant's answer. Null when it has no resolution in it. */
export function parseSuggestion(answer: string): Pick<ConflictSuggestion, "resolution" | "explanation" | "confidence"> | null {
  const text = answer.replace(/\r\n/g, "\n");
  const marker = /^[ \t]*RESOLUTION:[ \t]*\n?/im.exec(text);
  if (!marker) return null;
  const head = text.slice(0, marker.index);
  let body = text.slice(marker.index + marker[0].length);
  const fenced = /^[ \t]*```[^\n]*\n([\s\S]*?)(?:\n)?[ \t]*```[ \t]*(?:\n[\s\S]*)?$/.exec(body);
  if (fenced) body = fenced[1];
  else body = body.replace(/\s+$/, "");
  if (/^(<<<<<<<|=======|>>>>>>>)( |$)/m.test(body)) return null;
  const level = /^[ \t]*CONFIDENCE:[ \t]*([a-z]+)/im.exec(head)?.[1].toLowerCase();
  const explanation = /^[ \t]*EXPLANATION:[ \t]*([\s\S]*)$/im.exec(head)?.[1].trim() ?? "";
  return {
    resolution: body && !body.endsWith("\n") ? `${body}\n` : body,
    explanation: explanation.replace(/\s*\n\s*/g, " "),
    confidence: level === "high" || level === "medium" ? level : "low",
  };
}

/** Asks the AI assistant how to resolve one conflict of a file. The answer is a
 *  suggestion only: nothing is written. */
export async function suggestResolution(inputPath: string, relative: string, request: SuggestionRequest): Promise<ConflictSuggestion> {
  const size = request.current.length + request.incoming.length + (request.base?.length ?? 0);
  if (size > SUGGESTION_LIMIT) throw invalidError("This conflict is too large for a suggestion: resolve it by hand, or pick lines.");
  const part = (title: string, text: string | null | undefined) => (text === null || text === undefined ? "" : `${title}:\n\`\`\`\n${text.replace(/\n$/, "")}\n\`\`\`\n\n`);
  const prompt = `File: ${relative.slice(0, 300)}\n\n`
    + part("BEFORE", request.before?.slice(-3000))
    + part("BASE", request.base)
    + part(`YOURS (${(request.currentLabel || "current").slice(0, 120)})`, request.current)
    + part(`THEIRS (${(request.incomingLabel || "incoming").slice(0, 120)})`, request.incoming)
    + part("AFTER", request.after?.slice(0, 3000));
  let answer;
  let whyNot = "";
  try {
    // Room for the lines of both sides, and for a model that thinks before it answers.
    answer = await aiComplete({ system: SUGGESTION_SYSTEM, prompt, maxTokens: Math.min(6000, 2500 + Math.ceil((request.current.length + request.incoming.length) / 3)), timeoutMs: 180_000, why: (reason) => { whyNot = reason; } });
  } catch (error) {
    if (error instanceof AiUnavailableError) throw new AppError("command", error.message);
    throw error;
  }
  if (!answer) throw new AppError("command", whyNot ? `The AI assistant gave no suggestion: ${whyNot}` : "The AI assistant is off. Turn it on in Settings → AI assistant to get suggestions.");
  const parsed = parseSuggestion(answer.text);
  if (!parsed) throw new AppError("command", "The assistant's answer had no usable resolution in it. Try again, or resolve this one by hand.");
  // Lines without a final newline when neither side has one (the end of a file without it).
  if (!request.current.endsWith("\n") && !request.incoming.endsWith("\n")) parsed.resolution = parsed.resolution.replace(/\n$/, "");
  return { ...parsed, source: answer.source, model: answer.model };
}
