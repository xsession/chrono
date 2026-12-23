// Thin, safe wrapper around the `git` CLI.
//
// Ported from `src-tauri/src/backend/cli.rs`. The desktop Rust backend ran the
// native git CLI (the `git2` libgit2 path was Android-only and is dropped in the
// TypeScript rewrite, which targets the desktop/native-CLI environment).
//
// All helpers set GIT_TERMINAL_PROMPT=0 so git never blocks on an interactive
// credential prompt.

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "./errors.ts";
import { recordGitCommand } from "./gitLog.ts";
import { gitProcessEnv } from "./gitCredentials.ts";

export interface GitOutput {
  stdout: string;
  stderr: string;
  code: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const MAX_BUFFER = 1024 * 1024 * 256; // 256MB: large blame/log output on big repos.

function resolveCode(error: Error | null): number {
  if (!error) return 0;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : 1;
}

// Per-request diff display options (ignore whitespace, diff algorithm). The
// HTTP layer runs viewer routes inside `withDiffOptions`; every `git diff`
// spawned during that request gets the flags inserted after "diff".
export type DiffOptions = { whitespace?: "all" | "change" | "eol" | "none"; algorithm?: "myers" | "minimal" | "patience" | "histogram" };
const diffOptionsStore = new AsyncLocalStorage<string[]>();

export function withDiffOptions<T>(options: DiffOptions | null | undefined, run: () => Promise<T>): Promise<T> {
  const flags: string[] = [];
  if (options?.whitespace === "all") flags.push("--ignore-all-space");
  else if (options?.whitespace === "change") flags.push("--ignore-space-change");
  else if (options?.whitespace === "eol") flags.push("--ignore-space-at-eol");
  if (options?.algorithm && ["myers", "minimal", "patience", "histogram"].includes(options.algorithm)) flags.push(`--diff-algorithm=${options.algorithm}`);
  return flags.length ? diffOptionsStore.run(flags, run) : run();
}

function spawnArgs(path: string | null, args: string[]): string[] {
  const flags = diffOptionsStore.getStore();
  const effective = flags && (args[0] === "diff" || args[0] === "show") ? [args[0], ...flags, ...args.slice(1)] : args;
  return path ? ["-C", path, ...effective] : [...effective];
}

// ---------------------------------------------------------------------------
// Per-repository git lanes.
//
// Every repository (keyed by the -C path) gets its own lane: its own pool of
// git processes, so a slow repository (a huge submodule tree on a fuse mount)
// never delays git calls for another open tab. Within a lane:
//  - identical read commands that are already running are shared instead of
//    spawning a second process (tab switches fire the same reads repeatedly);
//    any write bumps the lane's generation so a read issued after a write never
//    reuses output from before it;
//  - read commands started for an HTTP request that the client abandoned (it
//    switched to another tab) are killed, freeing CPU and the connection.
// ---------------------------------------------------------------------------

const READ_COMMANDS = new Set([
  "status", "log", "rev-parse", "rev-list", "for-each-ref", "show", "show-ref", "diff", "ls-files", "ls-tree",
  "cat-file", "merge-base", "describe", "blame", "shortlog", "name-rev", "count-objects", "symbolic-ref", "range-diff",
  "grep", "cherry", "check-ignore", "check-attr", "worktree", "stash", "branch", "tag", "remote", "config", "notes", "submodule",
]);
// Sub-commands of the list above that only read for a given first argument.
function isReadCommand(args: string[]): boolean {
  const [command, sub] = args;
  if (!READ_COMMANDS.has(command)) return false;
  switch (command) {
    case "worktree": return sub === "list";
    // Counted as a write, it stopped the reads after it from sharing a running
    // `git status`: a large repository then scanned its working tree three times at once.
    case "submodule": return sub === "status" || sub === "summary";
    case "stash": return sub === "list" || sub === "show";
    case "notes": return sub === "show" || sub === "list";
    case "remote": return sub === undefined || sub === "-v" || sub === "get-url" || sub === "show";
    case "config": return args.some((arg) => arg === "--get" || arg === "--get-all" || arg === "--get-regexp" || arg === "--list" || arg === "-l");
    case "branch": return args.slice(1).every((arg) => arg.startsWith("-") && !/^-(d|D|m|M|c|C|f|u)$|^--(delete|move|copy|force|set-upstream|unset-upstream|edit-description)/.test(arg)) || args.includes("--list");
    case "tag": return args.length === 1 || args.includes("-l") || args.includes("--list") || args.includes("--contains") || args.includes("--points-at");
    case "symbolic-ref": return args.length <= 3 && !args.slice(1).some((arg) => arg === "-d" || arg === "--delete") && args.filter((arg) => !arg.startsWith("-")).length <= 2;
    default: return true;
  }
}

const LANE_CONCURRENCY = Math.max(2, Number.parseInt(process.env.CHRONO_GIT_PER_REPO ?? "8", 10) || 8);

type RawOutput = { stdout: Buffer | string; stderr: string; code: number };

interface SharedRun {
  promise: Promise<RawOutput>;
  holders: number;        // callers that can still abort; Infinity once a non-abortable caller joins
  controller: AbortController;
}

class GitLane {
  active = 0;
  generation = 0;
  lastUsed = Date.now();
  private waiting: Array<{ start: () => void; signal?: AbortSignal; cancel: () => void }> = [];
  readonly inflight = new Map<string, SharedRun>();

