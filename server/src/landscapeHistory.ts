// History for the landscape's time slider: how big every mapped file was at
// each point of the repository's history, so the map can grow islands and
// hills as files appear, grow, shrink and go away.
//
// One `git log --first-parent --numstat` per repository (the superproject and
// each checked-out submodule) gives line changes per commit; running totals
// turn those into sizes. Very long histories start from a baseline (`git diff
// --numstat` from the empty tree), so the oldest point is "everything before".
// The commits of all repositories are merged on one time axis and sampled
// into at most MAX_SNAPSHOTS points; per file only the points where its size
// changed are sent.

import path from "node:path";
import { checkedStdout, repositoryRoot, runGit } from "./lib/git.ts";
import * as parse from "./landscapeParse.ts";
import { landscapeScan } from "./landscape.ts";

const LANG = parse.LANG as Record<string, string>;
const { SKIP, SKIPF, extOf } = parse;

const MAX_COMMITS = 4000;     // per repository, newest first-parent commits
const MAX_SNAPSHOTS = 400;
const MAX_FILES = 16000;      // current files always kept; gone ones by size
const MAX_REPOS = 24;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SEP = String.fromCharCode(1);
const FIELD = String.fromCharCode(2);

export interface LandscapeSnapshot {
  /** Commit time, Unix seconds. */
  t: number;
  sha: string;
  subject: string;
  /** Repository the commit belongs to ("" for the superproject). */
  repo: string;
  /** Commits up to and including this one, all repositories together. */
  n: number;
}

export interface LandscapeHistory {
  root: string;
  head: string;
  snapshots: LandscapeSnapshot[];
  /** Per file: its language and [snapshot index, lines] at every point where
   *  its size changed (0 lines: the file is gone). */
  files: Record<string, { lang: string; h: Array<[number, number]> }>;
  /** Commits read, all repositories together. */
  commits: number;
  /** Older history was folded into the first point. */
  capped: boolean;
}

type Commit = { t: number; sha: string; subject: string; repo: string; changes: Array<[string, number, number]> };

const mapped = (file: string) => !SKIP.test(file) && !SKIPF.test(file) && Boolean(LANG[extOf(file)]);

/** numstat records ("added\tdeleted\tpath", NUL-separated) of one chunk. */
function numstat(tokens: string[], prefix: string): Array<[string, number, number]> {
  const out: Array<[string, number, number]> = [];
  for (const raw of tokens) {
    const token = raw.replace(/^\n+/, "");
    if (!token) continue;
    const first = token.indexOf("\t");
    const second = token.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const added = token.slice(0, first);
    const deleted = token.slice(first + 1, second);
    const file = token.slice(second + 1);
    if (added === "-" || deleted === "-" || !mapped(file)) continue; // binary or not on the map
    out.push([prefix + file, Number(added) || 0, Number(deleted) || 0]);
  }
  return out;
}

async function repoHistory(dir: string, prefix: string, repo: string, maxCommits = MAX_COMMITS): Promise<{ commits: Commit[]; capped: boolean }> {
  const list = await runGit(dir, ["rev-list", "--first-parent", `-n${maxCommits + 1}`, "HEAD"]);
  if (list.code !== 0) return { commits: [], capped: false };
  const shas = list.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!shas.length) return { commits: [], capped: false };
  const capped = shas.length > maxCommits;
  const commits: Commit[] = [];
  let range = ["HEAD"];
  if (capped) {
    // Everything up to the oldest commit kept is one baseline point.
    const base = shas[maxCommits];
    const [diff, info] = await Promise.all([
      runGit(dir, ["-c", "core.quotepath=off", "diff", "--numstat", "-z", "--no-renames", EMPTY_TREE, base]),
      runGit(dir, ["show", "-s", `--format=%ct${FIELD}%s`, base]),
    ]);
    const [time, subject] = info.stdout.trim().split(FIELD);
    commits.push({ t: Number(time) || 0, sha: base, subject: `${subject ?? ""} (and everything before)`, repo, changes: numstat(diff.stdout.split("\0"), prefix) });
    range = [`${base}..HEAD`];
  }
  const log = await runGit(dir, [
    "-c", "core.quotepath=off", "log", "--first-parent", "-m", "--reverse", "--no-renames", "--numstat", "-z",
    `--format=${SEP}%H${FIELD}%ct${FIELD}%s`, ...range,
  ]);
  if (log.code !== 0) return { commits, capped };
  for (const chunk of log.stdout.split(SEP)) {
    if (!chunk.trim()) continue;
    const end = chunk.search(/[\n\0]/);
    const header = end < 0 ? chunk : chunk.slice(0, end);
    const [sha, time, subject] = header.split(FIELD);
    if (!sha) continue;
    commits.push({ t: Number(time) || 0, sha, subject: subject ?? "", repo, changes: end < 0 ? [] : numstat(chunk.slice(end + 1).split("\0"), prefix) });
  }
  return { commits, capped };
}

