import type {
  HostingConnection,
  GithubAccount, GithubForks, GithubIssueDetail, GithubIssueSummary, GithubPullDetail, GithubPullSummary, GithubRemoteRef, GithubRepo, GithubRepoOptions, GithubServerRef, SshKeyInfo,
  AuthRequest,
  BranchRecord,
  CloneRequest,
  CommandResult,
  ConflictFileDetail,
  ConflictHistory, WikiStatus, TeamActivity, ConflictSuggestion,
  ConflictFileSummary,
  ConflictResolutionRequest,
  ConflictResolutionResult,
  CommitRecord,
  HistoryPage,
  FileChange,
  FolderListing,
  CommitFileDiff,
  TagRecord,
  WorkingTreeDiff,
  RevisionDiff,
  TreeEntry,
  FileAtRevision,
  PatchExport,
  ActivityDay,
  PullRequestRecord,
  BlameResult,
  CommitDetails,
  CommitDraft,
  CommitDraftMode,
  CommitDraftOptions,
  CommitSearchResult,
  ContributorRecord,
  FileHistoryRequest,
  HistoryChangeStat,
  RebasePlan,
  RebaseStartRequest,
  RebaseStartResult,
  RefComparison,
  RangeDiffResult,
  RefGroups,
  RepositoryHealth,
  WorktreeSummary,
  RepositoryOperationAction,
  RepositoryOperationState,
  RepositorySummary,
  RemoteRecord,
  ResetMode,
  WorkflowRequest,
  Workspace,
  GitLogEntry,
  CommitFileChange,
  PullMode,
  PushOptions,
  CommitOptions,
  UndoState,
  BranchActionRequest,
  TagAction,
  TagRemoteState,
  CiCapabilities,
  CiJob,
  CiRun,
  CiRunAction,
  CiTarget,
  CiWorkflow,
  UpdateCheck,
  UpdateDiff,
  UpdateResult,
  RemoteAction,
  StashFile,
  ExplorerListing,
  ExplorerActionRequest,
  ExplorerActionResult,
  ExplorerProperties,
  FilePairDiff,
  PreviousVersionDiff,
  FileSides,
  SignatureInfo,
  SigningConfig,
  PerfStatus,
  PerfAction,
  HookInfo,
  HookStep,
  HookStepsState,
  StepHook,
  HookCommitResult,
  AutolinkRule,
  CommitTemplate,
  ForkPointInfo,
  ConflictPrediction,
  CleanupCandidate,
  IdentityProfile,
  CustomCommand,
  FileBlob,
  RemoteHost,
  CheckRun,
  GitflowConfig,
  FlowType,
  ExplainKind,
  DiffOptions,
  CloneOptions,
  DiffSide,
  LineMode,
  SideDiff,
  SubmoduleAction,
  SubmoduleBulkAction,
  LfsActionRequest,
  LfsLock,
  LfsStatus,
  SubmoduleBulkResult,
  IntegratePlanRow,
  IntegrateRequest,
  IntegrateResult,
  DetachedFix,
  SubmoduleForeachResult,
  SubmoduleManifest,
  SubmoduleRemovalCheck,
  SubmodulePushIssue,
  SubmodulePushFix,
  SubmoduleTree,
  AiSettings,
  ForkStatus,
  ForkSyncResult,
  AiSettingsUpdate,
  LlmDownloadJob,
  LlmEngineAsset,
  LlmServerState,
  LlmStatus,
  LandscapeRecent,
  LandscapeHistory,
  LandscapeScan,
  RepositoryChange,
  PushTarget,
  SafetyNote, SafetySnapshot, SafetyRestoreResult, FixItFix, FixItProblem, FixItResult, SolvedConflict,
} from "./types";
import { pushToast } from "./toastBus";

// Diff display options (Settings → Display) are attached to diff viewer calls.
const DIFF_OPTIONS_KEY = "chrono.diffOptions";
export function getDiffOptions(): DiffOptions {
  try { return JSON.parse(localStorage.getItem(DIFF_OPTIONS_KEY) ?? "{}") as DiffOptions; } catch { return {}; }
}
export function setDiffOptions(options: DiffOptions): void {
  localStorage.setItem(DIFF_OPTIONS_KEY, JSON.stringify(options));
  window.dispatchEvent(new CustomEvent("chrono:diff-options"));
}
const DIFF_ROUTES = new Set(["working_tree_diff", "commit_file_diff", "diff_revisions", "explorer_diff_files", "explorer_diff_previous"]);