  acquire(signal?: AbortSignal): Promise<boolean> {
    this.lastUsed = Date.now();
    if (this.active < LANE_CONCURRENCY) { this.active++; return Promise.resolve(true); }
    return new Promise((resolve) => {
      const entry = {
        signal,
        start: () => { signal?.removeEventListener("abort", entry.cancel); this.active++; resolve(true); },
        cancel: () => { this.waiting = this.waiting.filter((item) => item !== entry); resolve(false); },
      };
      if (signal?.aborted) { resolve(false); return; }
      signal?.addEventListener("abort", entry.cancel, { once: true });
      this.waiting.push(entry);
    });
  }

  release(): void {
    this.active--;
    this.lastUsed = Date.now();
    const next = this.waiting.shift();
    if (next) next.start();
  }
}

const lanes = new Map<string, GitLane>();
function laneFor(path: string | null): GitLane {
  const key = path ?? "";
  let lane = lanes.get(key);
  if (!lane) {
    lane = new GitLane();
    lanes.set(key, lane);
    if (lanes.size > 64) {
      // Forget idle lanes of repositories that are no longer used.
      for (const [other, candidate] of lanes) {
        if (candidate !== lane && candidate.active === 0 && candidate.inflight.size === 0 && Date.now() - candidate.lastUsed > 60_000) lanes.delete(other);
      }
    }
  }
  return lane;
}

/** Diagnostic snapshot: active git processes per repository. */
export function gitLaneStats(): Array<{ path: string; active: number; shared: number }> {
  return [...lanes].filter(([, lane]) => lane.active > 0 || lane.inflight.size > 0)
    .map(([path, lane]) => ({ path, active: lane.active, shared: lane.inflight.size }));
}

// Abort signal of the HTTP request being served (read routes only).
const requestSignalStore = new AsyncLocalStorage<AbortSignal>();
export function withAbortSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return requestSignalStore.run(signal, run);
}
/** The abort signal of the request being served, if any. */
export function currentRequestSignal(): AbortSignal | undefined {
  return requestSignalStore.getStore();
}
/** Run git work that must outlive the current request (shared background state). */
export function outsideRequest<T>(run: () => T): T {
  return requestSignalStore.exit(run);
}

const ABORTED: RawOutput = { stdout: "", stderr: "aborted: the client no longer needs this result", code: 130 };

