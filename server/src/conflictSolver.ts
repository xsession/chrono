// Conflict solver: resolves the conflicts that have one provable answer, and
// does the legwork for submodule conflicts, to any depth.
//
// In a superproject nearly every conflict is a submodule pointer both sides
// moved. The rules, for a base B and the two sides X and Y:
//  • X and Y both contain B, and one contains the other: take that one.
//  • both contain B but each has commits of its own: use the commit in the
//    submodule that merges exactly these two if there is one, else merge them
//    inside the submodule. A submodule of that submodule in conflict is solved
//    the same way first (renode → Infrastructure → tlib).
//  • a side does not contain B: it went back, or its history was rewritten.
//    "Newer" is then not the same as "right": left to the user.
// Files: differences in line endings only, and .gitmodules key by key.
//
// Everything is decided on objects first (git merge-tree). Refs, the index and
// checkouts change only once a conflict is solved completely, a checkout only
// when nothing in it can get lost, and nothing is pushed or committed in the
// parent except by `solveAndContinue`, which runs the operation's own continue.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError, invalidError } from "./lib/errors.ts";
import { checked, checkedStdout, gitErrorText, hasGitmodules, repositoryRoot, runGit, runGitRaw } from "./lib/git.ts";
import { parseConflicts, type ConflictEntries, type StageEntry } from "./conflictCenter.ts";
import { controlRepositoryOperation, repositoryOperationState } from "./operationState.ts";
import { guarded } from "./snapshots.ts";
import { aroundSubmoduleUpdate, attachDetachedSubmodules, checkedOutHead } from "./submodules.ts";

export type SolveMethod = "current" | "incoming" | "checked_out" | "existing_merge" | "merge" | "line_endings" | "gitmodules" | "resolved_in_file" | "manual";
export interface SolvedConflict {
  path: string;
  how: SolveMethod;
  /** solved (or, in a plan, would be) */
  solved: boolean;
  reason: string;
  /** A diverged submodule whose files conflict: the merge can be started inside it. */
  canStartMerge?: boolean;
}

type Log = (text: string) => void;
interface Context { dry: boolean; log: Log }
interface Move { dir: string; name: string; commit: string; created: boolean; known: string[] }
type Decision =
  | { commit: string; how: SolveMethod; reason: string; moves: Move[] }
  | { commit: null; pending: string } // a plan that needs the network first
  | { commit: null; manual: string; canStartMerge?: boolean };

