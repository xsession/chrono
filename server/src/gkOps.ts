// GitKraken-parity operations: Undo/Redo journal, Pull/Push modes, amend,
// discard, branch/remote/tag actions and stash details.
//
// Undo/Redo works like GitKraken's: every mutating action performed through
// Chrono snapshots `refs/heads/*` + HEAD before and after. Undo restores the
// "before" snapshot (recreating deleted branches, removing created ones,
// switching back and resetting the moved branch), Redo re-applies "after".
// Commits are undone with a soft reset (changes stay staged); everything
// else uses `reset --keep`, which refuses to throw away local edits.

import fs from "node:fs/promises";
import path from "node:path";
import { AppError, invalidError } from "./lib/errors.ts";
import { workspacesFile } from "./workspaces.ts";
import { commitSubmodules, submodulesOf } from "./nestedCommit.ts";
import { appendStream, finishStream, runGitStreaming } from "./lib/streams.ts";
import { isPermissionDenied, pushToFork } from "./forkPush.ts";
import { diffRevisions, type RevisionDiff } from "./repo.ts";
import { aroundSubmoduleUpdate, attachDetachedSubmodules, detachedPlan, fixDetached, initializedSubmodules, keepDetachedWork, pushFailureHint, submoduleBulk, unpublishedDetached } from "./submodules.ts";

/** Run with live output when a stream id is supplied; throws like `checked`. */
async function streamed(root: string, args: string[], streamId: string | null | undefined): Promise<CommandResult> {
  if (!streamId) return checked(root, args);
  const out = await runGitStreaming(root, args, streamId);
  finishStream(streamId, out.code);
  if (out.code !== 0) throw new AppError("command", `git ${args.join(" ")}: ${gitErrorText(out.stderr) || `exit code ${out.code}`}`);
  return { stdout: out.stdout, stderr: out.stderr, exitCode: 0 };
}
import {
  worktreeStatus,
  parseNumstat,
  checked,
  checkedStdout,
  hasGitmodules,
  hasHead,
  repositoryRoot,
  runGit,
  gitErrorText,
  type CommandResult, HISTORY_ALL_REFS } from "./lib/git.ts";

// ---------------------------------------------------------------------------
// Ref snapshots + journal
// ---------------------------------------------------------------------------

interface RefSnapshot {
  heads: Record<string, string>;
  headRef: string | null; // "refs/heads/x" or null when detached
  headSha: string | null;
}

export interface JournalEntry {
  id: number;
  label: string;
  at: string;
  mode: "soft" | "keep";
  before: RefSnapshot;
  after: RefSnapshot;
}

interface Journal {
  undo: JournalEntry[];
  redo: JournalEntry[];
}

const journals = new Map<string, Journal>();
let nextEntryId = 1;
const MAX_JOURNAL = 50;
let loaded: Promise<void> | null = null;
let saveChain: Promise<void> = Promise.resolve();

// The journal survives server restarts: it lives next to workspaces.json.
function journalFile(): string {
  return path.join(path.dirname(workspacesFile()), "undo-journal.json");
}

function ensureLoaded(): Promise<void> {
  loaded ??= (async () => {
    try {
      const parsed = JSON.parse(await fs.readFile(journalFile(), "utf8")) as Record<string, Journal>;
      for (const [root, journal] of Object.entries(parsed)) {
        if (!journal || !Array.isArray(journal.undo) || !Array.isArray(journal.redo)) continue;
        journals.set(root, { undo: journal.undo, redo: journal.redo });
        for (const entry of [...journal.undo, ...journal.redo]) nextEntryId = Math.max(nextEntryId, (entry.id ?? 0) + 1);
      }
    } catch {
      // missing or unreadable journal: start empty
    }
  })();
  return loaded;
}

function persist(): Promise<void> {
  saveChain = saveChain.then(async () => {
    const file = journalFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(Object.fromEntries(journals)));
    await fs.rename(temporary, file);
  }).catch(() => undefined);
  return saveChain;
}

async function journalFor(root: string): Promise<Journal> {
  await ensureLoaded();
  let journal = journals.get(root);
  if (!journal) { journal = { undo: [], redo: [] }; journals.set(root, journal); }
  return journal;
}