// Git processes started and not finished yet. Closing the app waits for them:
// a `submodule update` cut off halfway leaves index.lock files behind, and the
// submodules it moved are never put back on their branches.
let running = 0;
export function gitStarted(): () => void {
  running += 1;
  let ended = false;
  return () => { if (!ended) { ended = true; running -= 1; } };
}

/** Resolves once no git process has been running for a moment (an action is
 *  often several in a row), or after `limitMs`. True when it is quiet. */
export async function gitFinished(limitMs: number, quietMs = 300): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  let quietSince = running ? 0 : Date.now();
  while (Date.now() < deadline) {
    if (running) quietSince = 0;
    else if (!quietSince) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !running;
}

// Windows refuses a command line over 32,767 characters, and a few hundred
// changed files are enough to get there. Long file lists therefore go to git
// through its standard input, or in several runs for the commands that cannot
// read them from there. The limit leaves room for quoting, and is the same on
// every system so that the tests cover what Windows does.
const MAX_COMMAND_LINE = 24_000;
const lengthOf = (args: string[]) => args.reduce((sum, arg) => sum + arg.length + 3, 0);
const PATHS_FROM_STDIN = new Set(["add", "checkout", "commit", "reset", "restore", "rm", "stash push"]);
const PATHS_IN_BATCHES = new Set(["clean", "diff", "ls-files", "status", "submodule update", "update-index"]);

interface GitRun { args: string[]; input?: string }

/** The run (or runs, in order) that do what `args` asks within the limit. */
export function fitCommandLine(args: string[], limit = MAX_COMMAND_LINE): GitRun[] {
  const split = args.indexOf("--");
  if (split < 0 || lengthOf(args) <= limit) return [{ args }];
  const head = args.slice(0, split);
  const files = args.slice(split + 1);
  let at = 0;
  while (head[at] === "-c") at += 2;
  const command = head[at] === "stash" || head[at] === "submodule" ? `${head[at]} ${head[at + 1]}` : head[at];
  if (PATHS_FROM_STDIN.has(command)) return [{ args: [...head, "--pathspec-from-file=-", "--pathspec-file-nul"], input: files.join("\0") }];
  if (!PATHS_IN_BATCHES.has(command)) return [{ args }];
  const room = Math.max(1, limit - lengthOf(head) - 5);
  const runs: GitRun[] = [];
  let batch: string[] = [];
  let used = 0;
  for (const file of files) {
    if (batch.length && used + file.length + 3 > room) { runs.push({ args: [...head, "--", ...batch] }); batch = []; used = 0; }
    batch.push(file);
    used += file.length + 3;
  }
  runs.push({ args: [...head, "--", ...batch] });
  return runs;
}

/** What went wrong when git could not even be started. */
export function startFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENAMETOOLONG" || code === "E2BIG") return "fatal: this is too much for one git command on this system (its command line would be too long); select fewer files and try again";
  return `fatal: git could not be started: ${error instanceof Error ? error.message : String(error)}`;
}