const API_URL_KEY = "chrono.apiUrl";
const API_TOKEN_KEY = "chrono.apiToken";
export const getApiConnection = () => ({ url: localStorage.getItem(API_URL_KEY) ?? "", token: localStorage.getItem(API_TOKEN_KEY) ?? "" });
export function saveApiConnection(connection: { url: string; token: string }): void {
  const url = connection.url.trim().replace(/\/$/, "");
  if (url && !/^https?:\/\//i.test(url)) throw new Error("Backend URL must start with https:// or http://");
  localStorage.setItem(API_URL_KEY, url); localStorage.setItem(API_TOKEN_KEY, connection.token.trim());
}

// HTTP transport for the TypeScript backend.
//
// Each former Tauri `invoke("<command>", { ... })` call now POSTs to
// `/api/<command>` with the same field names (Tauri uses camelCase for nested
// objects and snake_case for top-level command arguments; the server accepts
// both where the shapes differ). The `{ ok, result | error }` envelope is
// unwrapped here so call sites look identical to the old `invoke` calls.

// Read-only routes, grouped per repository. When the user switches tabs the
// reads still running for the repository they left are cancelled: browsers
// allow only ~6 connections per host, and a slow repository (a large submodule
// tree on a network or fuse mount) would otherwise hold them all and stall the
// tab the user just switched to. The server kills the matching git processes.
// Writes are never cancelled.
const READ_ROUTES = new Set([
  "repository_summary", "repository_remotes", "repository_history", "repository_history_page", "history_query",
  "repository_status", "repository_branches", "repository_conflicts", "conflict_plan", "conflict_resolved", "conflict_history", "search_commits", "commit_details",
  "commit_file_diff", "list_tags", "reference_groups", "working_tree_diff", "unstaged_file_diff", "list_tree",
  "file_at_revision", "commit_activity", "diff_revisions", "history_change_stats", "compare_refs", "range_diff",
  "repository_health", "file_history", "line_history", "blame_file", "contributors", "worktree_summaries",
  "repository_operation_state", "undo_state", "safety_list", "last_commit_message", "commit_offset", "diff_commit_files",
  "submodule_tree", "submodule_detached_plan", "file_diff_side", "stash_files", "stash_file_diff", "commit_signatures", "search_advanced",
  "fork_point", "predict_conflicts", "team_activity", "team_patch", "cleanup_candidates", "file_blob", "sparse_status", "notes_get",
  "landscape_recent", "fork_tree",
]);
const repoReads = new Map<string, AbortController>();

/** Cancel the read requests still running for `path` (its tab was left or closed). */
export function abandonRepositoryReads(path: string): void {
  repoReads.get(path)?.abort();
  repoReads.delete(path);
}

/** True for the rejection of a read cancelled by abandonRepositoryReads. */
export function isAbandoned(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AbortError";
}

function readSignal(command: string, payload: Record<string, unknown>): AbortSignal | undefined {
  const path = payload.path;
  if (typeof path !== "string" || !path || !READ_ROUTES.has(command)) return undefined;
  let controller = repoReads.get(path);
  if (!controller) { controller = new AbortController(); repoReads.set(path, controller); }
  return controller.signal;
}

const abortError = () => Object.assign(new Error("request cancelled"), { name: "AbortError" });

// ---------------------------------------------------------------------------
// Transport: one multiplexed WebSocket (/api/rpc) when available, so requests
// for different repositories never queue behind each other in the browser's
// per-host connection pool; plain HTTP POST otherwise (old servers, proxies
// that drop WebSockets).
// ---------------------------------------------------------------------------
type RpcWaiter = { resolve: (value: unknown) => void; reject: (error: Error) => void };
let rpcSocket: WebSocket | null = null;
let rpcConnecting: Promise<WebSocket | null> | null = null;
let rpcFailures = 0;
let rpcNextId = 1;
const rpcWaiters = new Map<number, RpcWaiter>();

function rpcUrl(): string {
  const connection = getApiConnection();
  const base = connection.url ? new URL(connection.url) : new URL(window.location.href);
  const proto = base.protocol === "https:" ? "wss" : "ws";
  const token = connection.token ? `?token=${encodeURIComponent(connection.token)}` : "";
  return `${proto}://${base.host}/api/rpc${token}`;
}

function rpcConnect(): Promise<WebSocket | null> {
  if (rpcSocket?.readyState === WebSocket.OPEN) return Promise.resolve(rpcSocket);
  if (rpcConnecting) return rpcConnecting;
  if (rpcFailures >= 3 || typeof WebSocket === "undefined" || typeof window === "undefined") return Promise.resolve(null);
  rpcConnecting = new Promise((resolve) => {
    let opened = false;
    let socket: WebSocket;
    try { socket = new WebSocket(rpcUrl()); } catch { rpcFailures = 3; rpcConnecting = null; resolve(null); return; }
    const timer = window.setTimeout(() => socket.close(), 4000);
    socket.onopen = () => {
      window.clearTimeout(timer);
      opened = true;
      rpcFailures = 0;
      rpcSocket = socket;
      rpcConnecting = null;
      resolve(socket);
    };
    socket.onmessage = (event) => {
      let frame: { id?: number; ok?: boolean; result?: unknown; error?: string; status?: number };
      try { frame = JSON.parse(String(event.data)); } catch { return; }
      const waiter = typeof frame.id === "number" ? rpcWaiters.get(frame.id) : undefined;
      if (!waiter || frame.id === undefined) return;
      rpcWaiters.delete(frame.id);
      if (frame.ok) waiter.resolve(frame.result);
      else waiter.reject(new Error(frame.error ?? `request failed (${frame.status ?? "?"})`));
    };
    socket.onclose = () => {
      window.clearTimeout(timer);
      if (rpcSocket === socket) rpcSocket = null;
      if (!opened) { rpcFailures += 1; rpcConnecting = null; resolve(null); return; }
      // Requests in flight on a dropped socket: their outcome is unknown.
      for (const waiter of rpcWaiters.values()) waiter.reject(new Error("connection to the Chrono backend was lost"));
      rpcWaiters.clear();
    };
  });
  return rpcConnecting;
}

function rpcCall<T>(socket: WebSocket, command: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const id = rpcNextId++;
    const onAbort = () => {
      if (!rpcWaiters.delete(id)) return;
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, cancel: true }));
      reject(abortError());
    };
    rpcWaiters.set(id, {
      resolve: (value) => { signal?.removeEventListener("abort", onAbort); resolve(value as T); },
      reject: (error) => { signal?.removeEventListener("abort", onAbort); reject(error); },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.send(JSON.stringify({ id, command, body }));
  });
}

// ---------------------------------------------------------------------------
// Freshness per repository. Every open tab is watched by the server; a stamp
// per repository moves whenever something may have changed in it: the watcher
// reported a change, a write was sent from here, or the user refreshed. While
// the stamp stands still, the reads below are answered from memory, so going
// back to a tab whose repository did not change asks the server nothing.
// Only repositories the server watches by file events are trusted this way.
// ---------------------------------------------------------------------------
const REMEMBERED_ROUTES = new Set([
  "repository_summary", "repository_remotes", "repository_history_page", "repository_status", "repository_branches",
  "repository_operation_state", "undo_state", "reference_groups", "submodule_tree", "fork_tree", "superproject_chain",
  "stack_parents", "gitflow_config", "worktree_summaries", "list_tags",
  // The selected commit's panel and the hosting lookups, asked again on every switch.
  "commit_details", "commit_signatures", "history_change_stats", "notes_get", "remote_host", "gh_issue_branches",
]);
// Routes outside READ_ROUTES that change nothing in a repository either.
const OTHER_READS = new Set([
  "repository_wait_change", "conflict_detail", "conflict_suggest", "wiki_status", "wiki_page", "git_log", "draft_commit_message", "tag_remote_state", "lfs_status", "lfs_check", "lfs_locks",
  "submodule_removal_check", "submodule_push_check", "submodule_manifest", "landscape_scan", "landscape_history",
  "superproject_chain", "repository_trust", "list_folders", "explorer_list", "resolve_shell_paths", "explorer_properties",
  "explorer_diff_files", "explorer_diff_previous", "explorer_file_sides", "signing_config", "perf_status", "hooks_list", "hook_steps",
  "stream_read", "autolinks_get", "commit_templates", "archived_branches", "stack_parents", "ai_settings", "ai_explain", "proofread",
  "profiles_list", "custom_commands", "remote_host", "pr_template", "ci_checks", "ci_runs", "ci_latest", "ci_jobs", "ci_log",
  "ci_workflows", "gh_pulls", "gh_pull", "gh_issues", "gh_issue", "gh_forks", "gh_repo_options", "gh_issue_branches",
  "gitflow_config", "repo_treemap", "list_pull_requests", "fork_detect_parent", "export_revision", "create_patch",
  // Not about one repository:
  "load_workspaces", "save_workspaces", "llm_status", "llm_engine_assets", "llm_server_log", "hosting_connections",
  "hosting_connection_test", "gh_account", "gh_repos", "gh_ssh_keys", "gh_token_page", "update_check", "update_diff",
  "ai_network_models", "ai_test",
]);
// Two stamps per repository: `stamps` moves on every change, `gitStamps` only
// when HEAD, refs, config or an operation changed (or on a write). Routes that
// read the working tree are remembered under the first; the rest (graph,
// branches, refs, commits) under the second, so an edit in an editor (or a
// build writing files) does not throw away the graph of a big repository.
const stamps = new Map<string, number>();
const gitStamps = new Map<string, number>();
const WORKTREE_ROUTES = new Set(["repository_status", "repository_summary", "submodule_tree", "worktree_summaries"]);
// The last answer to every remembered question, whatever its stamp: what a
// panel shows at once when its tab comes back, while the fresh answer loads.
const lastSeen = new Map<string, unknown>();
const LAST_SEEN_MAX = 600;
const vouched = new Set<string>();
const remembered = new Map<string, Map<string, { stamp: number; value: unknown }>>();
const asking = new Map<string, { stamp: number; promise: Promise<unknown> }>();
/** Requests sent to the server per route, and answers given from memory. */
export const requestCounts = { sent: {} as Record<string, number>, remembered: 0 };