const cache = new Map<string, LandscapeHistory>();

/** `maxCommits` (per repository) is for tests; the default suits real use. */
export async function landscapeHistory(inputPath: string, options: { maxCommits?: number } = {}): Promise<LandscapeHistory> {
  const root = await repositoryRoot(inputPath);
  const scan = await landscapeScan(root);
  const repos = scan.repos.slice(0, MAX_REPOS);
  const key = `${root}\0${options.maxCommits ?? ""}\0${repos.map((repo) => `${repo.path}@${repo.sha}`).join(",")}\0${scan.head}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const histories = await Promise.all(repos.map((repo) => repoHistory(repo.path ? path.join(root, repo.path) : root, repo.path ? `${repo.path}/` : "", repo.path, options.maxCommits)));
  // One time axis; within a repository its own order is kept.
  const merged = histories.flatMap((history, index) => history.commits.map((commit, order) => ({ commit, order, index })))
    .sort((a, b) => a.commit.t - b.commit.t || a.index - b.index || a.order - b.order)
    .map((entry) => entry.commit);

  // Sample: evenly spread commits, always the last one.
  const picks = new Set<number>();
  if (merged.length) {
    const count = Math.min(MAX_SNAPSHOTS, merged.length);
    for (let k = 0; k < count; k++) picks.add(Math.round((k * (merged.length - 1)) / Math.max(1, count - 1)));
  }

  const lines = new Map<string, number>();
  const peak = new Map<string, number>();
  const history = new Map<string, Array<[number, number]>>();
  const dirty = new Set<string>();
  const snapshots: LandscapeSnapshot[] = [];
  merged.forEach((commit, index) => {
    for (const [file, added, deleted] of commit.changes) {
      const next = Math.max(0, (lines.get(file) ?? 0) + added - deleted);
      lines.set(file, next);
      if (next > (peak.get(file) ?? 0)) peak.set(file, next);
      dirty.add(file);
    }
    if (!picks.has(index)) return;
    const at = snapshots.length;
    snapshots.push({ t: commit.t, sha: commit.sha.slice(0, 10), subject: commit.subject, repo: commit.repo, n: index + 1 });
    for (const file of dirty) {
      const size = lines.get(file) ?? 0;
      const points = history.get(file) ?? [];
      if (!points.length && size === 0) continue;
      if (points.length && points[points.length - 1][1] === size) continue;
      points.push([at, size]);
      history.set(file, points);
    }
    dirty.clear();
  });

  // Keep every file on the map now; of the gone ones, the biggest.
  const current = new Set(scan.files.map((file) => file.path));
  let names = [...history.keys()];
  if (names.length > MAX_FILES) {
    const gone = names.filter((name) => !current.has(name)).sort((a, b) => (peak.get(b) ?? 0) - (peak.get(a) ?? 0));
    const keep = new Set([...names.filter((name) => current.has(name)), ...gone].slice(0, MAX_FILES));
    names = names.filter((name) => keep.has(name));
  }
  const files: LandscapeHistory["files"] = {};
  for (const name of names) files[name] = { lang: LANG[extOf(name)], h: history.get(name)! };

  const result: LandscapeHistory = {
    root,
    head: (await checkedStdout(root, ["rev-parse", "HEAD"]).catch(() => "")).trim(),
    snapshots,
    files,
    commits: merged.length,
    capped: histories.some((entry) => entry.capped),
  };
  cache.set(key, result);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return result;
}