function execGit(path: string | null, args: string[], extraEnv: Record<string, string>, binary: boolean, input?: string): Promise<RawOutput> {
  const lane = laneFor(path);
  const read = isReadCommand(args);
  const spawned = spawnArgs(path, args);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...gitProcessEnv(path), ...extraEnv };
  const signal = read ? requestSignalStore.getStore() : undefined;
  if (!read) lane.generation++;

  const key = read ? `${lane.generation}\u0000${binary ? "b" : "t"}\u0000${spawned.join("\u0000")}\u0000${JSON.stringify(extraEnv)}` : null;
  let shared = key ? lane.inflight.get(key) : undefined;
  if (!shared) {
    const controller = new AbortController();
    const promise = (async (): Promise<RawOutput> => {
      const admitted = await lane.acquire(controller.signal);
      if (!admitted) return ABORTED;
      try {
        return await new Promise<RawOutput>((resolve) => {
          const startedAt = new Date().toISOString();
          const start = performance.now();
          const ended = gitStarted();
          const failed = (error: unknown) => { ended(); resolve({ stdout: binary ? Buffer.alloc(0) : "", stderr: startFailure(error), code: 1 }); };
          // Some failures to start (a too long command line) are thrown, not reported.
          try {
            const child = execFile("git", spawned, {
              maxBuffer: MAX_BUFFER,
              env,
              signal: controller.signal,
              windowsHide: true, // no console window (and its host process) per git call
              ...(binary ? { encoding: "buffer" as const } : {}),
            }, (error, stdout, stderr) => {
              ended();
              const aborted = controller.signal.aborted;
              const code = aborted ? 130 : resolveCode(error);
              const stderrText = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : (stderr ?? "");
              if (!binary) {
                recordGitCommand({
                  args,
                  cwd: path,
                  exitCode: code,
                  durationMs: performance.now() - start,
                  startedAt,
                  stdoutTail: (stdout as string) ?? "",
                  stderrTail: aborted ? ABORTED.stderr : stderrText,
                });
              }
              resolve(aborted ? ABORTED : { stdout: stdout ?? (binary ? Buffer.alloc(0) : ""), stderr: stderrText, code });
            });
            if (input !== undefined) {
              child.stdin?.on("error", () => undefined); // git stopped reading: its exit code tells why
              child.stdin?.end(input);
            }
          } catch (error) { failed(error); }
        });
      } finally {
        lane.release();
      }
    })();
    shared = { promise, holders: 0, controller };
    if (key) {
      lane.inflight.set(key, shared);
      const entry = shared;
      const forget = () => { if (lane.inflight.get(key) === entry) lane.inflight.delete(key); };
      void promise.then(forget, forget); // not finally(): that one rejects too, with nobody listening
    }
  }

  // Abort the shared process only when every caller that joined it gave up.
  const run = shared;
  if (!signal) {
    run.holders = Number.POSITIVE_INFINITY;
  } else if (signal.aborted) {
    if (run.holders === 0) run.controller.abort();
    return Promise.resolve(ABORTED);
  } else {
    run.holders++;
    const onAbort = () => { run.holders--; if (run.holders <= 0) run.controller.abort(); };
    signal.addEventListener("abort", onAbort, { once: true });
    const settled = () => signal.removeEventListener("abort", onAbort);
    void run.promise.then(settled, settled);
  }
  return run.promise;
}

/** git could not take a lock another process holds (index.lock, a ref
 *  lock…): it refused before changing anything, so trying again is safe. */
export const LOCKED = /Unable to create '[^']+\.lock': File exists|cannot lock ref .*: Unable to create|could not lock config file/i;
const LOCK_RETRIES = [100, 200, 300, 500, 800, 1200];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** execGit, retried for a few seconds while another git process holds a lock. */
async function execGitPatiently(path: string | null, args: string[], extraEnv: Record<string, string>, binary: boolean): Promise<RawOutput> {
  const runs = fitCommandLine(args);
  if (runs.length === 1) return execRunPatiently(path, runs[0], extraEnv, binary);
  const outputs: RawOutput[] = [];
  for (const run of runs) {
    outputs.push(await execRunPatiently(path, run, extraEnv, binary));
    if (outputs[outputs.length - 1].code !== 0) break;
  }
  const last = outputs[outputs.length - 1];
  if (last.code === 130) return last;
  return {
    stdout: binary ? Buffer.concat(outputs.map((output) => Buffer.from(output.stdout))) : outputs.map((output) => output.stdout).join(""),
    stderr: outputs.map((output) => output.stderr).join(""),
    code: last.code,
  };
}