const inside = (inner: string, outer: string) => inner.startsWith(outer) && /^[\\/]/.test(inner.slice(outer.length));

/** Something may have changed in `path`: forget what was read from it, and
 *  from the repositories around or inside it (a superproject, a submodule). */
export function touchRepository(path: string, gitChanged = true): void {
  if (!path) return;
  if (!stamps.has(path)) stamps.set(path, 0);
  for (const [known, stamp] of stamps) {
    if (known !== path && !inside(known, path) && !inside(path, known)) continue;
    stamps.set(known, stamp + 1);
    if (gitChanged) gitStamps.set(known, (gitStamps.get(known) ?? 0) + 1);
  }
}

/** The last answer this route gave for these arguments, however old (or undefined). */
export function lastKnown<T>(command: string, payload: Record<string, unknown>): T | undefined {
  return lastSeen.get(`${command}\n${JSON.stringify(payload)}`) as T | undefined;
}

export const repositoryStamp = (path: string): number => stamps.get(path) ?? 0;
/** Moves only when HEAD, refs or the operation state changed (or on a write). */
export const repositoryGitStamp = (path: string): number => gitStamps.get(path) ?? 0;
/** True while the server watches `path` by file events, so an unchanged stamp means an unchanged repository. */
export const repositoryVouched = (path: string): boolean => vouched.has(path);

/** Sent on window when an action kept a safety snapshot. */
export type SafetyEvent = { path: string; note: SafetyNote };

async function invoke<T>(command: string, payload: Record<string, unknown> = {}, ownSignal?: AbortSignal): Promise<T> {
  const repo = typeof payload.path === "string" ? payload.path : "";
  if (repo && REMEMBERED_ROUTES.has(command)) {
    if (!stamps.has(repo)) stamps.set(repo, 0);
    const kind = WORKTREE_ROUTES.has(command) ? stamps : gitStamps;
    const stamp = kind.get(repo) ?? 0;
    const key = `${command}\n${JSON.stringify(payload)}`;
    const kept = remembered.get(repo)?.get(key);
    if (kept && kept.stamp === stamp && vouched.has(repo)) { requestCounts.remembered += 1; return kept.value as T; }
    // The same question asked twice at once (two panels) is sent once.
    const running = asking.get(key);
    if (running && running.stamp === stamp) return running.promise as Promise<T>;
    const promise: Promise<T> = send<T>(command, payload).then((value) => {
      if (vouched.has(repo) && (kind.get(repo) ?? 0) === stamp) {
        let map = remembered.get(repo);
        if (!map) { map = new Map(); remembered.set(repo, map); }
        if (map.size >= 256) map.clear();
        map.set(key, { stamp, value });
      }
      lastSeen.delete(key);
      lastSeen.set(key, value);
      if (lastSeen.size > LAST_SEEN_MAX) lastSeen.delete(lastSeen.keys().next().value as string);
      return value;
    }).finally(() => { if (asking.get(key)?.promise === promise) asking.delete(key); });
    asking.set(key, { stamp, promise });
    return promise;
  }
  try {
    const result = await send<T>(command, payload, ownSignal);
    // The action kept a copy of what it threw away: the app offers to restore it.
    const safety = (result as { safety?: SafetyNote } | null)?.safety;
    if (safety && repo && typeof window !== "undefined") window.dispatchEvent(new CustomEvent<SafetyEvent>("chrono:safety", { detail: { path: repo, note: safety } }));
    return result;
  } finally {
    if (!READ_ROUTES.has(command) && !OTHER_READS.has(command)) {
      // A write: to one repository, or (settings, connections) to anything.
      if (repo) touchRepository(repo); else for (const known of [...stamps.keys()]) touchRepository(known);
    }
  }
}

// --- Watching the open tabs -------------------------------------------------
type ChangeListener = (path: string, gitChanged: boolean) => void;
const changeListeners = new Set<ChangeListener>();
const watching = new Map<string, AbortController>();
let watchedActive = "";

/** Called with every change the server reports in a watched repository. */
export function onRepositoryChange(listener: ChangeListener): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

/** Watch exactly these repositories (the open tabs); `active` is the one on screen. */
export function watchRepositories(paths: string[], active: string): void {
  watchedActive = active;
  for (const [path, controller] of watching) {
    // Over plain HTTP every wait holds one of the browser's few connections:
    // only the tab on screen is watched then.
    if (paths.includes(path) && (path === active || rpcSocket)) continue;
    controller.abort();
    watching.delete(path);
    vouched.delete(path);
    if (!paths.includes(path)) { stamps.delete(path); gitStamps.delete(path); remembered.delete(path); }
  }
  for (const path of paths) if (path && !watching.has(path)) startWatching(path);
}

// Back in the window: a repository that can only be polled is scanned now
// instead of at its next (rare) turn. For the others this costs nothing.
if (typeof window !== "undefined") window.addEventListener("focus", () => {
  if (watchedActive && !vouched.has(watchedActive)) void invoke<RepositoryChange>("repository_wait_change", { path: watchedActive, since: -1 }).catch(() => undefined);
});

function startWatching(path: string): void {
  const controller = new AbortController();
  watching.set(path, controller);
  const stopped = () => controller.signal.aborted;
  void (async () => {
    let seen = -1;
    let seenGit = -1;
    let failures = 0;
    while (!stopped()) {
      try {
        if (path !== watchedActive && !(await rpcConnect())) break;
        const change = await invoke<RepositoryChange>("repository_wait_change", { path, since: seen }, controller.signal);
        if (stopped()) return;
        failures = 0;
        const moved = seen >= 0 && change.version !== seen;
        const gitChanged = change.gitVersion !== seenGit;
        seen = change.version;
        seenGit = change.gitVersion;
        const reliable = change.mode === "events";
        if (moved || reliable !== vouched.has(path)) touchRepository(path, gitChanged || reliable !== vouched.has(path));
        if (reliable) vouched.add(path); else vouched.delete(path);
        if (moved) for (const listener of [...changeListeners]) listener(path, gitChanged);
        // A repository the server can only poll costs a status scan per
        // round: not worth it for a tab nobody is looking at.
        if (change.mode === "poll" && path !== watchedActive) break;
      } catch {
        if (stopped()) return;
        vouched.delete(path);
        touchRepository(path);
        // Backend restarting, or a repository git refuses: try again, less and less often.
        failures += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 2000 * failures)));
      }
    }
    if (watching.get(path) === controller) { watching.delete(path); vouched.delete(path); }
  })();
}