async function snapshot(root: string): Promise<RefSnapshot> {
  const [refs, symbolic, head] = await Promise.all([
    runGit(root, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads"]),
    runGit(root, ["symbolic-ref", "-q", "HEAD"]),
    runGit(root, ["rev-parse", "-q", "--verify", "HEAD"]),
  ]);
  const heads: Record<string, string> = {};
  for (const line of refs.stdout.split(/\r?\n/)) {
    const [name, sha] = line.split("\0");
    if (name && sha) heads[name] = sha;
  }
  return {
    heads,
    headRef: symbolic.code === 0 ? symbolic.stdout.trim() : null,
    headSha: head.code === 0 ? head.stdout.trim() : null,
  };
}

function sameSnapshot(a: RefSnapshot, b: RefSnapshot): boolean {
  if (a.headRef !== b.headRef || a.headSha !== b.headSha) return false;
  const keys = new Set([...Object.keys(a.heads), ...Object.keys(b.heads)]);
  for (const key of keys) if (a.heads[key] !== b.heads[key]) return false;
  return true;
}

/** Run a mutating operation and journal its ref effect for Undo/Redo. */
export async function journaled<T>(inputPath: string, label: string, mode: "soft" | "keep", run: () => Promise<T>): Promise<T> {
  let root: string;
  try { root = await repositoryRoot(inputPath); } catch { return run(); }
  const before = await snapshot(root);
  const result = await run();
  try {
    const after = await snapshot(root);
    if (!sameSnapshot(before, after)) {
      const journal = await journalFor(root);
      journal.undo.push({ id: nextEntryId++, label, at: new Date().toISOString(), mode, before, after });
      if (journal.undo.length > MAX_JOURNAL) journal.undo.shift();
      journal.redo = [];
      await persist();
    }
  } catch {
    // journaling is best-effort; never fail the operation itself
  }
  return result;
}

const short = (ref: string) => ref.replace(/^refs\/heads\//, "");

async function applySnapshot(root: string, from: RefSnapshot, to: RefSnapshot, mode: "soft" | "keep"): Promise<string[]> {
  const steps: string[] = [];
  const current = await snapshot(root);
  if (!sameSnapshot(current, from)) {
    throw new AppError("invalid", "the repository changed outside Chrono since this action — undo/redo is no longer safe");
  }
  // 1. Recreate branches that exist in the target but not now (except HEAD's, handled below).
  for (const [ref, sha] of Object.entries(to.heads)) {
    if (!(ref in from.heads)) {
      await checked(root, ["update-ref", ref, sha, ""]);
      steps.push(`restored ${short(ref)}`);
    }
  }
  // 2. Move HEAD: switch branch / reset the checked-out branch.
  if (to.headRef !== from.headRef) {
    if (to.headRef) await checked(root, ["switch", short(to.headRef)]);
    else if (to.headSha) await checked(root, ["switch", "--detach", to.headSha]);
    steps.push(`checked out ${to.headRef ? short(to.headRef) : to.headSha?.slice(0, 8)}`);
  }
  const headNow = to.headRef;
  const targetSha = headNow ? to.heads[headNow] : to.headSha;
  const shaNow = (await runGit(root, ["rev-parse", "-q", "--verify", "HEAD"])).stdout.trim();
  if (targetSha && shaNow && shaNow !== targetSha) {
    await checked(root, ["reset", mode === "soft" ? "--soft" : "--keep", targetSha]);
    steps.push(`reset ${headNow ? short(headNow) : "HEAD"} to ${targetSha.slice(0, 8)}`);
  }
  // 3. Remove branches created by the action, move other branches back.
  for (const [ref, sha] of Object.entries(from.heads)) {
    if (!(ref in to.heads)) {
      await checked(root, ["update-ref", "-d", ref, sha]);
      steps.push(`removed ${short(ref)}`);
    } else if (to.heads[ref] !== sha && ref !== headNow) {
      await checked(root, ["update-ref", ref, to.heads[ref], sha]);
      steps.push(`moved ${short(ref)} to ${to.heads[ref].slice(0, 8)}`);
    }
  }
  return steps;
}

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  history: Array<{ id: number; label: string; at: string }>;
}

export async function undoState(inputPath: string): Promise<UndoState> {
  const root = await repositoryRoot(inputPath);
  const journal = await journalFor(root);
  const top = journal.undo[journal.undo.length - 1];
  const redoTop = journal.redo[journal.redo.length - 1];
  return {
    canUndo: Boolean(top),
    canRedo: Boolean(redoTop),
    undoLabel: top?.label ?? null,
    redoLabel: redoTop?.label ?? null,
    history: journal.undo.slice().reverse().map(({ id, label, at }) => ({ id, label, at })),
  };
}

export async function undo(inputPath: string): Promise<string> {
  const root = await repositoryRoot(inputPath);
  const journal = await journalFor(root);
  const entry = journal.undo[journal.undo.length - 1];
  if (!entry) throw invalidError("nothing to undo");
  const steps = await applySnapshot(root, entry.after, entry.before, entry.mode);
  journal.undo.pop();
  journal.redo.push(entry);
  await persist();
  return `Undid “${entry.label}”${steps.length ? `: ${steps.join(", ")}` : ""}`;
}

export async function redo(inputPath: string): Promise<string> {
  const root = await repositoryRoot(inputPath);
  const journal = await journalFor(root);
  const entry = journal.redo[journal.redo.length - 1];
  if (!entry) throw invalidError("nothing to redo");
  const steps = await applySnapshot(root, entry.before, entry.after, entry.mode);
  journal.redo.pop();
  journal.undo.push(entry);
  await persist();
  return `Redid “${entry.label}”${steps.length ? `: ${steps.join(", ")}` : ""}`;
}

// ---------------------------------------------------------------------------
// Pull / Push modes (GitKraken toolbar dropdowns)
// ---------------------------------------------------------------------------

export type PullMode = "fetch" | "ff" | "ff-only" | "rebase" | "keep-submodules";

async function withGitOutput(
  root: string,
  streamId: string | null | undefined,
  run: (step: (args: string[]) => Promise<void>) => Promise<void>,
): Promise<CommandResult> {
  let stdout = "";
  let stderr = "";
  let exitCode = 1;
  try {
    await run(async (args) => {
      if (!streamId) {
        const out = await checked(root, args);
        stdout += out.stdout;
        stderr += out.stderr;
        return;
      }
      const out = await runGitStreaming(root, args, streamId);
      if (out.code !== 0) {
        exitCode = out.code;
        throw new AppError("command", `git ${args.join(" ")}: ${gitErrorText(out.stderr) || `exit code ${out.code}`}`);
      }
      stdout += out.stdout;
      stderr += out.stderr;
    });
    exitCode = 0;
    return { stdout, stderr, exitCode };
  } finally {
    if (streamId) finishStream(streamId, exitCode);
  }
}

function streamedSteps(root: string, steps: string[][], streamId: string | null | undefined): Promise<CommandResult> {
  return withGitOutput(root, streamId, async (step) => {
    for (const args of steps) await step(args);
  });
}

const GITLINK_MODE = "160000";

async function changedGitlinks(root: string, revisions: string[]) {
  const raw = await checkedStdout(root, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", ...revisions, "--"]);
  const records = raw.split("\0");
  const links = new Map<string, { before: string; after: string; newMode: string }>();
  for (let i = 0; i + 1 < records.length; i += 2) {
    const [oldMode, newMode, before, after] = records[i].slice(1).split(" ");
    if (oldMode === GITLINK_MODE) links.set(records[i + 1], { before, after, newMode });
  }
  return links;
}

const pullsKeepingSubmodules = new Set<string>();

async function pullKeepingSubmodules(inputPath: string, streamId: string | null): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  return withGitOutput(root, streamId, async (step) => {
    if (pullsKeepingSubmodules.has(root)) throw invalidError("A pull keeping local submodules is already running for this checkout.");
    pullsKeepingSubmodules.add(root);
    try {
      const progress = streamId ? ["--progress"] : [];
      await step(["fetch", "--no-recurse-submodules", ...progress]);
      const fetchHead = (await checkedStdout(root, ["rev-parse", "--git-path", "FETCH_HEAD"])).trim();
      const targets = (await fs.readFile(path.resolve(root, fetchHead), "utf8"))
        .split("\n").map((line) => /^([0-9a-f]{40,64})\t\t/.exec(line)?.[1]).filter(Boolean);
      if (targets.length !== 1) throw invalidError("Pull requires one upstream branch. Check the current branch's upstream in Chrono.");
      const target = targets[0]!;
      const head = (await checkedStdout(root, ["rev-parse", "--verify", "HEAD"])).trim();
      const merge = ["-c", "submodule.recurse=false", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", ...progress, target];
      if (head === target || (await runGit(root, ["merge-base", "--is-ancestor", head, target])).code !== 0) {
        await step(merge);
        return;
      }

      const [incoming, staged, initialized] = await Promise.all([
        changedGitlinks(root, [head, target]),
        changedGitlinks(root, ["--cached", head]),
        submodulesOf(root),
      ]);
      const checkouts = new Set(initialized);
      const removed = [...incoming].filter(([file, change]) => change.newMode !== GITLINK_MODE && (checkouts.has(file) || staged.has(file)));
      if (removed.length) {
        throw invalidError(`The incoming commit removes or replaces submodules with local checkouts or staged changes: ${removed.map(([file]) => file).join(", ")}`);
      }

      // Temporarily use HEAD's pointers only where a staged gitlink would
      // block the fast-forward. Neither the worktrees nor their indexes move.
      const pins = [...staged].filter(([file, change]) => incoming.has(file) && change.newMode === GITLINK_MODE);
      const setPins = (which: "before" | "after") => checked(root, [
        "update-index", ...pins.flatMap(([file, change]) => ["--cacheinfo", `${GITLINK_MODE},${change[which]},${file}`]),
      ]);
      if (pins.length) await setPins("before");
      try {
        await step(merge);
      } finally {
        if (pins.length) {
          try {
            await setPins("after");
          } catch (error) {
            const saved = pins.map(([file, change]) => `${file} at ${change.after}`).join(", ");
            throw new AppError("command", `Could not restore the staged submodule pointers (${saved}). ${(error as Error).message}`);
          }
        }
      }
    } finally {
      pullsKeepingSubmodules.delete(root);
    }
  });
}

/** Pull (or fetch). With `recurseSubmodules`, submodules are fetched too and,
 *  after the merge, every submodule is initialized and checked out at the
 *  commit the superproject now records, all the way down. */
export async function pull(inputPath: string, mode: PullMode, streamId: string | null = null, recurseSubmodules = false): Promise<CommandResult> {
  if (mode === "keep-submodules") return pullKeepingSubmodules(inputPath, streamId);
  const progress = streamId ? ["--progress"] : [];
  // Not `git pull --recurse-submodules`: with a rebase it refuses outright
  // when a submodule has commits its parent does not record yet ("cannot
  // rebase with locally recorded submodule modifications"), and it moves the
  // submodules itself. The parent is pulled alone (git still fetches the
  // submodule commits it needs, on demand); the update step below then
  // checks them out, and aroundSubmoduleUpdate puts the branches back.
  const recurse: string[] = [];
  const update = ["submodule", "update", "--init", "--recursive", ...progress];
  let args: string[];
  switch (mode) {
    case "fetch": args = ["fetch", "--all", "--prune", "--tags", ...(recurseSubmodules ? ["--recurse-submodules=yes"] : []), ...progress]; break;
    case "ff": args = ["pull", "--no-rebase", "--ff", ...recurse, ...progress]; break;
    case "ff-only": args = ["pull", "--ff-only", ...recurse, ...progress]; break;
    case "rebase": args = ["pull", "--rebase", "--autostash", ...recurse, ...progress]; break;
    default: throw invalidError("pull mode must be fetch, ff, ff-only or rebase");
  }
  if (!recurseSubmodules || mode === "fetch") return streamed(inputPath, args, streamId);
  // `submodule update` detaches every submodule it moves: commits on a
  // detached HEAD that nothing else holds are kept on a branch first, and
  // afterwards checkouts sitting on a branch tip go back on that branch.
  const log = streamId ? (text: string) => appendStream(streamId, `${text}\n`) : undefined;
  return aroundSubmoduleUpdate(inputPath, [], true, () => streamedSteps(inputPath, [args, update], streamId), log);
}

/** Initializes and updates every submodule recursively (`git submodule update
 *  --init --recursive`), or moves each to its tracked branch tip with `remote`. */
export async function updateSubmodules(inputPath: string, options: { remote?: boolean; streamId?: string | null } = {}): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  const progress = options.streamId ? ["--progress"] : [];
  return aroundSubmoduleUpdate(root, [], Boolean(options.remote), () => streamedSteps(root, [
    ["submodule", "sync", "--recursive"],
    ["submodule", "update", "--init", "--recursive", ...(options.remote ? ["--remote"] : []), ...progress],
  ], options.streamId), options.streamId ? (text: string) => appendStream(options.streamId!, `${text}\n`) : undefined);
}

export interface PushOptions {
  remote?: string | null;
  branch?: string | null;
  force?: boolean;
  setUpstream?: boolean;
  tags?: boolean;
  /** Push commits of submodules the pushed commits point to first (on-demand). */
  recurseSubmodules?: boolean;
  /** With `remote`: push this branch there from now on (branch.<name>.pushRemote);
   *  the remote it pulls from clears that again. */
  remember?: boolean;
  streamId?: string | null;
}

export interface PushTarget {
  branch: string | null;
  /** what the branch pulls from, e.g. "origin/main" */
  upstream: string | null;
  /** where Push sends it now (a remote name) */
  pushTo: string | null;
  remotes: Array<{ name: string; url: string }>;
}

/** The remotes this branch can be pushed to, and which one Push uses now. */
export async function pushTarget(inputPath: string): Promise<PushTarget> {
  const root = await repositoryRoot(inputPath);
  const branch = (await runGit(root, ["branch", "--show-current"])).stdout.trim() || null;
  const names = (await runGit(root, ["remote"])).stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const remotes = await Promise.all(names.map(async (name) => ({ name, url: (await runGit(root, ["remote", "get-url", "--push", name])).stdout.trim() })));
  if (!branch) return { branch, upstream: null, pushTo: null, remotes };
  const upstream = await runGit(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  const upstreamName = upstream.code === 0 ? upstream.stdout.trim() : null;
  const pushRemote = (await runGit(root, ["config", "--get", `branch.${branch}.pushRemote`])).stdout.trim() || (await runGit(root, ["config", "--get", "remote.pushDefault"])).stdout.trim();
  const upstreamRemote = upstreamName ? names.filter((name) => upstreamName.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0] ?? null : null;
  const pushTo = pushRemote || upstreamRemote || (names.includes("origin") ? "origin" : names[0] ?? null);
  return { branch, upstream: upstreamName, pushTo, remotes };
}

function safeName(value: string, what: string): string {
  const name = value.trim();
  if (!name || name.startsWith("-") || name.includes("\0") || /\s/.test(name) || name.includes("..")) throw invalidError(`invalid ${what}`);
  return name;
}

/** What a plain `git push` does with submodules here: push.recurseSubmodules,
 *  else submodule.recurse=true, which git reads as on-demand. */
export async function configuredPushRecurse(root: string): Promise<"no" | "check" | "on-demand" | "only"> {
  const push = (await runGit(root, ["config", "--get", "push.recurseSubmodules"])).stdout.trim().toLowerCase();
  if (push === "on-demand" || push === "only" || push === "check") return push;
  if (push) return "no";
  return (await runGit(root, ["config", "--bool", "--get", "submodule.recurse"])).stdout.trim() === "true" ? "on-demand" : "no";
}

/** For pushes that never involve submodules (tags, deletions): with
 *  push.recurseSubmodules=on-demand configured, git would hand their refspec
 *  to every submodule too and fail like issue #21. */
export const NO_SUBMODULE_PUSH = "--recurse-submodules=no";

export async function push(inputPath: string, options: PushOptions): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  const branch = options.branch ? safeName(options.branch, "branch") : (await checkedStdout(root, ["branch", "--show-current"])).trim();
  if (!branch) throw invalidError("HEAD is detached — choose a branch to push");
  let remote = options.remote ? safeName(options.remote, "remote") : "";
  const upstream = await runGit(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  const hasUpstream = upstream.code === 0;
  if (remote && options.remember) {
    if ((await runGit(root, ["remote", "get-url", remote])).code !== 0) throw invalidError(`there is no remote named ${remote}`);
    // The remote the branch pulls from needs no pushRemote: clear it.
    if (hasUpstream && upstream.stdout.trim().startsWith(`${remote}/`)) await runGit(root, ["config", "--unset", `branch.${branch}.pushRemote`]);
    else await checked(root, ["config", `branch.${branch}.pushRemote`, remote]);
  }
  // A branch that pushes somewhere else than it pulls from (your fork, set by
  // forkPush.ts or by hand) pushes there, to a branch of its own name.
  const pushRemote = options.remote ? "" : (await runGit(root, ["config", "--get", `branch.${branch}.pushRemote`])).stdout.trim() || (await runGit(root, ["config", "--get", "remote.pushDefault"])).stdout.trim();
  if (pushRemote) remote = pushRemote;
  if (!remote) {
    if (hasUpstream) remote = upstream.stdout.trim().split("/")[0];
    else {
      const remotes = (await checkedStdout(root, ["remote"])).split(/\r?\n/).filter(Boolean);
      if (!remotes.length) throw invalidError("this repository has no remotes — add one first");
      remote = remotes.includes("origin") ? "origin" : remotes[0];
    }
  }
  // A configured push.recurseSubmodules=on-demand (or submodule.recurse)
  // gets the same safe handling as Push with submodules (issue #21).
  // A repository without submodules has nothing for those steps to do.
  const recurse = hasGitmodules(root) && (options.recurseSubmodules === true || ["on-demand", "only"].includes(await configuredPushRecurse(root)));
  const args = ["push"];
  if (options.force) args.push("--force-with-lease");
  if (options.setUpstream || (!hasUpstream && !pushRemote)) args.push("--set-upstream");
  if (options.tags) args.push("--follow-tags");
  // git push --recurse-submodules=on-demand hands this refspec to every
  // submodule, which fails where the submodule has no such branch (issue
  // #21). So the submodules are pushed first, each to its own upstream, and
  // git only checks that the commits the parent points to are on a remote.
  if (recurse) args.push("--recurse-submodules=check"); // otherwise the user's own setting (no or check) applies
  if (options.streamId) args.push("--progress");
  const target = hasUpstream && !options.remote && !pushRemote ? upstream.stdout.trim().slice(remote.length + 1) : branch;
  args.push(remote, `refs/heads/${branch}:refs/heads/${target}`);
  // Nothing new for the remote: say so without connecting. A repository you
  // cannot write to (a submodule's upstream opened in its own tab) answers 403
  // even to an empty push, because the server checks access first.
  const nothingToPush = async (): Promise<CommandResult | null> => {
    if (options.force || options.tags) return null;
    const ref = `refs/remotes/${remote}/${target}`;
    if ((await runGit(root, ["rev-parse", "-q", "--verify", ref])).code !== 0) return null;
    const ahead = Number((await runGit(root, ["rev-list", "--count", `${ref}..refs/heads/${branch}`])).stdout.trim()) || 0;
    if (ahead) return null;
    if (!hasUpstream && !pushRemote) await runGit(root, ["branch", "--set-upstream-to", `${remote}/${target}`, branch]);
    const text = `Nothing to push: ${branch} has no commits that ${remote}/${target} lacks.${hasUpstream ? "" : ` (${branch} now tracks ${remote}/${target}.)`}\n`;
    if (options.streamId) { appendStream(options.streamId, text); finishStream(options.streamId, 0); }
    return { stdout: text, stderr: "", exitCode: 0 };
  };
  if (!recurse) return (await nothingToPush()) ?? pushWithHints(root, args, options.streamId, options.force ? undefined : { branch, remote });
  const log = (text: string) => { if (options.streamId) appendStream(options.streamId, `${text}\n`); };
  let failed: Array<{ path: string; message: string }> = [];
  try {
    // Detached submodules sitting on a branch tip go on that branch first, so
    // they are pushed with it instead of skipped (or blocking the push).
    log("Looking for submodules on a detached HEAD…");
    const attached = await attachDetachedSubmodules(root).catch(() => [] as string[]);
    if (attached.length) {
      log(`Put ${attached.length} detached submodule(s) on their branch`);
      for (const line of attached) log(`  ${line}`);
    }
    // The rest: the safe fixes of Fix detached HEADs (switch to, create or
    // fast-forward a branch; nothing is checked out differently), so their
    // commits are pushed with a branch instead of blocking the push.
    const plan = (await detachedPlan(root).catch(() => [])).filter((item) => item.recommended && ["switch", "create", "fast_forward"].includes(item.action));
    if (plan.length) {
      log(`Putting ${plan.length} more detached submodule(s) on a branch`);
      for (const result of await fixDetached(root, plan).catch(() => [])) log(`  ${result.path}: ${result.status === "ok" ? "" : `${result.status}, `}${result.message}`);
    }
    const stranded = await unpublishedDetached(root);
    if (stranded.length) throw new AppError("command", `${stranded.join(", ")} ${stranded.length === 1 ? "has" : "have"} a detached commit that is on no remote and no branch Chrono could safely use; the parent would point at a commit nobody can fetch. Open Submodules → Fix detached HEADs to put ${stranded.length === 1 ? "it" : "them"} on a branch, then push again. Nothing was pushed.`);
    const paths = await initializedSubmodules(root);
    if (paths.length) {
      log(`Pushing ${paths.length} submodule(s), nested ones first`);
      const started = Date.now();
      const results = await submoduleBulk(root, "push", paths, (result, done, total) => {
        log(`[${done}/${total}] ${result.path}: ${result.status === "ok" ? "" : `${result.status}, `}${result.message}`);
      });
      const count = (status: string) => results.filter((result) => result.status === status).length;
      log(`Submodules done in ${((Date.now() - started) / 1000).toFixed(1)} s: ${count("ok")} pushed, ${count("skipped")} had nothing to push, ${count("failed")} failed`);
      failed = results.filter((result) => result.status === "failed");
    }
    log("Pushing the parent…");
  } catch (error) {
    if (options.streamId) { log(String((error as Error).message ?? error)); finishStream(options.streamId, 1); }
    throw error;
  }
  // A submodule that could not be pushed does not stop the parent by itself:
  // --recurse-submodules=check refuses only if the parent points at a commit
  // no remote has. Either way the failures are reported.
  const notPushed = failed.length ? `Not pushed: ${failed.map((result) => `${result.path} (${result.message})`).join("; ")}` : "";
  if (notPushed) log(notPushed);
  try {
    const result = (await nothingToPush()) ?? await pushWithHints(root, args, options.streamId, options.force ? undefined : { branch, remote });
    return notPushed ? { ...result, stdout: `${result.stdout.replace(/\s+$/, "")}${result.stdout.trim() ? "\n" : ""}${notPushed}\n` } : result;
  } catch (error) {
    const message = String((error as Error).message);
    // git refused the parent because it points at submodule commits on no
    // remote: when those submodules are the ones whose push just failed, say
    // so instead of the generic "attach to a branch" hint.
    const blocked = /can\s*not be found on any remote/i.test(message) ? failed.filter((result) => message.includes(result.path)) : [];
    if (blocked.length) {
      const names = blocked.map((result) => result.path).join(", ");
      throw new AppError("command", `The parent was not pushed: it points at commits of ${names} that are on no remote, because ${blocked.length === 1 ? "that submodule's" : "their"} push failed — ${blocked.map((result) => `${result.path}: ${result.message}`).join("; ")}. Fix ${blocked.length === 1 ? "it" : "them"} first (for a rejected push: Pull in the submodule, then Push again).`);
    }
    if (notPushed) throw new AppError("command", `${message}. ${notPushed}`);
    throw error;
  }
}

export { pushFailureHint } from "./submodules.ts";

async function pushWithHints(root: string, args: string[], streamId: string | null | undefined, fork?: { branch: string; remote: string }): Promise<CommandResult> {
  // A push this account may not make (403): push to your fork instead (forkPush.ts).
  if (fork) {
    const out = streamId ? await runGitStreaming(root, args, streamId) : await runGit(root, args);
    if (out.code === 0) {
      if (streamId) finishStream(streamId, 0);
      return { stdout: out.stdout, stderr: out.stderr, exitCode: 0 };
    }
    if (isPermissionDenied(out.stderr)) {
      if (streamId) appendStream(streamId, `Looking for your fork of the repository behind ${fork.remote}…\n`);
      const result = await pushToFork(root, fork.branch, fork.remote);
      if (streamId) { appendStream(streamId, `${result.message}\n`); finishStream(streamId, result.ok ? 0 : 1); }
      if (result.ok) return { stdout: `${result.message}\n`, stderr: "", exitCode: 0 };
      throw new AppError("command", result.message);
    }
    if (streamId) finishStream(streamId, out.code);
    const message = `git ${args.join(" ")}: ${gitErrorText(out.stderr) || `exit code ${out.code}`}`;
    const hint = pushFailureHint(message);
    throw new AppError("command", hint ? `${message} — ${hint}` : message);
  }
  try {
    return await streamed(root, args, streamId);
  } catch (error) {
    const message = String((error as Error).message);
    const hint = pushFailureHint(message);
    if (hint) throw new AppError("command", `${message} — ${hint}`);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Commit (amend / sign-off) and WIP helpers
// ---------------------------------------------------------------------------

export interface CommitOptions {
  message: string;
  amend?: boolean;
  signoff?: boolean;
  allowEmpty?: boolean;
  noVerify?: boolean;
}

export async function commit(inputPath: string, options: CommitOptions): Promise<string> {
  const message = options.message.trim();
  if (!message && !options.amend) throw invalidError("commit message is empty");
  const args = ["commit"];
  if (options.amend) args.push("--amend");
  if (options.signoff) args.push("--signoff");
  if (options.allowEmpty) args.push("--allow-empty");
  if (options.noVerify) args.push("--no-verify");
  if (message) args.push("-m", message); else args.push("--no-edit");
  // Submodules with staged changes are committed first (nestedCommit.ts).
  const root = await repositoryRoot(inputPath);
  await commitSubmodules(root, { message: message || (await checkedStdout(root, ["log", "-1", "--format=%B"])).trim(), signoff: options.signoff, noVerify: options.noVerify });
  await checked(inputPath, args);
  return (await checkedStdout(inputPath, ["rev-parse", "HEAD"])).trim();
}

export async function lastCommitMessage(inputPath: string): Promise<string> {
  const root = await repositoryRoot(inputPath);
  if (!(await hasHead(root))) return "";
  return (await checkedStdout(root, ["log", "-1", "--format=%B"])).replace(/\s+$/, "");
}

/** Discard working-tree changes (GitKraken "Discard changes"): tracked files
 *  are restored from HEAD, untracked files are removed. */
/** Puts submodules back to what `root` records for them: tracked changes and
 *  untracked files inside (nested submodules too) are discarded and the
 *  recorded commit is checked out. `git restore` and `git reset` in the parent
 *  never reach into a submodule, so without this "Discard" on a submodule
 *  row changed nothing. Commits on a detached HEAD that nothing else holds
 *  are kept on a branch first; commits on a branch stay on that branch. */
async function resetSubmodules(root: string, subs: string[]): Promise<string[]> {
  if (!subs.length) return [];
  const notes = await keepDetachedWork(root, subs, false).catch(() => [] as string[]);
  const wipe = "git reset --hard -q && git clean -fd -q";
  for (const sub of subs) {
    const dir = path.join(root, sub);
    if (await hasHead(dir)) await checked(dir, ["reset", "--hard", "-q"]);
    await checked(dir, ["clean", "-fd", "-q"]);
    await runGit(dir, ["submodule", "foreach", "--recursive", wipe]);
  }
  await checked(root, ["submodule", "update", "--force", "--recursive", "--", ...subs]);
  notes.push(...await attachDetachedSubmodules(root, subs).catch(() => [] as string[]));
  return notes;
}

/** `submodules` (discard all only): also reset the changed submodules. A
 *  submodule named in `files` is always reset: that is what was asked. */
export async function discard(inputPath: string, files: string[] | null, options: { submodules?: boolean } = {}): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  const headExists = await hasHead(root);
  const checkouts = new Set(await submodulesOf(root));
  if (files === null) {
    const changed = options.submodules
      ? ((await worktreeStatus(root))?.entries ?? []).filter((entry) => entry.submodule && checkouts.has(entry.path)).map((entry) => entry.path)
      : [];
    const results: CommandResult[] = [];
    if (headExists) results.push(await checked(root, ["reset", "--hard", "HEAD"]));
    results.push(await checked(root, ["clean", "-fd"]));
    const notes = await resetSubmodules(root, changed);
    return { stdout: [...results.map((r) => r.stdout), ...notes].join("\n"), stderr: "", exitCode: 0 };
  }
  if (!files.length) throw invalidError("no files to discard");
  for (const file of files) if (!file || file.startsWith("-") || file.includes("\0") || /(^|\/)\.\.(\/|$)/.test(file)) throw invalidError("invalid path");
  const status = await checkedStdout(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...files.map((file) => `:(literal)${file}`)]);
  const untracked: string[] = [];
  const added: string[] = [];
  const tracked: string[] = [];
  const entries = status.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const file = entry.slice(3);
    if (entry.startsWith("??")) untracked.push(file);
    else if (entry[0] === "A") added.push(file);
    else tracked.push(file);
    if (entry[0] === "R" || entry[0] === "C") { tracked.push(entries[i + 1]); i += 1; }
  }
  const out: string[] = [];
  if (tracked.length && headExists) out.push((await checked(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked.map((f) => `:(literal)${f}`)])).stdout);
  if (added.length) out.push((await checked(root, ["rm", "-f", "--quiet", "--", ...added.map((f) => `:(literal)${f}`)])).stdout);
  if (untracked.length) out.push((await checked(root, ["clean", "-f", "--", ...untracked.map((f) => `:(literal)${f}`)])).stdout);
  // The index pointer is back at HEAD's (restore above); now the checkouts.
  out.push(...await resetSubmodules(root, tracked.filter((file) => checkouts.has(file))));
  return { stdout: out.join("\n"), stderr: "", exitCode: 0 };
}