async function execRunPatiently(path: string | null, { args, input }: GitRun, extraEnv: Record<string, string>, binary: boolean): Promise<RawOutput> {
  let output = await execGit(path, args, extraEnv, binary, input);
  for (const wait of LOCK_RETRIES) {
    if (output.code === 0 || output.code === 130 || !LOCKED.test(output.stderr)) break;
    await pause(wait);
    output = await execGit(path, args, extraEnv, binary, input);
  }
  return output;
}

// Run git and always resolve (never reject) with utf8 stdout/stderr and the exit code.
export async function runGit(
  path: string | null,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<GitOutput> {
  const output = await execGitPatiently(path, args, extraEnv, false);
  return { stdout: output.stdout as string, stderr: output.stderr, code: output.code };
}

// Run git returning raw stdout bytes (used for binary/blob detection).
export async function runGitRaw(
  path: string | null,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ stdout: Buffer; stderr: string; code: number }> {
  const output = await execGitPatiently(path, args, extraEnv, true);
  return { stdout: Buffer.isBuffer(output.stdout) ? output.stdout : Buffer.from(output.stdout), stderr: output.stderr, code: output.code };
}

export function toCommandResult(output: GitOutput): CommandResult {
  return { stdout: output.stdout, stderr: output.stderr, exitCode: output.code };
}

// Run git, throwing a `command` AppError on a non-zero exit. Returns stdout.
export async function checkedStdout(
  path: string | null,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<string> {
  const output = await runGit(path, args, extraEnv);
  if (output.code !== 0) throw gitFailure(path, args, output.stderr, output.code);
  return output.stdout;
}

// Like checkedStdout but returns the full CommandResult (with exit code 0).
export async function checked(
  path: string | null,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<CommandResult> {
  const output = await runGit(path, args, extraEnv);
  const result = toCommandResult(output);
  if (result.exitCode !== 0) throw gitFailure(path, args, result.stderr, result.exitCode);
  return result;
}

// Build the failure message, naming the workdir so the UI says WHICH folder
// failed. git's stderr is empty on several platforms (notably Windows when
// the workdir is missing), which used to surface as "git <args>: " — a
// fallback keeps the message useful either way.
/** The part of git's stderr worth showing: errors, warnings and rejections,
 *  each labelled with the submodule it came from; progress chatter
 *  ("Fetching submodule …", object counts, ref updates) is dropped. A fetch
 *  of 30 submodules with one bad URL then reads as that one error. */
export function gitErrorText(stderr: string): string {
  const lines = stderr.replace(/\r/g, "\n").split("\n");
  const kept: string[] = [];
  let context = "";
  let labelled = "";
  let failedList: string[] | null = null;
  const NOISE = /^(From |To |Cloning into|Already up to date|Submodule path '.*': checked out|POST git-|Fetching objects|(remote: )?(Enumerating|Counting|Compressing|Total|Finding sources|Receiving|Resolving|Unpacking|Writing|Delta compression|Checking connectivity|Updating files)\b)/i;
  const REF = /^\s*[*+\-=t ]?\s*(\[(new branch|new tag|new ref|deleted|up to date|tag update)\]|[0-9a-f]{4,}\.{2,3}[0-9a-f]{4,})\s+\S.*->/;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const fetching = /^Fetching submodule (.+)$/.exec(line);
    if (fetching) { context = fetching[1]; failedList = null; continue; }
    if (/^Errors during submodule fetch:?$/i.test(line)) { failedList = []; kept.push("Errors during submodule fetch:"); continue; }
    if (failedList && /^\s/.test(raw)) { kept[kept.length - 1] += ` ${line}`; continue; }
    failedList = null;
    if (NOISE.test(line) || REF.test(raw)) continue;
    if (context && labelled !== context && /^(fatal|error|warning|remote|!)/i.test(line)) { kept.push(`[${context}]`); labelled = context; }
    kept.push(line);
  }
  let text = kept.join(" ").replace(/\s+/g, " ").trim();
  if (/repository not found|repository '[^']*' not found/i.test(text)) text += " — check that URL (a typo in .gitmodules or the remote, or no access to it)";
  // GIT_TERMINAL_PROMPT=0: git wanted a user name or password and had none.
  const login = /could not read (Username|Password) for '([^']+)'|Authentication failed for '([^']+)'/i.exec(text);
  if (login) {
    const site = (login[2] ?? login[3] ?? "").replace(/^https?:\/\/([^@/]*@)?/, "").replace(/\/.*$/, "") || "this remote";
    text += login[1] ? ` — git needs a login for ${site} and Chrono has none to give it: add an access token for ${site} in Settings → Hosting connections (or Connect to GitHub), or set up a git credential helper; then try again` : ` — the login for ${site} was refused: check the access token saved for it in Settings → Hosting connections (it may have expired or lack write access)`;
  }
  const lock = /Unable to create '([^']+\.lock)': File exists/i.exec(text);
  if (lock) text = `Another git program is using this repository right now (a fetch or status in another app, an editor, a hook); Chrono waited a few seconds. Try again in a moment. If no git program is running, a crashed one left ${lock[1]} behind: delete that file. (${text.slice(0, 160)})`;
  return text || lines.map((line) => line.trim()).filter(Boolean).slice(-3).join(" ");
}