async function send<T>(command: string, payload: Record<string, unknown> = {}, ownSignal?: AbortSignal): Promise<T> {
  requestCounts.sent[command] = (requestCounts.sent[command] ?? 0) + 1;
  const request = DIFF_ROUTES.has(command) ? { ...payload, diffOptions: getDiffOptions() } : payload;
  const signal = ownSignal ?? readSignal(command, payload);
  const socket = await rpcConnect();
  if (socket) return rpcCall<T>(socket, command, request, signal);
  const connection = getApiConnection();
  const response = await fetch(`${connection.url}/api/${command}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(connection.token ? { Authorization: `Bearer ${connection.token}` } : {}) },
    body: JSON.stringify(request),
    signal,
  });
  let body: { ok: boolean; result?: T; error?: string } | null = null;
  try {
    body = (await response.json()) as { ok: boolean; result?: T; error?: string };
  } catch {
    // non-JSON body (e.g. a 404 from a misrouted request)
  }
  if (!response.ok || !body || body.ok === false) {
    const message = body?.error ?? `request failed (${response.status})`;
    throw new Error(message);
  }
  return body.result as T;
}

export const api = {
  /** `quick`: without reading the working tree (`dirty` is then not known and false). */
  summary: (path: string, quick = false) => invoke<RepositorySummary>("repository_summary", quick ? { path, quick: true } : { path }),
  remotes: (path: string) => invoke<RemoteRecord[]>("repository_remotes", { path }),
  pushTarget: (path: string) => invoke<PushTarget>("push_target", { path }),
  history: (path: string, limit = 300) => invoke<CommitRecord[]>("repository_history", { path, limit }),
  historyPage: (path: string, cursor: string | null = null, limit = 300) =>
    invoke<HistoryPage>("repository_history_page", { path, cursor, limit }),
  historyQuery: (path: string, request: { query: string; mode: "message" | "author" | "path"; limit?: number }) =>
    invoke<CommitRecord[]>("history_query", { path, ...request }),
  status: (path: string) => invoke<FileChange[]>("repository_status", { path }),
  branches: (path: string) => invoke<BranchRecord[]>("repository_branches", { path }),
  /** What the solver would do with each conflict; changes nothing. */
  conflictPlan: (path: string) => invoke<SolvedConflict[]>("conflict_plan", { path }),
  solveConflicts: (path: string, files?: string[]) => invoke<SolvedConflict[]>("conflict_solve", { path, files }),
  startSubmoduleMerge: (path: string, file: string) => invoke<string>("conflict_start_merge", { path, file }),
  conflicts: (path: string) => invoke<ConflictFileSummary[]>("repository_conflicts", { path }),
  /** Files resolved in the operation still going on; each can be reopened. */
  resolvedConflicts: (path: string) => invoke<string[]>("conflict_resolved", { path }),
  /** The commits of each side that changed the file. */
  conflictHistory: (path: string, file: string) => invoke<ConflictHistory>("conflict_history", { path, file }),
  /** Asks the AI assistant how to resolve one conflict; nothing is written. */
  suggestConflict: (path: string, file: string, request: { current: string; incoming: string; base: string | null; before: string; after: string; currentLabel: string; incomingLabel: string }) =>
    invoke<ConflictSuggestion>("conflict_suggest", { path, file, ...request }),
  /** Brings a conflict back with Git's markers (start over, or undo a resolution). */
  reopenConflict: (path: string, file: string) => invoke<void>("conflict_reopen", { path, file }),
  conflictDetail: (path: string, file: string) => invoke<ConflictFileDetail>("conflict_detail", { path, file }),
  resolveConflict: (path: string, request: ConflictResolutionRequest) =>
    invoke<ConflictResolutionResult>("resolve_conflict", { path, ...request }),
  prepareRebase: (path: string, target: string) => invoke<RebasePlan>("prepare_rebase_plan", { path, target }),
  startRebase: (path: string, request: RebaseStartRequest) => invoke<RebaseStartResult>("start_rebase_plan", { path, ...request }),
  searchCommits: (path: string, query: string, limit = 200) =>
    invoke<CommitSearchResult>("search_commits", { path, query, limit }),
  commitDetails: (path: string, commit: string) => invoke<CommitDetails>("commit_details", { path, commit }),
  commitFileDiff: (path: string, commit: string, file: string) =>
    invoke<CommitFileDiff>("commit_file_diff", { path, commit, file }),
  listTags: (path: string) => invoke<TagRecord[]>("list_tags", { path }),
  /** `quick`: branches, tags and stashes only, with no scan of a working tree. */
  refGroups: (path: string, quick = false) => invoke<RefGroups>("reference_groups", quick ? { path, quick: true } : { path }),
  createTag: (path: string, name: string, revision: string, message: string) =>
    invoke<CommandResult>("create_tag", { path, name, revision, message }),
  deleteTag: (path: string, name: string) => invoke<CommandResult>("delete_tag", { path, name }),
  /** Moves an existing tag to another commit; an annotated tag keeps its message. */
  moveTag: (path: string, name: string, revision: string) => invoke<CommandResult>("move_tag", { path, name, revision }),
  mergeBranch: (path: string, branch: string, strategy: "no-ff" | "squash" | "ff-only") =>
    invoke<CommandResult>("merge_branch", { path, branch, strategy }),
  workingTreeDiff: (path: string, file: string) => invoke<WorkingTreeDiff>("working_tree_diff", { path, file }),
  unstagedFileDiff: (path: string, file: string) => invoke<WorkingTreeDiff>("unstaged_file_diff", { path, file }),
  stageHunks: (path: string, file: string, hunks: number[]) => invoke<CommandResult>("stage_hunks", { path, file, hunks }),
  cleanUntracked: (path: string, dryRun: boolean) => invoke<CommandResult>("clean_untracked", { path, dryRun }),
  listTree: (path: string, revision: string, dirPath: string) =>
    invoke<TreeEntry[]>("list_tree", { path, revision, dir: dirPath }),
  fileAtRevision: (path: string, revision: string, filePath: string) =>
    invoke<FileAtRevision>("file_at_revision", { path, revision, dir: filePath }),
  exportRevision: (path: string, revision: string, destination: string) =>
    invoke<CommandResult>("export_revision", { path, revision, destination }),
  createPatch: (path: string, from: string, to: string) => invoke<PatchExport>("create_patch", { path, from, to }),
  savePatch: (path: string, from: string, to: string, destination: string) =>
    invoke<string>("save_patch", { path, from, to, destination }),
  applyPatch: (path: string, data: string, dir: string) => invoke<CommandResult>("apply_patch", { path, data, dir }),
  commitActivity: (path: string, days: number) => invoke<ActivityDay[]>("commit_activity", { path, days }),
  diffRevisions: (path: string, from: string, to: string, file: string) =>
    invoke<RevisionDiff>("diff_revisions", { path, from, to, file }),
  historyStats: (path: string, limit = 300) => invoke<HistoryChangeStat[]>("history_change_stats", { path, limit }),
  compareRefs: (path: string, left: string, right: string, limit = 100) =>
    invoke<RefComparison>("compare_refs", { path, left, right, limit }),
  rangeDiff: (path: string, base: string, before: string, after: string) =>
    invoke<RangeDiffResult>("range_diff", { path, base, before, after }),
  repositoryHealth: (path: string, scanObjects = false) =>
    invoke<RepositoryHealth>("repository_health", { path, scanObjects }),
  fileHistory: (path: string, request: FileHistoryRequest) =>
    invoke<CommitRecord[]>("file_history", { path, ...request }),
  lineHistory: (path: string, file: string, start: number, end: number, limit = 100) =>
    invoke<CommitRecord[]>("line_history", { path, file, start, end, limit }),
  blameFile: (path: string, file: string, revision: string | null = null, ignoreWhitespace = false, limit = 5000) =>
    invoke<BlameResult>("blame_file", { path, file, revision, ignoreWhitespace, limit }),
  contributors: (path: string, maxCommits = 20000) => invoke<ContributorRecord[]>("contributors", { path, maxCommits }),
  worktreeSummaries: (path: string) => invoke<WorktreeSummary[]>("worktree_summaries", { path }),
  operationState: (path: string) => invoke<RepositoryOperationState>("repository_operation_state", { path }),
  controlOperation: (path: string, action: RepositoryOperationAction) =>
    invoke<CommandResult>("control_repository_operation", { path, action }),
  stage: (path: string, files: string[]) => invoke<void>("stage_paths", { path, files }),
  unstage: (path: string, files: string[]) => invoke<void>("unstage_paths", { path, files }),
  commit: (path: string, message: string, options: CommitOptions = {}) => invoke<string>("create_commit", { path, message, ...options }),
  draftCommit: (path: string, mode: CommitDraftMode = "auto", model?: string, options: CommitDraftOptions = {}) =>
    invoke<CommitDraft>("draft_commit_message", { path, mode, ...(model ? { model } : {}), ...options }),
  fetch: (path: string, auth: AuthRequest = {}) => invoke<CommandResult>("fetch_repository", { path, ...auth }),
  pull: (path: string, mode: PullMode = "ff-only", streamId?: string, recurseSubmodules = false) => invoke<CommandResult>("pull_repository", { path, mode, streamId, recurseSubmodules }),
  updateAllSubmodules: (path: string, remote = false, streamId?: string) => invoke<CommandResult>("submodules_update_all", { path, remote, streamId }),
  streamRead: (id: string, offset: number) => invoke<{ text: string; offset: number; done: boolean; exitCode: number | null }>("stream_read", { id, offset }),
  push: (path: string, options: PushOptions & AuthRequest = {}) => invoke<CommandResult>("push_repository", { path, ...options }),
  clone: (request: CloneRequest & CloneOptions) => invoke<RepositorySummary>("clone_repository", request),
  switchBranch: (path: string, branch: string) => invoke<{ message: string | null }>("switch_branch", { path, branch }).then((result) => {
    if (result?.message) pushToast(result.message, "info", 8000);
    return result;
  }),
  /** Uses an existing local branch of the same name when there is one; says what it did in a toast. */
  checkoutRemoteBranch: (path: string, branch: string) => invoke<{ branch: string; message: string | null }>("checkout_remote_branch", { path, branch }).then((result) => {
    if (result?.message) pushToast(result.message, "info", 8000);
    return result;
  }),
  createBranch: (path: string, branch: string) => invoke<void>("create_branch", { path, branch }),
  createBranchAt: (path: string, branch: string, revision: string) => invoke<void>("create_branch_at", { path, branch, revision }),
  resetTo: (path: string, revision: string, mode: ResetMode) => invoke<CommandResult>("reset_to_commit", { path, revision, mode }),
  deleteBranch: (path: string, branch: string, force: boolean) =>
    invoke<string>("delete_branch", { path, branch, force }),
  workflow: (path: string, request: WorkflowRequest) => invoke<CommandResult>("run_workflow", { path, ...request }),
  loadWorkspaces: () => invoke<Workspace[]>("load_workspaces", {}),
  saveWorkspaces: (workspaces: Workspace[]) => invoke<void>("save_workspaces", { workspaces }),
  pullRequests: (
    provider: string,
    baseUrl: string,
    owner: string,
    repository: string,
    token: string,
    host?: string,
  ) => invoke<PullRequestRecord[]>("list_pull_requests", { provider, baseUrl, owner, repository, token, host }),
  // v6 saga bridge (GitKraken RE §11.2): external-control surface for deep links / CLI / Electron IPC.
  invokeSaga: (name: string, args: Record<string, unknown> = {}) =>
    invoke<{ ok: boolean; result?: unknown; error?: string }>("saga_invoke", { name, args }),
  // v6 git executor log (GitKraken RE §6: GIT_EXECUTOR_COMMAND_ID correlation).
  gitLog: (limit = 200) => invoke<GitLogEntry[]>("git_log", { limit }),

  // GitKraken parity
  undoState: (path: string) => invoke<UndoState>("undo_state", { path }),
  undo: (path: string) => invoke<string>("undo_action", { path }),
  redo: (path: string) => invoke<string>("redo_action", { path }),
  lastCommitMessage: (path: string) => invoke<string>("last_commit_message", { path }),
  /** `submodules` (with "all"): also reset the changed submodules to their recorded commits. */
  safetySnapshots: (path: string) => invoke<SafetySnapshot[]>("safety_list", { path }),
  restoreSafety: (path: string, id: string, replace = false) => invoke<SafetyRestoreResult>("safety_restore", { path, id, replace }),
  deleteSafety: (path: string, id: string) => invoke<void>("safety_delete", { path, id }),
  /** What went wrong in a failed action (or, with null, what is wrong in the repository) and how to fix it. */
  diagnose: (path: string, error: string | null) => invoke<FixItProblem[]>("fixit_diagnose", { path, error }),
  applyFix: (path: string, fix: Pick<FixItFix, "id" | "label" | "params">, streamId: string | null) => invoke<FixItResult>("fixit_apply", { path, fix: fix.id, label: fix.label, params: fix.params, streamId }),
  discard: (path: string, files: string[] | "all", submodules = false) =>
    invoke<CommandResult>("discard_paths", files === "all" ? { path, all: true, submodules } : { path, files }),
  branchAction: (path: string, request: BranchActionRequest) => invoke<CommandResult>("branch_action", { path, ...request }),
  tagAction: (path: string, action: TagAction, name: string, remote: string | null = null, expect?: string | null) =>
    invoke<CommandResult>("tag_action", { path, action, name, remote, expect: expect ?? null }),
  tagRemoteState: (path: string, name: string, remote: string | null = null) => invoke<TagRemoteState>("tag_remote_state", { path, name, remote }),
  remoteAction: (path: string, action: RemoteAction, name: string, value: string | null = null) =>
    invoke<CommandResult>("remote_action", { path, action, name, value }),
  commitOffset: (path: string, revision: string) => invoke<number | null>("commit_offset", { path, revision }),
  diffCommitFiles: (path: string, from: string, to: string) =>
    invoke<CommitFileChange[]>("diff_commit_files", { path, from, to }),
  submoduleTree: (path: string) => invoke<SubmoduleTree>("submodule_tree", { path }),
  landscapeScan: (path: string, force = false) => invoke<LandscapeScan>("landscape_scan", { path, force }),
  landscapeHistory: (path: string) => invoke<LandscapeHistory>("landscape_history", { path }),
  landscapeRecent: (path: string, days = 365, until: number | null = null) => invoke<LandscapeRecent>("landscape_recent", { path, days, until }),
  /** Long-poll: resolves when the repository changes after `since` (-1 = now). */
  waitForChange: (path: string, since: number) => invoke<RepositoryChange>("repository_wait_change", { path, since }),
  submoduleAction: (path: string, action: SubmoduleAction, target = "") => invoke<string>("submodule_action", { path, action, target }),
  lfsStatus: (path: string) => invoke<LfsStatus>("lfs_status", { path }),
  lfsCheck: (path: string) => invoke<{ used: boolean; installed: boolean; setUp: boolean }>("lfs_check", { path }),
  lfsAuto: (path: string, pull = true) => invoke<{ missing: boolean; setUp: boolean; downloaded: number; message: string | null }>("lfs_auto", { path, pull }),
  lfsLocks: (path: string) => invoke<LfsLock[]>("lfs_locks", { path }),
  lfsAction: (path: string, request: LfsActionRequest, streamId?: string) => invoke<string>("lfs_action", { path, ...request, streamId }),
  submoduleRemovalCheck: (path: string, target: string) => invoke<SubmoduleRemovalCheck>("submodule_removal_check", { path, target }),
  removeSubmodule: (path: string, target: string, force = false) => invoke<string>("submodule_remove", { path, target, force }),
  detachedPlan: (path: string, targets: string[] = []) => invoke<DetachedFix[]>("submodule_detached_plan", { path, targets }),
  fixDetached: (path: string, fixes: DetachedFix[]) => invoke<SubmoduleBulkResult[]>("submodule_detached_fix", { path, fixes }),
  addSubmodule: (path: string, url: string, target: string, branch: string, streamId?: string) => invoke<string>("submodule_add", { path, url, target, branch, streamId }),
  submodulePushCheck: (path: string, fetch = true) => invoke<{ issues: SubmodulePushIssue[] }>("submodule_push_check", { path, fetch }),
  submodulePushFix: (path: string, target: string, fix: SubmodulePushFix, branch?: string) => invoke<string>("submodule_push_fix", { path, target, fix, branch }),
  submoduleBulk: (path: string, action: SubmoduleBulkAction, targets: string[]) => invoke<SubmoduleBulkResult[]>("submodule_bulk", { path, action, targets }),
  submoduleIntegratePlan: (path: string, targets: string[]) => invoke<IntegratePlanRow[]>("submodule_integrate_plan", { path, targets }),
  submoduleIntegrate: (path: string, request: IntegrateRequest) => invoke<IntegrateResult[]>("submodule_integrate", { path, ...request }),
  submoduleForeach: (path: string, command: string, targets: string[]) => invoke<SubmoduleForeachResult[]>("submodule_foreach", { path, command, targets }),
  submoduleManifest: (path: string) => invoke<SubmoduleManifest>("submodule_manifest", { path }),
  superprojectChain: (path: string) => invoke<Array<{ path: string; name: string }>>("superproject_chain", { path }),
  repositoryTrust: (path: string) => invoke<{ trusted: boolean; directory: string | null }>("repository_trust", { path }),
  listFolders: (path: string | null, showHidden = false) => invoke<FolderListing>("list_folders", { path, showHidden }),
  trustRepository: (path: string) => invoke<{ trusted: boolean; directory: string | null }>("trust_repository", { path }),
  fileDiffSide: (path: string, file: string, side: DiffSide) => invoke<SideDiff>("file_diff_side", { path, file, side }),
  applyLines: (path: string, file: string, mode: LineMode, selection: Array<{ hunk: number; lines: number[] }>, fingerprint: string | null) =>
    invoke<CommandResult>("apply_lines", { path, file, mode, selection, fingerprint }),
  stashFiles: (path: string, ref: string) => invoke<StashFile[]>("stash_files", { path, ref }),
  stashFileDiff: (path: string, ref: string, file: string, untracked: boolean) => invoke<RevisionDiff>("stash_file_diff", { path, ref, file, untracked }),

  // Roadmap Tier 1
  signatures: (path: string, commits: string[]) => invoke<SignatureInfo[]>("commit_signatures", { path, commits }),
  signingConfig: (path: string) => invoke<SigningConfig>("signing_config", { path }),
  setSigningConfig: (path: string, scope: "local" | "global", values: Partial<Pick<SigningConfig, "format" | "signingKey" | "commitSign" | "tagSign" | "allowedSignersFile">>) =>
    invoke<void>("set_signing_config", { path, scope, ...values }),
  perfStatus: (path: string) => invoke<PerfStatus>("perf_status", { path }),
  perfApply: (path: string, action: PerfAction) => invoke<string>("perf_apply", { path, action }),
  searchAdvanced: (path: string, query: string, limit = 500) => invoke<{ commits: CommitRecord[]; description: string }>("search_advanced", { path, query, limit }),
  hooks: (path: string) => invoke<{ dir: string; hooksPath: string; hooks: HookInfo[] }>("hooks_list", { path }),
  hookSteps: (path: string) => invoke<HookStepsState>("hook_steps", { path }),
  saveHookSteps: (path: string, hook: StepHook, steps: HookStep[]) => invoke<HookStepsState>("hook_steps_save", { path, hook, steps }),
  setHookEnabled: (path: string, name: string, enabled: boolean) => invoke<void>("hook_set_enabled", { path, name, enabled }),
  commitWithHooks: (path: string, message: string, options: CommitOptions & { streamId?: string } = {}) => invoke<HookCommitResult>("commit_with_hooks", { path, message, ...options }),
  autolinks: (path: string) => invoke<{ rules: AutolinkRule[]; suggested: AutolinkRule[] }>("autolinks_get", { path }),
  setAutolinks: (path: string, rules: AutolinkRule[]) => invoke<void>("autolinks_set", { path, rules }),
  commitTemplates: (path: string) => invoke<CommitTemplate[]>("commit_templates", { path }),
  saveCommitTemplates: (templates: CommitTemplate[]) => invoke<void>("commit_templates_save", { templates }),
  forkPoint: (path: string, branch: string | null = null, base: string | null = null) => invoke<ForkPointInfo>("fork_point", { path, branch, base }),

  // Roadmap Tier 2
  // The repository's wiki (a second Git repository at <repository>.wiki.git).
  wikiStatus: (path: string) => invoke<WikiStatus>("wiki_status", { path }),
  wikiSetup: (path: string) => invoke<WikiStatus>("wiki_setup", { path }),
  wikiPage: (path: string, file: string) => invoke<{ file: string; title: string; text: string }>("wiki_page", { path, file }),
  wikiSave: (path: string, file: string, text: string, message: string | null = null) => invoke<WikiStatus>("wiki_save", { path, file, text, message }),
  wikiDelete: (path: string, file: string) => invoke<WikiStatus>("wiki_delete", { path, file }),
  wikiPull: (path: string) => invoke<WikiStatus>("wiki_pull", { path }),
  wikiPush: (path: string) => invoke<WikiStatus>("wiki_push", { path }),
  /** Who is working on what: recent authors, their branches, overlaps with your changes. */
  teamActivity: (path: string, days = 30) => invoke<TeamActivity>("team_activity", { path, days }),
  /** Your uncommitted changes, or your branch against the base, as patch text. */
  teamPatch: (path: string, kind: "working" | "branch") => invoke<{ name: string; text: string; files: number }>("team_patch", { path, kind }),
  predictConflicts: (path: string, mode: "merge" | "cherry-pick" | "revert" | "rebase", source: string, target: string | null = null) =>
    invoke<ConflictPrediction>("predict_conflicts", { path, mode, source, target }),
  cleanupCandidates: (path: string, target: string | null = null, staleDays = 90) => invoke<{ target: string; candidates: CleanupCandidate[] }>("cleanup_candidates", { path, target, staleDays }),
  cleanupBranches: (path: string, branches: string[], mode: "archive" | "delete") => invoke<string>("cleanup_branches", { path, branches, mode }),
  archivedBranches: (path: string) => invoke<Array<{ branch: string; sha: string; date: string }>>("archived_branches", { path }),
  restoreArchived: (path: string, branch: string) => invoke<void>("restore_archived", { path, branch }),
  stackParents: (path: string) => invoke<Record<string, string>>("stack_parents", { path }),
  setStackParent: (path: string, branch: string, parent: string | null) => invoke<void>("stack_set_parent", { path, branch, parent }),
  createStackedBranch: (path: string, parent: string, name: string) => invoke<void>("stack_create", { path, parent, name }),
  restack: (path: string, branch: string) => invoke<CommandResult>("stack_restack", { path, branch }),
  forkTree: (path: string) => invoke<ForkStatus[]>("fork_tree", { path }),
  forkDetectParent: (path: string, sub = "") => invoke<{ url: string; web: string; defaultBranch: string | null } | null>("fork_detect_parent", { path, sub }),
  forkAddUpstream: (path: string, sub: string, url: string, name = "upstream") => invoke<ForkStatus>("fork_add_upstream", { path, sub, url, name }),
  forkSync: (path: string, sub = "", push = false) => invoke<ForkSyncResult>("fork_sync", { path, sub, push }),
  forkSyncAll: (path: string, push = false) => invoke<ForkSyncResult[]>("fork_sync_all", { path, push }),
  forkMergeUpstream: (path: string, sub = "") => invoke<string>("fork_merge_upstream", { path, sub }),
  aiSettings: () => invoke<AiSettings>("ai_settings", {}),
  saveAiSettings: (update: AiSettingsUpdate) => invoke<AiSettings>("ai_settings_save", update),
  aiNetworkModels: (url: string, key?: string | null) => invoke<string[]>("ai_network_models", { url, key: key || null }),
  llmStatus: () => invoke<LlmStatus>("llm_status", {}),
  llmEngineAssets: () => invoke<{ build: string; assets: LlmEngineAsset[]; platform: string }>("llm_engine_assets", {}),
  llmInstallEngine: (asset: string) => invoke<LlmDownloadJob>("llm_engine_install", { asset }),
  llmRemoveEngine: (id: string) => invoke<void>("llm_engine_remove", { id }),
  llmDownloadModel: (url: string, name?: string | null) => invoke<LlmDownloadJob>("llm_model_download", { url, name: name || null }),
  llmDeleteModel: (name: string) => invoke<void>("llm_model_delete", { name }),
  llmCancelJob: (id: string) => invoke<void>("llm_job_cancel", { id }),
  llmStart: () => invoke<LlmServerState>("llm_server_start", {}),
  llmStop: () => invoke<LlmServerState>("llm_server_stop", {}),
  llmLog: () => invoke<string[]>("llm_server_log", {}),
  proofread: (text: string, languages: string[]) => invoke<{ corrected: string | null; source?: string; model?: string; notice?: string }>("proofread", { text, languages }),
  testAi: () => invoke<{ ok: boolean; message: string; source?: string; model?: string }>("ai_test", {}),
  profiles: (path: string | null) => invoke<{ profiles: IdentityProfile[]; effective: { name: string; email: string; origin: string } | null }>("profiles_list", { path }),
  saveProfile: (profile: { name: string; userName: string; userEmail: string; signingKey?: string; gpgFormat?: string }) => invoke<void>("profile_save", profile),
  deleteProfile: (name: string) => invoke<void>("profile_delete", { name }),
  applyProfile: (path: string | null, name: string, scope: "repo" | "folder", folder: string | null = null) => invoke<string>("profile_apply", { path, name, scope, folder }),
  detachProfile: (path: string, name: string) => invoke<void>("profile_detach", { path, name }),
  customCommands: () => invoke<CustomCommand[]>("custom_commands", {}),
  saveCustomCommands: (commands: CustomCommand[]) => invoke<void>("custom_commands_save", { commands }),
  runCustomCommand: (path: string, id: string, context: { sha?: string; branch?: string; files?: string[]; params?: Record<string, string> } = {}) =>
    invoke<CommandResult & { argv: string[] }>("custom_command_run", { path, id, ...context }),
  fileBlob: (path: string, revision: string, file: string) => invoke<FileBlob>("file_blob", { path, revision, file }),
  remoteHost: (path: string, remote = "origin") => invoke<RemoteHost | null>("remote_host", { path, remote }),
  prTemplate: (path: string) => invoke<string>("pr_template", { path }),
  createPullRequest: (path: string, request: { remote: string; token: string; head: string; base: string; title: string; description: string; draft: boolean; apiBase?: string; provider?: string }) =>
    invoke<{ number: number; url: string }>("pr_create", { path, ...request }),
  ciChecks: (path: string, sha: string, token: string, remote = "origin", apiBase?: string, provider?: string) =>
    invoke<{ state: string; checks: CheckRun[] }>("ci_checks", { path, sha, token, remote, apiBase, provider }),
  updateCheck: (force = false, prerelease = false) => invoke<UpdateCheck>("update_check", { force, prerelease }),
  updateDiff: (from: string, to: string) => invoke<UpdateDiff>("update_diff", { from, to }),
  updateInstall: (streamId?: string) => invoke<UpdateResult>("update_install", { streamId }),
  ciRuns: (path: string, target: CiTarget, query: { branch?: string | null; workflowId?: string | null; page?: number; limit?: number } = {}) =>
    invoke<{ runs: CiRun[]; capabilities: CiCapabilities; hasMore: boolean }>("ci_runs", { path, ...target, ...query }),
  ciLatest: (path: string, target: CiTarget, branch: string) => invoke<{ run: CiRun | null; system: string }>("ci_latest", { path, ...target, branch }),
  ciJobs: (path: string, target: CiTarget, runId: string) => invoke<CiJob[]>("ci_jobs", { path, ...target, runId }),
  ciLog: (path: string, target: CiTarget, runId: string, jobId: string) => invoke<string>("ci_log", { path, ...target, runId, jobId }),
  ciRunAction: (path: string, target: CiTarget, action: CiRunAction, runId: string, jobId?: string) => invoke<string>("ci_run_action", { path, ...target, action, runId, jobId }),
  ciWorkflows: (path: string, target: CiTarget) => invoke<CiWorkflow[]>("ci_workflows", { path, ...target }),
  ciDispatch: (path: string, target: CiTarget, workflowId: string, ref: string, inputs: Record<string, string>) => invoke<string>("ci_dispatch", { path, ...target, workflowId, ref, inputs }),
  rerunCheck: (path: string, check: CheckRun, token: string, remote = "origin", apiBase?: string, provider?: string) => invoke<string>("ci_rerun", { path, check, token, remote, apiBase, provider }),
  // GitHub (server/src/github.ts). ref: which remote, with its token.
  ghAccount: (server: GithubServerRef) => invoke<GithubAccount>("gh_account", server),
  ghTokenPage: (apiBase: string) => invoke<string>("gh_token_page", { apiBase }),
  ghRepos: (server: GithubServerRef) => invoke<GithubRepo[]>("gh_repos", server),
  ghSshKeys: (server: GithubServerRef) => invoke<SshKeyInfo[]>("gh_ssh_keys", server),
  ghSshUpload: (server: GithubServerRef, keyPath: string, title = "") => invoke<null>("gh_ssh_upload", { ...server, keyPath, title }),
  ghSshGenerate: (server: GithubServerRef, gitHost: string, writeConfig: boolean) => invoke<{ path: string; configured: boolean; note: string }>("gh_ssh_generate", { ...server, gitHost, writeConfig }),
  ghForks: (path: string, ref: GithubRemoteRef) => invoke<GithubForks>("gh_forks", { path, ...ref }),
  ghForkCreate: (path: string, ref: GithubRemoteRef, organization?: string) => invoke<GithubRepo>("gh_fork_create", { path, ...ref, organization }),
  ghPulls: (path: string, ref: GithubRemoteRef) => invoke<GithubPullSummary[]>("gh_pulls", { path, ...ref }),
  ghPull: (path: string, ref: GithubRemoteRef, number: number) => invoke<GithubPullDetail>("gh_pull", { path, ...ref, number }),
  ghPullUpdate: (path: string, ref: GithubRemoteRef, number: number, patch: { title?: string; body?: string; state?: "open" | "closed"; labels?: string[]; assignees?: string[]; milestone?: number | null; addReviewers?: string[]; removeReviewers?: string[] }) => invoke<null>("gh_pull_update", { path, ...ref, number, patch }),
  ghComment: (path: string, ref: GithubRemoteRef, number: number, body: string) => invoke<null>("gh_comment", { path, ...ref, number, body }),
  ghReview: (path: string, ref: GithubRemoteRef, number: number, event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT", body: string) => invoke<null>("gh_review", { path, ...ref, number, event, body }),
  ghMerge: (path: string, ref: GithubRemoteRef, number: number, method: "merge" | "squash" | "rebase", title?: string) => invoke<string>("gh_merge", { path, ...ref, number, method, title }),
  ghPullCheckout: (path: string, remote: string, number: number, headRef: string, sameRepo: boolean) => invoke<string>("gh_pull_checkout", { path, remote, number, headRef, sameRepo }),
  ghIssues: (path: string, ref: GithubRemoteRef, query: string) => invoke<{ total: number; items: GithubIssueSummary[] }>("gh_issues", { path, ...ref, query }),
  ghIssue: (path: string, ref: GithubRemoteRef, number: number) => invoke<GithubIssueDetail>("gh_issue", { path, ...ref, number }),
  ghIssueUpdate: (path: string, ref: GithubRemoteRef, number: number, patch: { title?: string; body?: string; state?: "open" | "closed"; labels?: string[]; assignees?: string[]; milestone?: number | null }) => invoke<null>("gh_issue_update", { path, ...ref, number, patch }),
  ghAttach: (path: string, ref: GithubRemoteRef, file: { name: string; type: string; base64: string }) => invoke<{ url: string; markdown: string; path: string }>("gh_attach", { path, ...ref, ...file }),
  ghIssueCreate: (path: string, ref: GithubRemoteRef, issue: { title: string; body: string; labels: string[]; assignees: string[] }) => invoke<{ number: number; htmlUrl: string }>("gh_issue_create", { path, ...ref, ...issue }),
  ghRepoOptions: (path: string, ref: GithubRemoteRef) => invoke<GithubRepoOptions>("gh_repo_options", { path, ...ref }),
  ghIssueBranch: (path: string, name: string, base: string, issueUrl: string) => invoke<null>("gh_issue_branch", { path, name, base, issueUrl }),
  ghIssueBranches: (path: string) => invoke<Record<string, string>>("gh_issue_branches", { path }),
  hostingConnections: () => invoke<HostingConnection[]>("hosting_connections", {}),
  /** token: a new token to remember on the server; null forgets it. */
  hostingConnectionSave: (host: string, update: { insecureTls?: boolean; caFile?: string; timeoutSeconds?: number; gitUsername?: string; token?: string | null }) => invoke<HostingConnection>("hosting_connection_save", { host, ...update }),
  hostingConnectionRemove: (host: string) => invoke<null>("hosting_connection_remove", { host }),
  hostingConnectionTest: (host: string, provider: string, apiBase: string, token: string) => invoke<{ ok: boolean; user: string | null; message: string }>("hosting_connection_test", { host, provider, apiBase, token }),

  // Roadmap Tier 3
  createAgentWorktree: (path: string, name: string, base: string, location: string | null = null) => invoke<{ path: string; branch: string }>("agent_worktree_create", { path, name, base, location }),
  removeAgentWorktree: (path: string, worktree: string, deleteBranch: boolean, force = false) => invoke<string>("agent_worktree_remove", { path, worktree, deleteBranch, force }),
  gitflowConfig: (path: string) => invoke<GitflowConfig>("gitflow_config", { path }),
  /** What these reads last answered for `path` (shown at once on a tab switch). */
  known: {
    submoduleTree: (path: string) => lastKnown<SubmoduleTree>("submodule_tree", { path }),
    refGroups: (path: string) => lastKnown<RefGroups>("reference_groups", { path }),
    remotes: (path: string) => lastKnown<RemoteRecord[]>("repository_remotes", { path }),
    stackParents: (path: string) => lastKnown<Record<string, string>>("stack_parents", { path }),
    gitflowConfig: (path: string) => lastKnown<GitflowConfig>("gitflow_config", { path }),
    forkTree: (path: string) => lastKnown<ForkStatus[]>("fork_tree", { path }),
  },
  gitflowInit: (path: string, config: Partial<GitflowConfig>) => invoke<string>("gitflow_init", { path, config }),
  gitflowStart: (path: string, type: FlowType, name: string, base: string | null = null) => invoke<string>("gitflow_start", { path, type, name, base }),
  gitflowFinish: (path: string, type: FlowType, name: string, tagMessage: string | null = null, keepBranch = false) => invoke<string>("gitflow_finish", { path, type, name, tagMessage, keepBranch }),
  explain: (path: string, kind: ExplainKind, ref: string | null = null, base: string | null = null) => invoke<{ text: string; source: "ollama" | "network" | "llamacpp" | "claude" | "local-rules"; title?: string; model?: string }>("ai_explain", { path, kind, ref, base }),
  treemap: (path: string, revision = "HEAD", days = 90) => invoke<{ revision: string; files: Array<{ path: string; size: number; churn: number; commits: number }>; truncated: boolean; days: number }>("repo_treemap", { path, revision, days }),
  sparseStatus: (path: string) => invoke<{ enabled: boolean; cone: boolean; patterns: string[] }>("sparse_status", { path }),
  sparseAction: (path: string, action: "set" | "add" | "reapply" | "disable", patterns: string[] = []) => invoke<CommandResult>("sparse_action", { path, action, patterns }),
  notes: (path: string, commit: string) => invoke<string>("notes_get", { path, commit }),
  setNotes: (path: string, commit: string, text: string) => invoke<void>("notes_set", { path, commit, text }),

  // TortoiseGit explorer
  explorerList: (path: string, dir: string) => invoke<ExplorerListing>("explorer_list", { path, dir }),
  explorerAction: (path: string, request: ExplorerActionRequest) => invoke<ExplorerActionResult>("explorer_action", { path, ...request }),
  resolveShellPaths: (paths: string[]) => invoke<{ root: string; paths: string[]; isDir: boolean[]; directory: string }>("resolve_shell_paths", { paths }),
  explorerProperties: (path: string, file: string) => invoke<ExplorerProperties>("explorer_properties", { path, file }),
  explorerDiffFiles: (path: string, left: string, right: string) => invoke<FilePairDiff>("explorer_diff_files", { path, left, right }),
  explorerFileSides: (path: string, file: string, mode: "working" | "previous") => invoke<FileSides>("explorer_file_sides", { path, file, mode }),
  explorerDiffPrevious: (path: string, file: string) => invoke<PreviousVersionDiff>("explorer_diff_previous", { path, file }),
  explorerPatch: (path: string, files: string[]) => invoke<{ name: string; text: string }>("explorer_patch", { path, files }),
  explorerOpen: (path: string, file: string, mode: "open" | "reveal" | "terminal") => invoke<string>("explorer_open", { path, file, mode }),
};