// ---------------------------------------------------------------------------
// Branch / tag / remote actions (left-panel context menus + drag & drop)
// ---------------------------------------------------------------------------

export type BranchAction =
  | "rename"
  | "set_upstream"
  | "unset_upstream"
  | "push"
  | "delete_remote"
  | "merge_into_current"
  | "rebase_current_onto"
  | "fast_forward"
  | "force_to_commit"
  | "checkout_and_merge"
  | "pull_branch";

export interface BranchActionRequest {
  action: BranchAction;
  branch: string;
  target?: string | null;
  newName?: string | null;
  remote?: string | null;
}

export async function branchAction(inputPath: string, request: BranchActionRequest): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  const branch = safeName(request.branch, "branch");
  const target = request.target ? safeName(request.target, "target") : "";
  const current = (await runGit(root, ["branch", "--show-current"])).stdout.trim();
  switch (request.action) {
    case "rename": {
      const name = safeName(request.newName ?? "", "new branch name");
      return checked(root, ["branch", "-m", branch, name]);
    }
    case "set_upstream":
      if (!target) throw invalidError("choose an upstream branch");
      return checked(root, ["branch", `--set-upstream-to=${target}`, branch]);
    case "unset_upstream":
      return checked(root, ["branch", "--unset-upstream", branch]);
    case "push":
      return push(root, { branch, remote: request.remote ?? null, setUpstream: true });
    case "delete_remote": {
      // branch arrives as "origin/feature"
      const slash = branch.indexOf("/");
      if (slash <= 0) throw invalidError("remote branch must look like remote/name");
      return checked(root, ["push", NO_SUBMODULE_PUSH, branch.slice(0, slash), "--delete", branch.slice(slash + 1)]);
    }
    case "merge_into_current":
      if (branch === current) throw invalidError("cannot merge a branch into itself");
      return checked(root, ["merge", "--no-edit", branch]);
    case "rebase_current_onto":
      if (branch === current) throw invalidError("cannot rebase a branch onto itself");
      return checked(root, ["rebase", branch]);
    case "fast_forward": {
      // Fast-forward `branch` to `target` (default: its upstream) without checkout.
      const to = target || (await checkedStdout(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`])).trim();
      const base = await runGit(root, ["merge-base", "--is-ancestor", branch, to]);
      if (base.code !== 0) throw invalidError(`${branch} cannot be fast-forwarded to ${to}`);
      if (branch === current) return checked(root, ["merge", "--ff-only", to]);
      const sha = (await checkedStdout(root, ["rev-parse", to])).trim();
      return checked(root, ["update-ref", `refs/heads/${branch}`, sha]);
    }
    case "force_to_commit":
      if (!target) throw invalidError("choose a commit");
      if (branch === current) return checked(root, ["reset", "--keep", target]);
      return checked(root, ["branch", "-f", branch, target]);
    case "checkout_and_merge": {
      // drag `branch` onto `target`: checkout target, merge branch.
      if (!target) throw invalidError("choose the branch to merge into");
      await checked(root, ["switch", target]);
      return checked(root, ["merge", "--no-edit", branch]);
    }
    case "pull_branch":
      if (branch !== current) return branchAction(root, { action: "fast_forward", branch });
      return checked(root, ["pull", "--ff-only"]);
    default:
      throw invalidError(`unknown branch action: ${String(request.action)}`);
  }
}

export type TagAction = "push" | "delete_remote" | "push_all" | "force_push" | "force_push_all" | "fetch_force";

/**
 * Tag pushes and fetches.
 * - force_push replaces the tag on the remote. With `expect` (the object id
 *   the remote had when the user confirmed) it uses --force-with-lease, so a
 *   tag someone moved in the meantime is not overwritten; an empty `expect`
 *   means the remote must not have the tag yet.
 * - force_push_all pushes every local tag, replacing remote tags that differ.
 * - fetch_force fetches tags and moves local tags the remote has changed
 *   (plain fetch refuses with "would clobber existing tag").
 */
export async function tagAction(inputPath: string, action: TagAction, name: string, remote: string | null, options: { expect?: string | null } = {}): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  const target = remote ? safeName(remote, "remote") : "origin";
  if (action === "push_all") return checked(root, ["push", NO_SUBMODULE_PUSH, target, "--tags"]);
  if (action === "force_push_all") return checked(root, ["push", NO_SUBMODULE_PUSH, "--force", target, "--tags"]);
  if (action === "fetch_force") return checked(root, ["fetch", target, "--tags", "--force"]);
  const tag = safeName(name, "tag");
  const ref = `refs/tags/${tag}`;
  if (action === "push") return checked(root, ["push", NO_SUBMODULE_PUSH, target, ref]);
  if (action === "delete_remote") return checked(root, ["push", NO_SUBMODULE_PUSH, target, "--delete", ref]);
  if (action === "force_push") {
    const expect = options.expect;
    if (expect === undefined || expect === null) return checked(root, ["push", NO_SUBMODULE_PUSH, target, `+${ref}:${ref}`]);
    if (expect !== "" && !/^[0-9a-f]{40,64}$/.test(expect)) throw invalidError("invalid expected object id");
    return checked(root, ["push", NO_SUBMODULE_PUSH, `--force-with-lease=${ref}:${expect}`, target, `${ref}:${ref}`]);
  }
  throw invalidError("unknown tag action");
}

export interface TagRemoteState {
  remote: string;
  /** Object id of the tag ref on the remote (the tag object for annotated tags), null when absent. */
  remoteId: string | null;
  /** Commit the remote tag points to. */
  remoteCommit: string | null;
  localId: string | null;
  localCommit: string | null;
}

/** The tag on the remote next to the local one, to show before a force push. */
export async function tagRemoteState(inputPath: string, name: string, remote: string | null): Promise<TagRemoteState> {
  const root = await repositoryRoot(inputPath);
  const target = remote ? safeName(remote, "remote") : "origin";
  const tag = safeName(name, "tag");
  const ref = `refs/tags/${tag}`;
  const [listed, localId, localCommit] = await Promise.all([
    checkedStdout(root, ["ls-remote", target, ref, `${ref}^{}`]),
    runGit(root, ["rev-parse", "-q", "--verify", ref]),
    runGit(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]),
  ]);
  let remoteId: string | null = null;
  let peeled: string | null = null;
  for (const line of listed.split("\n")) {
    const [id, refName] = line.trim().split(/\s+/);
    if (refName === ref) remoteId = id;
    if (refName === `${ref}^{}`) peeled = id;
  }
  return {
    remote: target,
    remoteId,
    remoteCommit: peeled ?? remoteId,
    localId: localId.code === 0 ? localId.stdout.trim() : null,
    localCommit: localCommit.code === 0 ? localCommit.stdout.trim() : null,
  };
}

export type RemoteAction = "add" | "remove" | "rename" | "set_url" | "prune" | "fetch";

export async function remoteAction(inputPath: string, action: RemoteAction, name: string, value: string | null): Promise<CommandResult> {
  const root = await repositoryRoot(inputPath);
  const remote = safeName(name, "remote name");
  switch (action) {
    case "add":
      if (!value?.trim() || value.trim().startsWith("-")) throw invalidError("remote URL is required");
      return checked(root, ["remote", "add", remote, value.trim()]);
    case "remove": return checked(root, ["remote", "remove", remote]);
    case "rename": return checked(root, ["remote", "rename", remote, safeName(value ?? "", "new remote name")]);
    case "set_url":
      if (!value?.trim() || value.trim().startsWith("-")) throw invalidError("remote URL is required");
      return checked(root, ["remote", "set-url", remote, value.trim()]);
    case "prune": return checked(root, ["remote", "prune", remote]);
    case "fetch": return checked(root, ["fetch", "--prune", remote]);
    default: throw invalidError("unknown remote action");
  }
}

// ---------------------------------------------------------------------------
// Stash details (files of a stash for the right panel)
// ---------------------------------------------------------------------------

export interface StashFile { path: string; additions: number | null; deletions: number | null; untracked: boolean }

export async function stashFiles(inputPath: string, ref: string): Promise<StashFile[]> {
  if (!/^stash@\{\d+\}$/.test(ref)) throw invalidError("invalid stash ref");
  const tracked = await checkedStdout(inputPath, ["stash", "show", "--numstat", ref]);
  const files: StashFile[] = tracked.split(/\r?\n/).filter(Boolean).map((line) => {
    const [add, del, ...rest] = line.split("\t");
    const binary = add === "-";
    return { path: rest.join("\t"), additions: binary ? null : Number(add), deletions: binary ? null : Number(del), untracked: false };
  });
  const untracked = await runGit(inputPath, ["ls-tree", "-r", "--name-only", `${ref}^3`]);
  if (untracked.code === 0) for (const file of untracked.stdout.split(/\r?\n/).filter(Boolean)) files.push({ path: file, additions: null, deletions: null, untracked: true });
  return files;
}

/** One file of a stash: its stashed changes against the commit it was stashed
 *  from, or (untracked files, kept in the stash's third parent) all of it. */
export async function stashFileDiff(inputPath: string, ref: string, file: string, untracked: boolean): Promise<RevisionDiff> {
  if (!/^stash@\{\d+\}$/.test(ref)) throw invalidError("invalid stash ref");
  const sha = async (revision: string) => (await checkedStdout(inputPath, ["rev-parse", "--verify", "-q", `${revision}^{commit}`])).trim();
  if (untracked) return diffRevisions(inputPath, "4b825dc642cb6eb9a060e54bf8d69288fbee4904", await sha(`${ref}^3`), file);
  return diffRevisions(inputPath, await sha(`${ref}^1`), await sha(ref), file);
}

// ---------------------------------------------------------------------------
// Two-commit comparison (GitKraken: Ctrl+click two commits)
// ---------------------------------------------------------------------------

export interface ComparedFile { path: string; additions: number | null; deletions: number | null; binary: boolean }

export async function diffCommitFiles(inputPath: string, from: string, to: string): Promise<ComparedFile[]> {
  for (const rev of [from, to]) if (!rev.trim() || rev.startsWith("-") || rev.includes("\0")) throw invalidError("invalid revision");
  const output = await checkedStdout(inputPath, ["diff", "--numstat", "--no-renames", from.trim(), to.trim()]);
  return parseNumstat(output);
}

// ---------------------------------------------------------------------------
// Position of a commit in the all-refs date-ordered history (the same order
// as repository_history_page), so the UI can jump to commits outside the
// currently loaded history window.
// ---------------------------------------------------------------------------

export async function commitOffset(inputPath: string, revision: string): Promise<number | null> {
  const rev = revision.trim();
  if (!rev || rev.startsWith("-") || rev.includes("\0")) throw invalidError("invalid revision");
  const sha = (await checkedStdout(inputPath, ["rev-parse", "--verify", `${rev}^{commit}`])).trim();
  const list = await checkedStdout(inputPath, ["rev-list", ...HISTORY_ALL_REFS, "--date-order"]);
  const index = list.split("\n").indexOf(sha);
  return index >= 0 ? index : null;
}