function gitFailure(workdir: string | null, args: string[], stderr: string, code: number): AppError {
  const detail = gitErrorText(stderr);
  const where = workdir ? ` in ${workdir}` : "";
  const full = args.join(" ");
  const command = full.length > 1000 ? `${full.slice(0, 1000)}…` : full; // hundreds of file names help nobody
  return new AppError(
    "command",
    detail ? `git ${command}${where}: ${detail}` : `git ${command}${where} failed (exit code ${code})`,
  );
}

// Return CommandResult, or null on failure (mirrors Rust `.ok()`).
export async function checkedOpt(
  path: string | null,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<CommandResult | null> {
  const output = await runGit(path, args, extraEnv);
  return output.code === 0 ? toCommandResult(output) : null;
}

// Resolve the worktree root for a user-supplied path. When the folder is
// missing or not a git checkout, git's stderr can be empty (Windows), so the
// error names the path explicitly instead of leaving a dangling colon.
export async function repositoryRoot(path: string): Promise<string> {
  const output = await runGit(path, ["rev-parse", "--show-toplevel"]);
  if (output.code !== 0) {
    const detail = output.stderr.replace(/\s+/g, " ").trim();
    throw new AppError(
      "invalid",
      detail
        ? `git rev-parse --show-toplevel in ${path}: ${detail}`
        : `"${path}" is not inside a git work tree — the folder may be missing or renamed`,
    );
  }
  return output.stdout.trim();
}

// True when the repository has at least one commit. Every HEAD-relative read
// command (log, status, blame…) is guarded with this first: an unborn-HEAD
// repo then returns empty results instead of a git error (GitDesktop's rule).
export async function hasHead(path: string): Promise<boolean> {
  const result = await checkedOpt(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return result !== null;
}

// --- Working-tree status, read once ------------------------------------------
//
// Scanning the working tree is the slowest thing Chrono asks git for (it also
// checks every submodule), and opening a repository needed it four times in
// four output formats. Every caller now reads this one form; requests that
// arrive together share a single git process (see execGit's in-flight reads).

export interface StatusEntry {
  /** Two status letters as in `git status --short`: index, then working tree
   *  (" " for unchanged, "??" for untracked). */
  code: string;
  path: string;
  /** Original path of a rename or copy. */
  from?: string;
  /** Submodule state: commit changed, tracked changes inside, untracked files inside. */
  submodule?: { commit: boolean; modified: boolean; untracked: boolean };
}

export interface WorktreeStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: StatusEntry[];
  /** The commit HEAD is at. */
  oid?: string;
  /** The status of each checked-out submodule, by its path (only from worktreeStatus). */
  nested?: Map<string, WorktreeStatus>;
}

export const STATUS_ARGS = ["status", "--porcelain=v2", "--branch", "-z"];

export function parseStatusV2(output: string): WorktreeStatus {
  const status: WorktreeStatus = { branch: null, upstream: null, ahead: 0, behind: 0, entries: [] };
  const tokens = output.split("\0");
  const submoduleOf = (field: string) => (field.startsWith("S") ? { commit: field[1] === "C", modified: field[2] === "M", untracked: field[3] === "U" } : undefined);
  const letters = (xy: string) => xy.replace(/\./g, " ");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.startsWith("# branch.head ")) { const head = token.slice(14); status.branch = head === "(detached)" ? null : head; }
    else if (token.startsWith("# branch.oid ")) status.oid = token.slice(13);
    else if (token.startsWith("# branch.upstream ")) status.upstream = token.slice(18);
    else if (token.startsWith("# branch.ab ")) { const match = /\+(\d+) -(\d+)/.exec(token); if (match) { status.ahead = Number(match[1]); status.behind = Number(match[2]); } }
    else if (token.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const fields = token.split(" ");
      status.entries.push({ code: letters(fields[1]), path: fields.slice(8).join(" "), submodule: submoduleOf(fields[2]) });
    } else if (token.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path, then the original path
      const fields = token.split(" ");
      status.entries.push({ code: letters(fields[1]), path: fields.slice(9).join(" "), from: tokens[index + 1] ?? "", submodule: submoduleOf(fields[2]) });
      index += 1;
    } else if (token.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const fields = token.split(" ");
      status.entries.push({ code: letters(fields[1]), path: fields.slice(10).join(" "), submodule: submoduleOf(fields[2]) });
    } else if (token.startsWith("? ")) status.entries.push({ code: "??", path: token.slice(2) });
  }
  return status;
}