const GITLINK = "160000";
const MAX_TEXT = 8 * 1024 * 1024;
const short = (oid: string) => oid.slice(0, 8);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const ok = async (dir: string, args: string[]) => (await runGit(dir, args)).code === 0;
const has = (dir: string, oid: string) => ok(dir, ["cat-file", "-e", `${oid}^{commit}`]);
const contains = (dir: string, newer: string, older: string) => ok(dir, ["merge-base", "--is-ancestor", older, newer]);
const isShallow = async (dir: string) => (await runGit(dir, ["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";

async function scratch<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chrono-solve-"));
  try { return await work(dir); } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}

// ---------------------------------------------------------------------------
// Submodules
// ---------------------------------------------------------------------------

async function mainRemote(dir: string): Promise<string | null> {
  const remotes = (await runGit(dir, ["remote"])).stdout.split("\n").filter(Boolean);
  return remotes.includes("origin") ? "origin" : remotes[0] ?? null;
}

async function fetchCommits(dir: string, wanted: string[]): Promise<void> {
  await runGit(dir, ["fetch", "--all", "--no-recurse-submodules"]);
  const remote = await mainRemote(dir);
  // A commit on no branch can still be asked for by its id.
  for (const oid of wanted) if (remote && !(await has(dir, oid))) await runGit(dir, ["fetch", "--no-recurse-submodules", remote, oid]);
}

/** Which commit the submodule at `dir` should be at. Changes no ref, index or file. */
async function decide(dir: string, name: string, entries: ConflictEntries, context: Context, depth = 0): Promise<Decision> {
  const sides = [entries.current, entries.incoming];
  if (!sides[0] || !sides[1]) return { commit: null, manual: "One side removed this submodule and the other moved it." };
  if (sides.some((side) => side!.mode !== GITLINK) || (entries.base && entries.base.mode !== GITLINK)) return { commit: null, manual: "One side has a submodule here and the other has files." };
  if (depth > 16) return { commit: null, manual: "Submodules are nested too deeply." };
  const [ours, theirs, base] = [sides[0].oid, sides[1]!.oid, entries.base?.oid ?? null];
  const head = await checkedOutHead(dir);
  if (!head) return { commit: null, manual: "The submodule is not checked out here, so its commits cannot be compared. Initialize it first." };

  const wanted = [ours, theirs, ...(base ? [base] : [])];
  const missing: string[] = [];
  for (const oid of wanted) if (!(await has(dir, oid))) missing.push(oid);
  if (missing.length) {
    if (context.dry) return { commit: null, pending: `Fetches ${missing.map(short).join(", ")} in ${name} first, then compares the two sides.` };
    context.log(`${name}: fetching ${missing.map(short).join(", ")}`);
    await fetchCommits(dir, missing);
    for (const oid of missing) if (!(await has(dir, oid))) return { commit: null, manual: `Commit ${short(oid)} is on none of the submodule's remotes. Whoever recorded it has to push it.` };
  }

  const relate = async () => {
    const forward = !base || (await contains(dir, ours, base) && await contains(dir, theirs, base));
    return { forward, oursNewer: await contains(dir, ours, theirs), theirsNewer: await contains(dir, theirs, ours) };
  };
  let relation = await relate();
  // With only part of the history, "not an ancestor" may just mean "not downloaded".
  if ((!relation.forward || !(relation.oursNewer || relation.theirsNewer)) && await isShallow(dir)) {
    if (context.dry) return { commit: null, pending: `Downloads the full history of ${name} first (it is a shallow clone), then compares the two sides.` };
    context.log(`${name}: downloading the full history`);
    const remote = await mainRemote(dir);
    const out = await runGit(dir, ["fetch", "--unshallow", "--no-recurse-submodules", ...(remote ? [remote] : [])]);
    if (out.code !== 0) return { commit: null, manual: `The submodule is a shallow clone and its history could not be downloaded: ${gitErrorText(out.stderr)}` };
    relation = await relate();
  }

  // Merged by hand inside the submodule already.
  if (head !== ours && head !== theirs && await contains(dir, head, ours) && await contains(dir, head, theirs) && !(await repositoryOperationState(dir)).operation) {
    return { commit: head, how: "checked_out", reason: `The submodule has ${short(head)} checked out, which contains both sides.`, moves: [] };
  }
  if (!relation.forward) {
    const back = (await Promise.all([ours, theirs].map((oid) => contains(dir, oid, base!)))).map((value, index) => value ? null : index === 0 ? "yours" : "theirs").filter(Boolean).join(" and ");
    // Neither contains the other: merging them is still possible, but only when asked for.
    return { commit: null, canStartMerge: !relation.oursNewer && !relation.theirsNewer, manual: `The submodule went back, or its history was rewritten, on one side (${back}): commit ${short(base!)} is not part of it any more. If that was on purpose, taking the newer commit would undo it, so this one is yours to decide.` };
  }
  const known = [ours, theirs, ...(base ? [base] : [])];
  const move = (commit: string, created: boolean): Move => ({ dir, name, commit, created, known });
  if (relation.oursNewer) return { commit: ours, how: "current", reason: `${short(ours)} already contains ${short(theirs)}.`, moves: [move(ours, false)] };
  if (relation.theirsNewer) return { commit: theirs, how: "incoming", reason: `${short(theirs)} already contains ${short(ours)}.`, moves: [move(theirs, false)] };

  // Somebody merged exactly these two before.
  const merges = (await runGit(dir, ["rev-list", "--merges", "--parents", "--branches", "--remotes", "--tags", `^${ours}`])).stdout.split("\n")
    .map((line) => line.split(" ")).filter((line) => line.length === 3 && line.includes(ours, 1) && line.includes(theirs, 1));
  if (merges.length === 1) return { commit: merges[0][0], how: "existing_merge", reason: `${short(merges[0][0])} in the submodule already merges ${short(ours)} and ${short(theirs)}.`, moves: [move(merges[0][0], false)] };

  return mergeInside(dir, name, ours, theirs, context, depth, known);
}

/** Merges two commits of a submodule without touching its checkout. */
async function mergeInside(dir: string, name: string, ours: string, theirs: string, context: Context, depth: number, known: string[]): Promise<Decision> {
  const out = await runGit(dir, ["merge-tree", "--write-tree", "--no-messages", "-z", ours, theirs]);
  if (out.code !== 0 && out.code !== 1) {
    return { commit: null, manual: /unrelated histories/i.test(out.stderr) ? "The two commits share no history." : `The two commits could not be merged here (this needs git 2.38 or newer): ${gitErrorText(out.stderr)}` };
  }
  const [tree, ...records] = out.stdout.split("\0");
  let merged = tree.trim();
  const moves: Move[] = [];
  const notes: string[] = [];
  if (out.code === 1) {
    const conflicts = new Map<string, ConflictEntries>();
    for (const record of records) {
      const match = /^(\d+) ([0-9a-f]+) ([123])\t(.+)$/s.exec(record);
      if (!match) continue;
      const entry = conflicts.get(match[4]) ?? {};
      entry[match[3] === "1" ? "base" : match[3] === "2" ? "current" : "incoming"] = { mode: match[1], oid: match[2] };
      conflicts.set(match[4], entry);
    }
    const blocked: string[] = [];
    const patch: Array<{ path: string; entry: StageEntry | null }> = [];
    for (const [file, entries] of conflicts) {
      if ([entries.base, entries.current, entries.incoming].some((entry) => entry?.mode === GITLINK)) {
        const inner = await decide(path.join(dir, file), `${name}/${file}`, entries, context, depth + 1);
        if (inner.commit !== null) {
          patch.push({ path: file, entry: { mode: GITLINK, oid: inner.commit } });
          moves.push(...inner.moves);
          notes.push(`${file} → ${short(inner.commit)}`);
        } else if ("pending" in inner) return inner;
        else blocked.push(`${file} (${inner.manual})`);
        continue;
      }
      const solved = await solveFile(dir, file, entries);
      if (solved) { patch.push({ path: file, entry: solved.entry }); notes.push(file); } else blocked.push(file);
    }
    if (blocked.length || !conflicts.size) {
      return { commit: null, canStartMerge: true, manual: `Both sides have commits the other lacks, and inside ${name} they conflict in ${blocked.slice(0, 4).join(", ") || "its files"}${blocked.length > 4 ? ` and ${blocked.length - 4} more` : ""}.` };
    }
    merged = await scratch(async (temp) => {
      const index = { GIT_INDEX_FILE: path.join(temp, "index") };
      await checked(dir, ["read-tree", merged], index);
      for (const { path: file, entry } of patch) {
        await checked(dir, entry ? ["update-index", "--add", "--replace", "--cacheinfo", entry.mode, entry.oid, file] : ["update-index", "--force-remove", "--", file], index);
      }
      return (await checkedStdout(dir, ["write-tree"], index)).trim();
    });
  }
  const commit = (await checkedStdout(dir, ["commit-tree", merged, "-p", ours, "-p", theirs, "-m", `Merge ${short(theirs)} into ${short(ours)}\n\nBoth sides of a merge in the parent repository recorded their own commit here.`])).trim();
  return {
    commit, how: "merge", moves: [...moves, { dir, name, commit, created: true, known }],
    reason: `Both sides have commits the other lacks; they merge cleanly inside ${name}${notes.length ? ` (after solving ${notes.join(", ")})` : ""}.`,
  };
}

/** Brings the submodule's checkout to the chosen commit, if nothing can get lost. */
async function moveCheckout({ dir, name, commit, created, known }: Move, log: Log): Promise<void> {
  const branchName = `chrono/merge-${short(commit)}`;
  const leave = async (why: string) => {
    if (created) await checked(dir, ["branch", "-f", branchName, commit]); // or the merge would hang in the air
    log(`${name}: ${why}, so its checkout stays as it is${created ? `; the merge is on branch ${branchName}` : ""}`);
  };
  const head = await checkedOutHead(dir);
  if (!head || head === commit) return;
  if ((await repositoryOperationState(dir)).operation) return leave("it is in the middle of an operation of its own");
  if ((await runGit(dir, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"])).stdout.trim()) return leave("it has uncommitted changes");
  const inside = await contains(dir, commit, head);
  if (!inside && !known.includes(head)) return leave(`it has another commit checked out (${short(head)})`);
  const branch = (await runGit(dir, ["symbolic-ref", "-q", "--short", "HEAD"])).stdout.trim();
  const quiet = ["-c", "submodule.recurse=false"];
  let out;
  if (branch && inside) out = await runGit(dir, [...quiet, "merge", "--ff-only", "--quiet", commit]);
  else {
    const kept = branch || inside || (await runGit(dir, ["for-each-ref", "--count=1", "--contains", head, "refs/heads", "refs/remotes", "refs/tags"])).stdout.trim();
    if (!kept) return leave(`the commit it has checked out (${short(head)}) is on no branch`);
    out = await runGit(dir, [...quiet, ...(created ? ["switch", "--quiet", "-C", branchName, commit] : ["checkout", "--quiet", "--detach", commit])]);
  }
  if (out.code !== 0) return leave(gitErrorText(out.stderr) || "git refused to switch");
  log(`${name}: checked out ${short(commit)}${branch && inside ? ` on ${branch}` : created ? ` on ${branchName}` : ""}`);
  if (hasGitmodules(dir)) {
    await aroundSubmoduleUpdate(dir, [], true, () => checked(dir, ["submodule", "update", "--recursive"]))
      .catch((error) => log(`${name}: its own submodules were not updated: ${(error as Error).message}`));
  }
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

async function textOf(dir: string, entry: StageEntry | undefined): Promise<string | null> {
  if (!entry || !entry.mode.startsWith("100")) return null;
  const size = Number((await runGit(dir, ["cat-file", "-s", entry.oid])).stdout.trim());
  if (!(size <= MAX_TEXT)) return null;
  const out = await runGitRaw(dir, ["cat-file", "blob", entry.oid]);
  if (out.code !== 0 || out.stdout.includes(0)) return null;
  const text = out.stdout.toString("utf8");
  return Buffer.from(text, "utf8").equals(out.stdout) ? text : null; // not UTF-8: leave it alone
}

const lf = (text: string) => text.replaceAll("\r\n", "\n");
function lineEnds(text: string): "crlf" | "lf" | "mixed" {
  const all = text.split("\n").length - 1;
  const crlf = text.split("\r\n").length - 1;
  return crlf === 0 ? "lf" : crlf === all ? "crlf" : "mixed";
}

/** A file whose conflict has one right answer. `entry: null` deletes it. */
async function solveFile(dir: string, file: string, entries: ConflictEntries): Promise<{ entry: StageEntry | null; how: SolveMethod; reason: string } | null> {
  const [base, current, incoming] = await Promise.all([textOf(dir, entries.base), textOf(dir, entries.current), textOf(dir, entries.incoming)]);
  const only = "The two sides differ in line endings (CRLF / LF); apart from those the changes fit together.";
  // Deleted on one side, and on the other only its line endings changed.
  if (base !== null && entries.current && !entries.incoming && current !== null && lf(current) === lf(base)) return { entry: null, how: "line_endings", reason: "Deleted on one side; the other only changed its line endings." };
  if (base !== null && entries.incoming && !entries.current && incoming !== null && lf(incoming) === lf(base)) return { entry: null, how: "line_endings", reason: "Deleted on one side; the other only changed its line endings." };
  if (current === null || incoming === null || (entries.base && base === null)) return null;

  const before = base ?? "";
  let result: string | null = null;
  let how: SolveMethod = "line_endings";
  let reason = only;
  if (file === ".gitmodules") {
    result = await mergeGitmodules(dir, before, current, incoming);
    how = "gitmodules";
    reason = "The two sides changed different submodule entries; both are kept.";
  } else {
    const styles = [lineEnds(before), lineEnds(current), lineEnds(incoming)];
    if (styles.every((style) => style === "lf")) return null; // nothing to do with line endings
    // The side that changed the line endings decides them.
    const style = base === null || styles[2] === styles[0] ? styles[1] : styles[2];
    if (style === "mixed") return null;
    const [b, c, i] = [lf(before), lf(current), lf(incoming)];
    let text: string | null = c === i ? c : null;
    if (text === null && base !== null) text = c === b ? i : i === b ? c : await mergeFile(dir, c, b, i);
    result = text === null ? null : style === "crlf" ? text.replaceAll("\n", "\r\n") : text;
  }
  if (result === null) return null;
  const oid = await scratch(async (temp) => {
    const copy = path.join(temp, "result");
    await fs.writeFile(copy, result);
    return (await checkedStdout(dir, ["hash-object", "-w", "--no-filters", copy])).trim();
  });
  const mode = entries.base && entries.current!.mode === entries.base.mode ? entries.incoming!.mode : entries.current!.mode;
  return { entry: { mode, oid }, how, reason };
}

/** git's own three-way file merge; null when it conflicts. */
const mergeFile = (dir: string, current: string, base: string, incoming: string) => scratch(async (temp) => {
  const files = [["current", current], ["base", base], ["incoming", incoming]].map(([name, text]) => ({ file: path.join(temp, name), text }));
  for (const { file, text } of files) await fs.writeFile(file, text);
  const out = await runGitRaw(dir, ["merge-file", "-p", ...files.map(({ file }) => file)]);
  return out.code === 0 ? out.stdout.toString("utf8") : null;
});

/** .gitmodules merged setting by setting; null when both sides changed the same one. */
async function mergeGitmodules(dir: string, base: string, current: string, incoming: string): Promise<string | null> {
  return scratch(async (temp) => {
    const read = async (name: string, text: string) => {
      const file = path.join(temp, name);
      await fs.writeFile(file, lf(text));
      const out = await runGit(dir, ["config", "-f", file, "--list", "-z"]);
      if (out.code !== 0) return null;
      const values = new Map<string, string>();
      for (const record of out.stdout.split("\0").filter(Boolean)) {
        const cut = record.indexOf("\n");
        const key = cut < 0 ? record : record.slice(0, cut);
        if (values.has(key)) return null; // a setting given twice: not ours to interpret
        values.set(key, cut < 0 ? "true" : record.slice(cut + 1));
      }
      return { file, values };
    };
    const [b, c, i] = [await read("base", base), await read("current", current), await read("incoming", incoming)];
    if (!b || !c || !i) return null;
    const section = (key: string) => key.slice(0, key.lastIndexOf("."));
    const sectionsOf = (values: Map<string, string>) => new Set([...values.keys()].map(section));
    const [inBase, inCurrent, inIncoming] = [b, c, i].map((side) => sectionsOf(side.values));
    // Removed on one side, changed on the other.
    for (const name of inBase) {
      if (inCurrent.has(name) === inIncoming.has(name)) continue;
      const left = inCurrent.has(name) ? c.values : i.values;
      for (const key of new Set([...b.values.keys(), ...left.keys()])) if (section(key) === name && left.get(key) !== b.values.get(key)) return null;
    }
    const removed = new Set([...inBase].filter((name) => inCurrent.has(name) && !inIncoming.has(name)));
    for (const name of removed) await checked(dir, ["config", "-f", c.file, "--remove-section", name]);
    for (const key of new Set([...b.values.keys(), ...c.values.keys(), ...i.values.keys()])) {
      if (removed.has(section(key))) continue;
      const [was, mine, theirs] = [b.values.get(key), c.values.get(key), i.values.get(key)];
      if (theirs === was || theirs === mine) continue;
      if (mine !== was) return null;
      await checked(dir, ["config", "-f", c.file, ...(theirs === undefined ? ["--unset", key] : [key, theirs])]);
    }
    const merged = await fs.readFile(c.file, "utf8");
    // Two names for one folder would break every submodule command.
    const paths = (await runGit(dir, ["config", "-f", c.file, "--get-regexp", "^submodule\\..*\\.path$"])).stdout.split("\n").filter(Boolean).map((line) => line.slice(line.indexOf(" ") + 1));
    if (new Set(paths).size !== paths.length) return null;
    return lineEnds(current) === "crlf" ? merged.replaceAll("\n", "\r\n") : merged;
  });
}

/** Both sides are text and git merges this file the normal way, so it did
 *  write conflict markers: when they are gone, somebody resolved the file
 *  (the user, or git's memory of an earlier resolution) without staging it. */
async function resolvedInFile(root: string, file: string, entries: ConflictEntries): Promise<boolean> {
  if (!entries.current || !entries.incoming || entries.current.oid === entries.incoming.oid) return false;
  if (await textOf(root, entries.current) === null || await textOf(root, entries.incoming) === null) return false;
  const attributes = (await runGit(root, ["check-attr", "merge", "conflict-marker-size", "--", file])).stdout.split("\n").filter(Boolean);
  if (attributes.length !== 2 || !attributes.every((line) => line.endsWith(": unspecified"))) return false;
  const target = path.join(root, file);
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_TEXT) return false;
  return !/^(<{7}|\|{7}|={7}|>{7})/m.test(await fs.readFile(target, "utf8"));
}

/** Lets git remember resolutions, as long as the user has not decided about
 *  it: git does so wherever this folder exists. A long rebase that stops on
 *  the same conflict again and again then asks once. */
async function rememberResolutions(root: string): Promise<void> {
  if ((await runGit(root, ["config", "--get", "rerere.enabled"])).stdout.trim()) return;
  const folder = (await runGit(root, ["rev-parse", "--git-path", "rr-cache"])).stdout.trim();
  if (folder) await fs.mkdir(path.resolve(root, folder), { recursive: true }).catch(() => undefined);
  await runGit(root, ["rerere"]);
}

// ---------------------------------------------------------------------------

async function solveOne(root: string, file: string, entries: ConflictEntries, context: Context): Promise<SolvedConflict> {
  if ([entries.base, entries.current, entries.incoming].some((entry) => entry?.mode === GITLINK)) {
    const decision = await decide(path.join(root, file), file, entries, context);
    if (decision.commit === null) {
      if ("pending" in decision) return { path: file, how: "merge", solved: true, reason: decision.pending };
      return { path: file, how: "manual", solved: false, reason: decision.manual, ...(decision.canStartMerge ? { canStartMerge: true } : {}) };
    }
    if (!context.dry) {
      for (const move of decision.moves) await moveCheckout(move, context.log);
      await checked(root, ["update-index", "--add", "--cacheinfo", GITLINK, decision.commit, file]);
    }
    return { path: file, how: decision.how, solved: true, reason: decision.reason };
  }
  if (await resolvedInFile(root, file, entries)) {
    if (!context.dry) await checked(root, ["add", "--", file], { GIT_LITERAL_PATHSPECS: "1" });
    return { path: file, how: "resolved_in_file", solved: true, reason: "No conflict markers are left in the file: it was resolved before, only not staged." };
  }
  const solved = await solveFile(root, file, entries);
  if (!solved) return { path: file, how: "manual", solved: false, reason: "Both sides changed the same lines." };
  if (!context.dry) {
    if (solved.entry) {
      await checked(root, ["update-index", "--add", "--cacheinfo", solved.entry.mode, solved.entry.oid, file]);
      await checked(root, ["checkout-index", "--force", "--", file]);
    } else {
      await fs.rm(path.join(root, file), { force: true });
      await checked(root, ["update-index", "--force-remove", "--", file]);
    }
  }
  return { path: file, how: solved.how, solved: true, reason: solved.reason };
}

/** What the solver would do with every current conflict. Changes nothing and does not use the network. */
export async function planConflicts(inputPath: string): Promise<SolvedConflict[]> {
  const root = await repositoryRoot(inputPath);
  // During a revert an older commit is the point: "the newer one" is wrong.
  const reverting = (await repositoryOperationState(root)).operation === "revert";
  const plan: SolvedConflict[] = [];
  for (const [file, entries] of await parseConflicts(root)) {
    const found = await solveOne(root, file, entries, { dry: true, log: () => undefined });
    plan.push(reverting && found.solved && ["current", "incoming", "merge", "existing_merge"].includes(found.how) ? { path: file, how: "manual", solved: false, reason: "A revert goes back on purpose, so the newer submodule commit is not automatically right." } : found);
  }
  return plan;
}

/** Solves what the plan says it can (only `files`, when given) and stages it. */
export async function solveConflicts(inputPath: string, files: string[] | null = null, log: Log = () => undefined): Promise<SolvedConflict[]> {
  const root = await repositoryRoot(inputPath);
  await rememberResolutions(root);
  const plan = (await planConflicts(root)).filter((item) => !files || files.includes(item.path));
  if (!plan.some((item) => item.solved)) return plan;
  return guarded(root, "Solve conflicts", { quiet: true }, async () => {
    const conflicts = await parseConflicts(root);
    const done: SolvedConflict[] = [];
    for (const item of plan) {
      const entries = conflicts.get(item.path);
      if (!item.solved || !entries) { done.push(item); continue; }
      const result = await solveOne(root, item.path, entries, { dry: false, log }).catch((error): SolvedConflict => ({ path: item.path, how: "manual", solved: false, reason: (error as Error).message }));
      log(`${result.solved ? "solved" : "left"}: ${item.path}: ${result.reason}`);
      done.push(result);
    }
    // A checkout that ended up on the tip of a branch goes on that branch.
    const moved = done.filter((item) => item.solved && [conflicts.get(item.path)?.current, conflicts.get(item.path)?.incoming].some((entry) => entry?.mode === GITLINK)).map((item) => item.path);
    if (moved.length) for (const line of await attachDetachedSubmodules(root, moved).catch(() => [] as string[])) log(line);
    return done;
  });
}

export interface AutopilotResult { finished: boolean; steps: number; solved: number; remaining: SolvedConflict[] }

/** Solves, continues, and solves again until the rebase (cherry-pick, merge)
 *  is through or stops on something only the user can decide. */
export async function solveAndContinue(inputPath: string, log: Log = () => undefined): Promise<AutopilotResult> {
  const root = await repositoryRoot(inputPath);
  if (!(await repositoryOperationState(root)).operation) throw invalidError("no merge, rebase or cherry-pick is in progress");
  let solved = 0;
  for (let steps = 0; steps < 1000; steps += 1) {
    const state = await repositoryOperationState(root);
    if (!state.operation) return { finished: true, steps, solved, remaining: [] };
    if (state.hasConflicts) {
      const results = await solveConflicts(root, null, log);
      solved += results.filter((item) => item.solved).length;
      const remaining = results.filter((item) => !item.solved);
      if (remaining.length) return { finished: false, steps, solved, remaining };
    }
    log(`continuing${state.step ? ` (step ${state.step} of ${state.total})` : ""}`);
    try {
      await controlRepositoryOperation(root, "continue");
    } catch (error) {
      if (!(await repositoryOperationState(root)).hasConflicts) throw error; // a hook, a missing identity…
      continue;
    }
    const after = await repositoryOperationState(root);
    // Stopped without a conflict: an "edit" the user planned.
    if (after.operation && !after.hasConflicts) return { finished: false, steps: steps + 1, solved, remaining: [] };
  }
  throw new AppError("command", "gave up after 1000 steps");
}

/** Starts the real merge inside a diverged submodule, for the user to finish there. */
export async function startSubmoduleMerge(inputPath: string, file: string, log: Log = () => undefined): Promise<string> {
  const root = await repositoryRoot(inputPath);
  const entries = (await parseConflicts(root)).get(file);
  if (entries?.current?.mode !== GITLINK || entries.incoming?.mode !== GITLINK) throw invalidError(`${file} is not a submodule both sides moved`);
  const dir = path.join(root, file);
  const [ours, theirs] = [entries.current.oid, entries.incoming.oid];
  if (!(await checkedOutHead(dir))) throw invalidError(`${file} is not checked out`);
  if ((await repositoryOperationState(dir)).operation) throw invalidError(`${file} is already in the middle of an operation: finish it there`);
  await moveCheckout({ dir, name: file, commit: ours, created: false, known: [ours, theirs, ...(entries.base ? [entries.base.oid] : [])] }, log);
  if (await checkedOutHead(dir) !== ours) throw invalidError(`${file} could not be brought to ${short(ours)}: commit or stash what is in it first`);
  if (!(await ok(dir, ["symbolic-ref", "-q", "HEAD"]))) await checked(dir, ["switch", "--quiet", "-c", `chrono/merge-${short(ours)}-${short(theirs)}`]);
  await rememberResolutions(dir);
  const out = await runGit(dir, ["merge", "--no-edit", theirs]);
  const conflicts = (await parseConflicts(dir)).size;
  if (out.code !== 0 && !conflicts) throw new AppError("command", gitErrorText(out.stderr) || "git merge failed");
  return conflicts
    ? `The merge is open in ${file} with ${plural(conflicts, "conflict")}. Open that submodule, resolve and continue there, then solve the conflict here again: Chrono records the result.`
    : `Merged inside ${file}. Solve the conflict here again to record it.`;
}
