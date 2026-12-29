// Team view: who is working on what in this repository, read from the
// repository itself (no account, no cloud). A teammate is an author with
// recent commits; their work in progress is every recent branch not yet in
// the base branch. For each such branch: the files it changes, the ones you
// are changing too, and whether merging it into your HEAD would conflict.
import { AppError, invalidError } from "./lib/errors.ts";
import { checkedStdout, repositoryRoot, runGit } from "./lib/git.ts";
import { defaultBaseBranch, predictConflicts } from "./features.ts";

export interface TeamBranch {
  /** short name: "feature/x" or "origin/feature/x" */
  name: string;
  /** only on a remote: nobody has it checked out here */
  remote: boolean;
  tip: string;
  date: string;
  subject: string;
  /** commits not in the base branch, and commits of the base it lacks */
  ahead: number;
  behind: number;
  /** files changed against the base (the first of them; `fileCount` is all) */
  files: string[];
  fileCount: number;
  /** of those, the ones you are changing too */
  overlap: string[];
  /** files that would conflict when merged into your HEAD; null when not checked */
  conflicts: string[] | null;
}

export interface TeamMember {
  name: string;
  email: string;
  me: boolean;
  lastActive: string;
  /** commits in the time window, on any branch */
  commits: number;
  branches: TeamBranch[];
}

export interface TeamActivity {
  base: string | null;
  current: string | null;
  me: { name: string; email: string };
  days: number;
  /** files you changed: on your branch against the base, and not committed yet */
  myFiles: string[];
  members: TeamMember[];
  /** more recent branches exist than were looked at */
  truncated: boolean;
  /** conflicts could be checked (Git 2.38 or newer) */
  predicted: boolean;
}

const MAX_BRANCHES = 40;
const MAX_FILES = 400;
const MAX_PREDICTIONS = 12;
const FIELD = "%00";

const lines = (text: string) => text.split(/\r?\n/).filter((line) => line.length > 0);

async function pooled<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await run(items[index]); }
  }));
  return results;
}

/** The branch work is measured against. For a local base branch that tracks
 *  a remote one, the remote one: that is where teammates' merged work is,
 *  also when the local copy has not been pulled for a while. */
async function teamBase(root: string, current: string): Promise<string | null> {
  const base = await defaultBaseBranch(root, current);
  if (!base) return null;
  const upstream = await runGit(root, ["rev-parse", "-q", "--abbrev-ref", "--verify", `${base}@{upstream}`]);
  return upstream.code === 0 && upstream.stdout.trim() ? upstream.stdout.trim() : base;
}