// Submodules are looked into here, not by git. `git status` scans the
// submodules of a repository one after another, and whoever then wanted to know
// what changed inside one scanned it a second time: minutes for a repository
// with dozens of them on a slow drive. Here every repository of the tree is
// scanned once, several at a time, and the answers are put together the way git
// reports them (a submodule with changes inside is a modified entry).
const OWN_STATUS_ARGS = [...STATUS_ARGS, "--ignore-submodules=dirty"];
const SCANS_AT_ONCE = 8;
let scanning = 0;
const scanQueue: Array<() => void> = [];
async function scanSlot<T>(run: () => Promise<T>): Promise<T> {
  if (scanning >= SCANS_AT_ONCE) await new Promise<void>((resolve) => scanQueue.push(resolve));
  scanning += 1;
  try { return await run(); } finally { scanning -= 1; scanQueue.shift()?.(); }
}

/** The working-tree status of `root` (null when git cannot report it), with
 *  that of its checked-out submodules in `nested`. */
export async function worktreeStatus(root: string, depth = 12): Promise<WorktreeStatus | null> {
  let modules = "";
  try { modules = await fs.promises.readFile(path.join(root, ".gitmodules"), "utf8"); } catch { /* no submodules */ }
  const checkedOut = depth > 0 ? [...modules.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((match) => match[1]).filter((sub) => fs.existsSync(path.join(root, sub, ".git"))) : [];
  // With no submodules, or with rules about which of their changes count
  // (submodule.<name>.ignore, diff.ignoreSubmodules), git reports it all itself.
  const gitDecides = !checkedOut.length || /^\s*ignore\s*=/m.test(modules)
    || (await runGit(root, ["config", "--get-regexp", "^(submodule\\..*\\.ignore|diff\\.ignoresubmodules)$"])).stdout.trim().length > 0;
  if (gitDecides) {
    const output = await scanSlot(() => runGit(root, STATUS_ARGS));
    return output.code === 0 ? parseStatusV2(output.stdout) : null;
  }
  const [output, inside] = await Promise.all([
    scanSlot(() => runGit(root, OWN_STATUS_ARGS)),
    Promise.all(checkedOut.map(async (sub) => [sub, await worktreeStatus(path.join(root, sub), depth - 1).catch(() => null)] as const)),
  ]);
  if (output.code !== 0) return null;
  const status = parseStatusV2(output.stdout);
  status.nested = new Map();
  for (const [sub, nested] of inside) {
    if (!nested) continue;
    status.nested.set(sub, nested);
    const modified = nested.entries.some((entry) => entry.code !== "??");
    const untracked = nested.entries.some((entry) => entry.code === "??");
    if (!modified && !untracked) continue;
    const entry = status.entries.find((candidate) => candidate.path === sub);
    if (entry) entry.submodule = { commit: entry.submodule?.commit ?? false, modified, untracked };
    else status.entries.push({ code: " M", path: sub, submodule: { commit: false, modified, untracked } });
  }
  // As git lists them: tracked files by path, then the untracked ones.
  const tracked = status.entries.filter((entry) => entry.code !== "??").sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  status.entries = [...tracked, ...status.entries.filter((entry) => entry.code === "??")];
  return status;
}

/** Changes whenever anything `worktreeStatus` reports does, submodules included. */
export function statusSignature(status: WorktreeStatus): string {
  const flat = (one: WorktreeStatus): unknown => [one.oid, one.branch, one.ahead, one.behind, one.entries.map((entry) => [entry.code, entry.path, entry.from, entry.submodule]), [...(one.nested ?? [])].map(([sub, nested]) => [sub, flat(nested)])];
  return JSON.stringify(flat(status));
}

// Wrap a user-supplied path in a `:(literal)` pathspec so glob characters in
// the path (e.g. `b[0].txt`) can't match sibling files (GitDesktop fix).
// `git blame` takes a literal path, not a pathspec — never wrap for blame.
export function literalPathspec(file: string): string {
  return `:(literal)${file}`;
}

// The shared commit log format string (fields separated by \u001f, records by \u001e).
export const COMMIT_FORMAT = "%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e";

export interface CommitRecord {
  id: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  subject: string;
}

export function parseCommits(output: string): CommitRecord[] {
  const records: CommitRecord[] = [];
  for (const chunk of output.split("\u001e")) {
    const fields = chunk.trim().split("\u001f");
    if (fields.length !== 6) continue;
    records.push({
      id: fields[0],
      parents: fields[1].split(/\s+/).filter((value) => value.length > 0),
      authorName: fields[2],
      authorEmail: fields[3],
      authoredAt: fields[4],
      subject: fields[5],
    });
  }
  return records;
}

// Parse `--numstat` output into per-file change records.
export interface FileChangeStat {
  path: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export function parseNumstat(output: string): FileChangeStat[] {
  const result: FileChangeStat[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.length) continue;
    const [add, del, ...rest] = line.split("\t");
    if (rest.length === 0 || add === undefined || del === undefined) continue;
    const path = rest.join("\t");
    if (!path.length) continue;
    const binary = add === "-" || del === "-";
    result.push({
      path,
      additions: binary ? null : Number.parseInt(add, 10) || 0,
      deletions: binary ? null : Number.parseInt(del, 10) || 0,
      binary,
    });
  }
  return result;
}

/** `--all` for history views, minus internal refs that are not branch history
 *  (git notes and Chrono's own archive refs would otherwise show up as
 *  orphan "Notes added by 'git notes add'" commits in the graph). The
 *  `--exclude` options must precede `--all`. */
export const HISTORY_ALL_REFS = ["--exclude=refs/notes/*", "--exclude=refs/chrono/*", "--all"] as const;

/** Whether the repository declares submodules (a .gitmodules file at its root). */
export function hasGitmodules(root: string): boolean {
  try { return fs.statSync(path.join(root, ".gitmodules")).size > 0; } catch { return false; }
}