export async function teamActivity(inputPath: string, daysInput = 30): Promise<TeamActivity> {
  const root = await repositoryRoot(inputPath);
  const days = Math.min(365, Math.max(1, Math.floor(daysInput) || 30));
  const since = Date.now() - days * 86_400_000;
  const [nameOut, emailOut, currentOut, headOut] = await Promise.all([
    runGit(root, ["config", "user.name"]), runGit(root, ["config", "user.email"]),
    runGit(root, ["branch", "--show-current"]), runGit(root, ["rev-parse", "-q", "--verify", "HEAD"]),
  ]);
  const me = { name: nameOut.stdout.trim(), email: emailOut.stdout.trim() };
  const mine = (email: string) => Boolean(me.email) && email.toLowerCase() === me.email.toLowerCase();
  const current = currentOut.stdout.trim() || null;
  const head = headOut.stdout.trim();
  const base = await teamBase(root, current ?? "HEAD");

  // Everybody with commits in the window.
  const people = new Map<string, TeamMember>();
  const person = (name: string, email: string): TeamMember => {
    const key = email.toLowerCase() || name.toLowerCase();
    let member = people.get(key);
    if (!member) { member = { name, email, me: mine(email), lastActive: "", commits: 0, branches: [] }; people.set(key, member); }
    return member;
  };
  const log = await runGit(root, ["log", "--all", "--no-merges", `--since=${days}.days`, "-n", "5000", "--format=%aN%x00%aE%x00%aI"]);
  for (const line of lines(log.stdout)) {
    const [name, email, date] = line.split("\0");
    const member = person(name ?? "", email ?? "");
    member.commits += 1;
    if (!member.lastActive || date > member.lastActive) member.lastActive = date;
  }

  // Recent branches, newest first; a local branch and its remote twin at the same commit count once.
  const refs = await checkedStdout(root, ["for-each-ref", "--sort=-committerdate",
    `--format=%(refname)${FIELD}%(objectname)${FIELD}%(committerdate:iso-strict)${FIELD}%(authorname)${FIELD}%(authoremail:trim)${FIELD}%(subject)`, "refs/heads", "refs/remotes"]);
  const baseTip = base ? (await runGit(root, ["rev-parse", "-q", "--verify", `${base}^{commit}`])).stdout.trim() : "";
  const localBase = await defaultBaseBranch(root, current ?? "HEAD");
  const seen = new Set<string>();
  const candidates: Array<{ ref: string; name: string; remote: boolean; tip: string; date: string; author: string; email: string; subject: string }> = [];
  let truncated = false;
  for (const line of lines(refs)) {
    const [ref, tip, date, author, email, subject] = line.split("\0");
    if (!ref || ref.endsWith("/HEAD")) continue;
    if (Date.parse(date) < since) break; // sorted: the rest is older
    const remote = ref.startsWith("refs/remotes/");
    const name = ref.replace(/^refs\/(heads|remotes)\//, "");
    if (tip === baseTip || tip === head || name === base || (base && !remote && base.endsWith(`/${name}`) && localBase === name)) continue;
    const key = `${tip}\0${remote ? name.slice(name.indexOf("/") + 1) : name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (candidates.length >= MAX_BRANCHES) { truncated = true; break; }
    candidates.push({ ref, name, remote, tip, date, author: author ?? "", email: email ?? "", subject: subject ?? "" });
  }

  // What you are changing.
  const [branchFiles, workingFiles] = await Promise.all([
    base ? runGit(root, ["diff", "--name-only", "--no-renames", `${base}...HEAD`]) : Promise.resolve({ stdout: "" }),
    runGit(root, ["diff", "--name-only", "--no-renames", "HEAD"]),
  ]);
  const myFiles = [...new Set([...lines(branchFiles.stdout), ...lines(workingFiles.stdout)])].sort();
  const myFileSet = new Set(myFiles);

  const branches = (await pooled(candidates, 4, async (candidate): Promise<{ candidate: typeof candidates[number]; branch: TeamBranch } | null> => {
    let ahead = 0;
    let behind = 0;
    let files: string[] = [];
    if (base) {
      const counts = (await runGit(root, ["rev-list", "--left-right", "--count", `${base}...${candidate.tip}`])).stdout.trim().split(/\s+/);
      behind = Number(counts[0]) || 0;
      ahead = Number(counts[1]) || 0;
      if (!ahead) return null; // all of it is in the base already
      files = lines((await runGit(root, ["diff", "--name-only", "--no-renames", `${base}...${candidate.tip}`])).stdout);
    }
    return { candidate, branch: {
      name: candidate.name, remote: candidate.remote, tip: candidate.tip, date: candidate.date, subject: candidate.subject, ahead, behind,
      files: files.slice(0, MAX_FILES), fileCount: files.length, overlap: files.filter((file) => myFileSet.has(file)), conflicts: null,
    } };
  })).filter((item): item is NonNullable<typeof item> => item !== null);

  // Would it conflict with what you have committed? Only where the same files are touched.
  let predicted = true;
  const toCheck = branches.filter((item) => item.branch.overlap.length && !mine(item.candidate.email)).slice(0, MAX_PREDICTIONS);
  await pooled(toCheck, 2, async (item) => {
    try {
      const prediction = await predictConflicts(root, "merge", item.branch.tip, "HEAD");
      if (!prediction.supported) { predicted = false; return; }
      item.branch.conflicts = prediction.clean ? [] : prediction.files;
    } catch { /* stays unchecked */ }
  });

  for (const { candidate, branch } of branches) {
    const member = person(candidate.author, candidate.email);
    member.branches.push(branch);
    if (!member.lastActive || candidate.date > member.lastActive) member.lastActive = candidate.date;
  }
  const weight = (member: TeamMember) => (member.branches.some((branch) => branch.conflicts?.length) ? 3 : member.branches.some((branch) => branch.overlap.length) ? 2 : member.branches.length ? 1 : 0);
  const members = [...people.values()].filter((member) => !member.me).sort((a, b) => weight(b) - weight(a) || b.lastActive.localeCompare(a.lastActive));
  const self = [...people.values()].filter((member) => member.me);
  return { base, current, me, days, myFiles, members: [...self, ...members], truncated, predicted };
}

/** Your work as a patch to hand to a teammate: what is not committed yet
 *  ("working"), or everything on your branch that the base lacks ("branch"). */
export async function sharePatch(inputPath: string, kind: "working" | "branch"): Promise<{ name: string; text: string; files: number }> {
  const root = await repositoryRoot(inputPath);
  const current = (await runGit(root, ["branch", "--show-current"])).stdout.trim() || "HEAD";
  let range: string[];
  if (kind === "working") range = ["HEAD"];
  else {
    const base = await teamBase(root, current);
    if (!base) throw invalidError("There is no base branch to compare your branch with.");
    range = [`${base}...HEAD`];
  }
  const text = await checkedStdout(root, ["diff", "--binary", ...range]);
  if (!text.trim()) throw new AppError("invalid", kind === "working" ? "There are no uncommitted changes to share (new files must be staged first)." : "Your branch has nothing the base branch lacks.");
  const files = lines((await runGit(root, ["diff", "--name-only", ...range])).stdout).length;
  return { name: `${current.replace(/[\\/: ]+/g, "_")}-${kind}.patch`, text, files };
}
