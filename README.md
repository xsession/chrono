# Chrono Next

A Git client with a web build, an Electron desktop build, and an Android
companion, all driven by one TypeScript codebase (Node HTTP server + React UI).
Rewritten from the original Tauri/Rust stack to pure TypeScript.

| | |
|---|---|
| ![Graph view with two repository tabs, branch/tag column and author nodes](docs/screenshots/multi-repo-tabs.jpg) | ![Codebase landscape map of Renode](docs/screenshots/landscape-map.jpg) |
| Graph, with one tab per open repository | [Landscape map](#codebase-landscape-map): the code as terrain |
| ![Submodule mind map](docs/screenshots/submodule-mind-map.jpg) | ![TortoiseGit-style explorer with its right-click menu](docs/screenshots/explorer.jpg) |
| [Submodule mind map](#large-multi-repo-trees-submodules) | [TortoiseGit explorer](#tortoisegit-explorer) |
| ![Forks and upstreams of Renode and its submodules](docs/screenshots/forks.jpg) | ![The terminal UI](docs/screenshots/tui.png) |
| [Forks and upstreams](#forks-and-upstreams) | [Terminal UI](#terminal-ui-chrono-tui) |

## See it in action

| | |
|---|---|
| ![Clicking a commit shows its details and diff; the search box filters by author](docs/gifs/graph-browse.gif) | ![Staging two files, committing, then undoing the commit](docs/gifs/stage-commit.gif) |
| Browse history and search it | Stage, commit, and undo any step |
| ![Dragging a branch onto main offers merge, rebase or fast-forward](docs/gifs/drag-merge.gif) | ![Opening Forks & upstreams from the command palette and syncing every fork](docs/gifs/command-palette.gif) |
| Merge or rebase by drag and drop | Command palette, and fork sync in one click |
| ![Explorer with Git status columns and the right-click Git menu](docs/gifs/explorer.gif) | ![The submodule list, then the mind map of the same tree](docs/gifs/submodule-map.gif) |
| TortoiseGit-style explorer | Submodule list and mind map |

The same clips with title cards make an [80-second video tour](docs/video/chrono-tutorial.mp4).

## Documentation

- [Tutorial](docs/TUTORIAL.md): a hands-on walk through every feature, on a
  practice repository with a fork and a submodule that you create in a minute.
- [Theory of operation](docs/THEORY_OF_OPERATION.md): how Chrono works inside:
  processes, transport, git lanes, state, live changes, undo, nested commits,
  forks, the AI assistant and llama.cpp, the landscape map, security.
- [Releasing](docs/RELEASING.md): versions, installers and release builds.

## Stack

- Node.js 22+ (runs the TypeScript backend directly via native type-stripping — no build step for the server)
- React 19 + TypeScript
- Vite (frontend dev server + production build)
- Electron (optional desktop shell)
- Capacitor 8 (optional Android companion, Android 7.0 and newer)
- Native Git CLI on the server host (all git logic is TypeScript wrappers over `git`)

## Architecture

```
Browser (React 19)  ──WebSocket /api/rpc──────▶  Node server (TypeScript)
                    (fallback: POST /api/<command>)   └──▶ git CLI, one lane per repository
   dev: Vite :1420 proxies /api :1421
   prod: server :1421 serves dist/ directly
```

- API calls share one WebSocket (`server/src/rpc.ts`). Browsers allow only six
  HTTP connections per host, so a slow repository could otherwise stall every
  other tab. Each request has an id and can be cancelled. Plain HTTP POST is
  the fallback when the socket is unavailable.
- Every repository gets its own git lane (`server/src/lib/git.ts`): a bounded
  pool of git processes, so one repository never queues behind another.
  Identical reads that run at the same time share one process, but never
  across a write. Reads for a tab you have left are killed; writes never are.
- Switching tabs reloads nothing when nothing changed. The server watches
  every open tab's repository, and the client keeps what it read from each
  one until the watcher reports a change, a write is sent, or you refresh
  (F5). Going back to an unchanged tab asks the server nothing; a tab whose
  repository changed while it was in the background reloads on return. This
  needs file events: a repository the server can only poll is reloaded on
  every switch, as before.

- `server/` — the full TypeScript backend. Every former Tauri command is now a
  `POST /api/<command>` route (see `server/index.ts` for the route table).
  - `server/src/lib/git.ts` — git CLI wrapper + log/numstat parsers
  - `server/src/backend.ts` — summary, history, status, branches, stage, commit,
    fetch/pull/push, clone, branches, workflows (worktrees, stashes, bisect, …)
  - `server/src/operationState.ts` — merge/rebase/cherry-pick/revert detection + continue/skip/abort
  - `server/src/conflictCenter.ts` — three-way Conflict Center (index stages 1/2/3)
  - `server/src/rebasePlanner.ts` — interactive rebase planner (pick/reword/edit/
    squash/fixup/drop, `--update-refs`, todo injected via GIT_SEQUENCE_EDITOR)
  - `server/src/insights.ts` — search, compare, range-diff review, repository
    health, file/line history, blame, contributors, worktrees
  - `server/src/commitWriter.ts` — staged-diff commit drafting through the AI
    assistant, with a deterministic offline fallback
  - `server/src/ai.ts` — AI assistant providers (self-hosted llama.cpp, a
    network server, Ollama, Claude through the Anthropic SDK, off) and their
    settings in `CHRONO_CONFIG_DIR/ai.json`
  - `server/src/localLlm.ts` — self-hosted llama.cpp: build and model
    downloads, the `llama-server` process
  - `server/src/nestedCommit.ts` — staging into submodules and committing
    through nested submodules, deepest first
  - `server/src/repoWatch.ts` — file-system watchers behind live changes
  - `server/src/forks.ts` — forks and upstreams for the repository and every submodule
  - `server/src/provider.ts` — pull requests (GitHub/GitLab/Gitea/Forgejo)
    with the Git Intelligence pull-request triage tab and remote auto-detection
  - `server/src/workspaces.ts` — workspace persistence (`~/.chrono-next/workspaces.json`)
  - `server/src/submodules.ts` — recursive submodule tree, bulk actions, foreach, manifest
  - `server/src/landscape.ts` — source scan behind the landscape map (parsers in `landscapeParse.ts`; recent changes for the heatmap in `landscapeRecent.ts`)
  - `server/src/folders.ts`, `server/src/trust.ts` — in-app folder picker, `safe.directory` trust
- `tui/` — the terminal UI (`tui/main.ts`), launcher `bin/chrono-tui.mjs`.
- `src/` — the React UI.
  - `src/graph.ts` — commit-graph layout engine (topological depth + lane
    assignment), unit-tested in `tests/graph-layout.test.ts`.
  - `src/components/CommitGraph.tsx` — History timeline: real branch/merge
    connections, branch-name chips, HEAD marker, filtered-history gaps.
  - `src/submoduleStaging.ts` — which changed submodules count as staged (shared
    by the commit panel and the Changes view).
- `electron/` — desktop shell. Spawns the backend itself on a random port
  from 14210 upwards (no separate server needed).
- `android/` — Capacitor companion. A client that connects to a running Chrono
  server over HTTPS (enter its address via the Backend button in the app).

## Prerequisites

- Node.js 22+
- Git 2.38+ recommended (required for rebase `--update-refs`)
- Electron desktop: nothing extra (the starter installs it)
- Android companion: JDK 21+ (Capacitor 8) and the Android SDK

The Git Intelligence view includes offline history search/compare/range review,
repository-health, file history/blame/contributor/activity views plus a
provider-aware pull-request triage surface. Range review compares two patch
series versions from a common base using Git's native `range-diff`; health
metrics are read-only until an explicit object scan is requested.
It detects SSH and HTTPS remotes, supports GitHub, GitLab, Gitea, Forgejo and
self-hosted Bitbucket Server / Data Center,
and keeps entered provider tokens for the browser session only. File history now includes a
revision viewer with previous/next navigation, root-revision previews and
unified two-revision diffs. The Changes view also has a local commit-writing
assistant: it uses the AI provider chosen in *Repository settings → AI
assistant* (a local Ollama model, the default, or Claude through the Anthropic
API) and otherwise creates a conservative offline draft from the staged index. Drafts support
Conventional Commit or plain imperative style plus safe `#123`/`PROJECT-123`
issue references. The Worktrees view reports dirty-file and conflict counts
for every linked checkout and can open a selected worktree. Changes also
supports selecting individual unstaged text hunks for the index, while commit
quality checks provide live subject/style/reference feedback without blocking
manual commits. Set
`CHRONO_LOCAL_AI_MODEL` to change the default model (`qwen2.5:3b`).

History also supports persisted graph scope (all refs, current branch, or a
local branch) and guarded reset-to-selected-commit actions for soft, mixed and
hard reset modes. The History graph also provides persisted per-reference
visibility controls for hiding or soloing local and remote branches. Large
history windows keep their complete graph layout and page navigation while
mounting only an overscanned viewport of rows, so thousands of commits remain
comfortable to browse.

## GitKraken-style workspace

The Graph view follows GitKraken's layout:

- **Toolbar:** repository and branch pickers, Undo / Redo, Pull▾ (Fetch All, fast-forward if possible, fast-forward only, rebase; the checked mode becomes the default), Push▾ (set upstream, with tags, force-with-lease), Branch, Stash, Pop, Explorer, Terminal and Search.
- **Left panel:** LOCAL (folder-grouped, ahead/behind counts), REMOTE (per remote, add/edit/prune/remove), WORKTREES, STASHES (shows a stash's files inline), TAGS, SUBMODULES and PULL REQUESTS. It has a filter and full context menus. Drag a branch onto another branch to merge, rebase, fast-forward or reset it.
- **Tags:** a tag's menu can push it, or *Force push* it: Chrono first shows
  which commit the remote tag points at, and the push only replaces it if it
  is still that tag (`--force-with-lease`). The TAGS header menu pushes all
  tags, force pushes all tags, or fetches tags with overwrite
  (`git fetch --tags --force`), for when someone else moved a tag.
- **Line-level staging:** clicking a file in the WIP panel opens its diff with *Unstaged* and *Staged* tabs. Click, drag or Shift+click to select lines, then *Stage lines* / *Unstage lines* / *Discard lines*, or act on a whole hunk. Keys: S stages, U unstages, Esc clears, Ctrl+A selects all. Chrono builds a patch from just the selected lines and applies it with `git apply --recount`. This also works for untracked files and files without a trailing newline, and a diff that changed meanwhile is refused.
- **`// WIP` node:** sits above the newest commit. Clicking it opens the commit panel: Unstaged and Staged lists (path or tree view), stage/unstage all, per-file menus (discard, stash, ignore, history, show in Explorer), a summary with a 72-character counter, a description, amend, sign-off and AI draft. Ctrl+Enter commits.
- **Undo / Redo** (Ctrl+Z / Ctrl+Y): the server records the effect of each Chrono action on branches and HEAD (commit, checkout, branch create/delete, reset, merge, pull, cherry-pick, revert). Undo restores the previous state, using `reset --soft` for commits and `reset --keep` otherwise. Redo re-applies it. Both refuse to run if the repository was changed outside Chrono in the meantime. The journal is saved to `undo-journal.json` in the config directory, so it survives server restarts.
- **Compare two commits:** select a commit, then Ctrl+click (⌘+click) another. The right panel lists the files that differ between them and clicking a file shows its diff over the graph.
- **Author nodes:** each commit node carries the author's initials on a colour derived from their email; merges stay small dots and HEAD has a dashed ring.
- **Graph colours:** every column of the graph has its own colour, in the order of the colour wheel, and a line keeps the colour of the column it runs in. A band in that colour runs from each node to the commit's text, so a row and its node read as one.
- **Labels:** a commit shows every branch and tag that points at it when the Branch / Tag column has room, and "+n" for the rest. The column widens by itself for the row with the most labels, using only room the commit text can spare; drag its edge for a fixed width, double-click the edge to let it size itself again.
- **Branch / Tag column:** the branches and tags pointing at a commit sit on its row as a pill in the lane colour, joined to the node by a line. A local branch and its remote-tracking twin share one pill. Drag the graph column narrower to clip the outer lanes; double-click the grip to fit the graph again.

## Opening repositories and tabs

- **Folder picker:** Open, Open in new tab, Clone → Browse… and Settings → Apply to folder use
  Chrono's own picker. It lists folders through the server, so it works in the
  web build and on a remote server too. Folders that are Git repositories carry
  a `git` badge. You can type a path or `~`, filter by typing, use the arrow
  keys and Backspace, show hidden folders, and jump to Home, Computer and
  mounted drives. The desktop app also offers the system dialog.
- **Repositories owned by another user:** git refuses these ("dubious
  ownership"), which is common on shared or NTFS drives. Chrono shows a banner
  that explains why. *Trust this folder* adds it to `safe.directory` in your
  global git config. Its submodules, nested ones included, are trusted with
  it: Chrono's own git commands inside a trusted folder allow them for that
  command only, without more entries in your git config.
- **Tabs:** each open repository is a tab. Switching shows the tab's last state
  at once and refreshes it in the background ("Updating…" in the status bar),
  so even a repository whose `git status` takes a minute switches instantly.
  Drag a tab to reorder it (or press Ctrl+Shift+←/→). Close it with its ×, a
  middle click, Delete, or the right-click menu, which also has *Close other tabs*.
- **Local repositories** (the expanded sidebar): clicking one opens it in a
  tab. Drag entries to reorder them (or Alt+↑/↓), remove one with its ×, a
  middle click, Delete or the right-click menu, and empty the list with
  *Clear* (click twice to confirm). Only the list changes; nothing on disk is
  touched. Every repository you open is added to it.
- **Live changes:** the server watches each open repository, so edits made in an
  editor, a terminal or another tool show in the Changes list and the graph's
  WIP row within about 0.1–0.2 s. Commits, checkouts, fetches and rebases made
  elsewhere also reload the graph. Only folders git cares about are watched, so
  ignored trees like `node_modules` cost nothing. If the system runs out of
  inotify watches (`fs.inotify.max_user_watches`), Chrono checks `git status`
  now and then instead (resting 40 times as long as a scan took, at
  most a minute). A stream of changes is reported ever less often, up to 5 s apart.
- **Resizable layout:** drag the edges of the branches panel, the commit details
  panel, the Explorer folder tree and every column header (Graph, Commit, Author,
  Date, Changes, SHA, and the Explorer list columns). Double-click an edge to
  restore its default. Widths are remembered.

| | |
|---|---|
| ![In-app folder picker](docs/screenshots/folder-picker.jpg) | ![Trust banner for a repository owned by another user](docs/screenshots/trust-banner.jpg) |

## Large multi-repo trees (submodules)

The **Submodules** view is built for trees like Renode: dozens of submodules,
nested several levels deep.

- **List or mind map.** The list shows every submodule with its status,
  checked-out commit, tracking branch and remote. The mind map puts the
  superproject in the middle and balances top-level submodules left and right
  by size; edges and nodes are coloured by state. Each node shows the branch
  its submodule is on, or "detached @ commit" (in orange) when it is on no
  branch, or "not checked out". Branches can be collapsed,
  and a badge shows how many nested submodules need attention. Big trees start
  folded below level 1. Click a node for its details: status, checkout,
  tracking branch, nesting and remote.
- **Filters:** all, needs attention, changed, moved, not initialised and
  *behind branch*: submodules whose tracking branch (`branch` in `.gitmodules`,
  else `origin/HEAD`) has commits the pinned commit lacks.
- **Bulk actions on a selection** (checkboxes, Ctrl/Shift+click, *Select with
  nested*, *Select needing attention*): Fetch, Update, Update to remote, Pull,
  Push (nested submodules first; detached ones are skipped); Update also
  initializes the submodules nested in each selected one,
  Attach to branch (moves a detached HEAD onto the matching branch),
  Record pointer, and *Run command…*, a `foreach` that runs a shell command in
  each submodule with `$sm_path`, `$sha1` and `$toplevel` set. They run one
  nesting level at a time, several at once. Results list per submodule, with
  *Select the ones not done* to retry.
- **Merge or rebase one branch in many submodules:** *Merge / rebase…* for a
  selection (or the right-click menu) is for work that lives on the same
  branch name in several submodules. Pick the branch and where it goes: a
  branch by name, or *the default branch of each*, which is `main` in one
  submodule and `master` in another. The preview says for every submodule
  what will happen: how many commits, fast-forward or merge commit, which
  files would conflict, or why it is skipped (no such branch, uncommitted
  changes, an operation in progress). A submodule that conflicts is put back
  as it was, unless you choose to leave the conflict open and resolve it in
  that submodule. Optionally the new commits are staged in the superproject.
- **Submodules stay on their branches.** `git submodule update` always
  leaves a detached HEAD. After every clone, pull with submodules, update,
  *Update all* or *Update to remote*, and before pushing or pulling
  submodules (*Push with submodules*, and each submodule's or all
  submodules' Push and Pull), Chrono puts each submodule whose
  commit is a branch tip back on that branch: a local branch pointing at it,
  the tracked branch when its remote tip is that commit (fast-forwarding a
  local branch that is only behind), or a new local branch tracking a remote
  one. The commit and files never change; a commit that is no branch's tip
  stays detached.
- **Recursive clone, pull, push and update.** Cloning initializes every
  submodule, nested ones included (a checkbox in the Clone dialog turns it
  off). The Pull menu has *Include submodules (recursive)*, on by default:
  pull and fetch then go into every submodule, and after the
  merge each one is initialized and checked out at the commit the
  superproject records (`git submodule update --init --recursive`). Choose
  *Pull and keep local submodules* to fast-forward the parent while preserving
  existing submodule checkouts and staged pointers. With recursive submodules
  on, Push first pushes every submodule, deepest first, each to its own
  upstream, then pushes the parent with `--recurse-submodules=check`, so the
  commits the parent points to are on a remote before it is published. A
  submodule on a detached commit that no remote has stops the push before
  anything is sent. *Push with submodules* in the Push menu does this once,
  and so does a plain Push when git is configured with
  `push.recurseSubmodules=on-demand` or `submodule.recurse=true`. Tag pushes
  and remote deletes never go into submodules. The Pull menu and the SUBMODULES section's
  right-click menu can also *Initialize & update* all submodules, or move
  them to their remote branch tips; that menu pulls or pushes every
  submodule, and each row's menu pulls or pushes one.
- **Push with submodules checks first.** Before anything is pushed, Chrono
  looks for submodules the push would fail on: a branch behind its remote
  (it says how many commits each side has, and whether your commits are
  already on the remote with the same changes), unpushed work on no branch,
  or a project pointer at a commit no longer on any branch. A dialog explains
  each one, says whether it blocks the project's push, and offers fixes:
  *Rebase onto remote*, *Use remote*, *Merge remote*, *Force push mine*
  (with lease), *Create branch…*, or stage / commit the current pointer.
  Rebases and merges stop and undo themselves on a conflict. After each fix
  it checks again; *Push* is ready once nothing is left (*Push anyway* is
  always there). Submodules with nothing new are never pushed, so
  read-only upstream repositories are not touched.
- **Add a submodule** with the **+** on the SUBMODULES section, *Add
  submodule…* in the submodule map, *Submodule Add…* in the explorer's menu,
  or the command palette. Give the repository's URL (or a local folder), the
  folder it goes in (empty: its own name; `libs/` means inside `libs`) and
  optionally the branch to follow. It is cloned with its own submodules, and
  the result is staged with `.gitmodules` for you to commit.
- **Fix detached HEADs:** *Fix detached HEADs…* in the submodule view (also the ⚠ counter on the SUBMODULES section, the right-click menus, and *Fix detached…* for a selection) lists every submodule that is on no branch and what can be done: switch to the branch that points at it, create the local branch for a remote one, or move a branch up to commits made while detached. Those fixes never change what is checked out and are ticked for you. Checking out a branch tip when the submodule is behind is offered but never ticked, and commits that are on no branch get a new branch. Each fix is checked again before it runs.
- **Work inside submodules is protected.**
  - Before anything checks out another commit in a submodule (pull with
    submodules, update, *Update to remote*), commits on a detached HEAD that
    no branch, tag or remote holds are kept on a branch `chrono/kept-<commit>`.
  - Staging a submodule from the parent is refused while it has unresolved
    conflicts (it would mark them resolved), unstaging never ends a merge
    under way inside it, and a commit from the parent does not conclude a
    submodule's merge, rebase, cherry-pick or revert.
  - A commit made in a detached submodule goes on the branch whose tip it
    sits on (the tracked branch first), not on no branch.
  - *Discard* on a submodule row resets the submodule to the commit the
    repository records (uncommitted changes and untracked files inside are
    deleted, nested submodules too; commits made there stay on their
    branch). *Discard all* says so and does the same for changed submodules.
- **Remove a submodule** from the SUBMODULES section's or the submodule
  map's right-click menu (*Remove from repository…*). It unregisters the
  submodule, removes its folder, its `.gitmodules` entry (the file itself
  when it was the last one) and its repository data in `.git/modules`, and
  stages the removal in the parent repository for you to commit; nested
  submodules go with it. The confirmation lists any work that exists
  nowhere else (uncommitted or untracked files, commits on no remote,
  stashes, in it or any nested submodule); then it removes only when you
  confirm losing that work.
- **Manifest:** export every submodule's path, URL, commit and branch as JSON
  (copy or download), to record or reproduce a tree's exact state.
- **Commit through submodules, at any depth.** Staging a submodule from its
  parent stages the changes inside it (nested submodules too), and
  committing from the parent first gives every submodule with staged changes
  a normal commit, deepest first; each parent then records its child's new
  commit id and is committed itself. Nothing is left "-dirty". The commit box
  lists which submodules will be committed. A detached submodule whose commit
  is the tip of exactly one branch is put back on that branch first; otherwise
  Chrono warns that the commit is on a detached HEAD. A failing hook stops at
  that submodule, says which one, and offers the usual *Commit anyway*.

| | |
|---|---|
| ![Submodule mind map with node details](docs/screenshots/submodule-mind-map.jpg) | ![Submodule list with bulk actions](docs/screenshots/submodule-bulk-actions.jpg) |

## Updates

A few seconds after it starts, Chrono asks GitHub for its newest release
(at most every six hours; *Check for Chrono updates* in the command palette
asks right away). When there is a newer one, a window shows the installed
and the new version number and what changed between them: the release notes
of every release in between, the commits, and the changed files with their
added and removed lines, with a link to the full diff on GitHub.

**Update** does what fits how this Chrono was installed:

| Installed as | What Update does |
|---|---|
| git checkout (`./starter-electron.sh`) | fast-forwards to the release tag (refuses with uncommitted changes or own commits), runs `npm install` if the lock file changed, rebuilds the UI, restarts |
| AppImage | downloads the new AppImage, puts it in place of this one, restarts |
| .deb / .rpm / .pacman | downloads the package and installs it with `pkexec` (the system asks for your password), restarts |
| Windows installer | downloads and starts the new installer; Chrono closes |
| Windows portable, macOS, Linux .tar.gz | downloads the new file (and opens the disk image); the last step is yours |
| server / Docker | shows the `docker pull` or download to use |

Downloads are checked against the release's `SHA256SUMS.txt`, and the
progress shows in the live output. *Skip this version* hides that release;
the checkbox in the window turns the check at start off.

## CI monitoring

The **CI / Actions** view (sidebar, or *CI* in the command palette) watches
the CI of the repository's remote, for every hosting provider:

| | GitHub Actions | GitLab CI/CD | Gitea / Forgejo Actions | Bitbucket Pipelines | Bitbucket Server |
|---|---|---|---|---|---|
| Runs of a branch or all branches | ✓ | ✓ | ✓ | ✓ | build statuses per commit |
| Jobs, steps, logs | ✓ | ✓ (with stages) | ✓ (Gitea 1.24+) | ✓ | links to the builds |
| Re-run all / failed / one job | ✓ | ✓, and start manual jobs | in the browser | run again | — |
| Cancel | ✓ | ✓ | in the browser | stop | — |
| Start a run by hand | workflow_dispatch with inputs | pipeline with variables | workflow_dispatch with inputs | branch or custom pipeline with variables | — |

- Runs refresh every 10 s while one is going (every minute otherwise), and a
  run that finishes is announced; logs of running jobs follow along. Logs
  lose colour codes and timestamps, error and warning lines are marked, and
  they can be filtered and copied.
- *Run workflow…* reads the inputs from the workflow files in the
  repository: `workflow_dispatch` inputs (GitHub, Gitea), `.gitlab-ci.yml`
  variables with a description, and `bitbucket-pipelines.yml` custom
  pipelines and their variables.
- The toolbar shows a **CI** badge with the latest run of the current branch
  when a token for the host is set, and tells you when it finishes.
- Reading public GitHub runs needs no token; private repositories and every
  action need one (Settings → Hosting connections, or *Set token…*). GitHub
  tokens need the `workflow` scope to re-run, cancel or start runs.

## Git LFS

The **Git LFS** view (sidebar, or *Git LFS* in the command palette) shows:

- **Status:** the git-lfs version, how many files are stored in LFS and their
  total size, how many are not downloaded, and the size of the local store.
  If the repository uses LFS but git-lfs is missing, Chrono says so when the
  repository opens and explains how to install it.
- **Automatic setup** (on by default; *Set up & download automatically* in
  the view): when you open or clone a repository that uses LFS and LFS is
  not set up in it, Chrono runs `git lfs install --local` and then
  `git lfs pull`, so LFS files hold their content instead of pointers, also
  when git-lfs was never configured globally. Repositories without LFS
  patterns are left alone. With it off, *Set up LFS* does the first step.
- **Tracked patterns** from every `.gitattributes`, with *lockable* marked.
  Track a new pattern (optionally lockable) or untrack one; common binary
  types are one click away.
- **Files** matched by a pattern: size and state (downloaded, not
  downloaded, pointer still in the folder, or *stored in git* when it was
  committed before the pattern existed). Select files to download, lock,
  unlock or convert them to LFS (`git add --renormalize`, then commit).
- **Locks** from the server, with Unlock and Force unlock.
- Fetch, Pull, Push objects and Prune for the whole repository, with live
  output.

Reading needs no git-lfs: patterns come from `.gitattributes` and pointers
from the index. Image diffs show the real image of an LFS file once it is in
the local store. The explorer's LFS menu links to the view.

## Forks and upstreams

Chrono treats a checkout as a fork when its copy is `origin` and the original
is another remote: `upstream`, or any other remote holding a repository of the
same name. That works for the repository and for every submodule (patched
dependencies are often forks), at any depth.

- **Forks & upstreams** view (sidebar, or the command palette): every
  repository in the tree with your copy, its upstream, and how far the default
  branch, your fork on the server and the current branch are behind. Actions:
  *Find / add upstream…* (looks up the parent on GitHub, GitLab or Gitea),
  *Sync* (fetch upstream, fast-forward the default branch, even when it is not
  checked out), *Sync & push* (also update your fork on the server), *Sync all
  forks*, *Merge upstream* into the current branch, and *PR to upstream*.
  Sync never rewrites history: a default branch with its own commits is left
  alone and says so.
- **Everywhere else:** a ⑂ pill in the toolbar (⑂ ↓n when behind, opens the
  view), `⑂ your fork` / `⑂ upstream ↓n` on the remotes in the left panel, and
  ⑂ badges on submodules in the left panel, the Submodules list, its details
  and the mind map.
- **Terminal UI:** ⑂ in the status panel, a forks table in the status view,
  and `F` syncs every fork in the tree.

Syncing a submodule moves its checkout, so the parent then shows it as
changed: commit that to record the new commit id.

![Forks & upstreams: Renode is 720 commits behind renode/renode, its submodules are listed under it](docs/screenshots/forks.jpg)

## GitHub integration

Connect once in **Settings → Hosting connections**: **Connect to GitHub…** opens
GitHub's page for a new personal access token with the scopes Chrono needs
pre-selected (repo, read:org, workflow, admin:public_key); paste it back and
Chrono remembers it on this computer. GitHub Enterprise works the same way
(set the host's provider to GitHub). Then:

- **SSH keys**: see which keys in `~/.ssh` are on your account, add one with a
  click, or **Generate SSH key and add to GitHub**.
- **Clone**: browse and search your GitHub repositories in the Clone dialog.
- **Remotes and forks**: the **+** on REMOTE finds your fork of the repository
  (or forks it on GitHub and adds it), lists other forks, and your own
  repositories, over HTTPS or SSH.
- **Pull requests** (left panel): open one to edit the title, description,
  reviewers, assignees, labels and milestone; comment, approve or request
  changes; merge (merge, squash or rebase); check its branch out; see its
  build status. Drag a branch onto another (or a remote branch) and pick
  **Start a pull request**; new pull requests can get reviewers, assignees
  and labels right away.
- **Issues** (left panel): filter with GitHub's search syntax
  (`is:open assignee:@me label:bug`, or the presets in the right-click menu),
  open, edit, comment, close, create, and **create a branch for an issue**:
  the branch shows the issue's number and opens it.

## Several git identities

Save identity profiles (name, email, signing key) in *Repository settings →
Identity & signing*, then attach one to a repository or to a whole folder;
Chrono adds a git `include`, so the CLI and other tools commit as that person
too. For a one-off, **Commit as** in the commit box picks a profile for this
commit (and the next ones in this repository while it stays chosen), for the
repository and every submodule committed with it. *Always use here* turns the
choice into the repository's identity.

![Commit box: a staged submodule is committed first, then the parent; Commit as picks an identity profile](docs/screenshots/commit-nested.jpg)

## Terminal UI (chrono-tui)

For people who work in the terminal, or only have one (SSH, servers): a
keyboard-driven interface in the style of lazygit, running the same backend as
the desktop app, so nested submodule commits, the undo journal, hooks, AI
commit drafts and live refresh all work there too. No extra dependencies.

```bash
npm run tui -- /path/to/repo     # from a checkout (or: npm link, then chrono-tui)
chrono-tui [repository]          # after install-linux.sh (~/.local/bin) or install-windows (chrono-tui.cmd)
```

Panels: **1** status, **2** files, **3** branches, **4** commits (graph), **5**
stash, with the diff, commit or log of the selection on the right. Move with
`j`/`k` or the arrows, switch panels with `1`-`5`, `Tab` or `h`/`l`, press
`Enter` to scroll the diff, `?` for every key. Files: `space` stage/unstage (a
submodule: everything inside it), `a` all, `c` commit, `C` commit with an AI
draft, `A` amend, `d` discard, `s` stash, `e` edit, `0` a full-screen diff
where you pick single lines to stage, unstage or discard. Branches: `space` checkout,
`n` new, `d` delete, `M` merge, `R` rebase. Stash: `space` apply, `g` pop, `d`
drop. Everywhere: `p` pull, `P` push, `f` fetch, `z`/`Z` undo/redo, `q` quit.
The installed command runs Chrono's own binary in Node mode, so it needs no
display.

![chrono-tui: files with a changed submodule, the staged diff, branches and the commit graph](docs/screenshots/tui.png)

## AI assistant

*Repository settings → AI assistant* chooses what drafts commit messages and
explains commits, branches and working changes. *Save & test* asks the chosen
provider for a one-word answer. When a provider can't answer, Chrono falls back
to offline rules and says why.

- **Self-hosted (llama.cpp):** everything runs on this machine and Chrono
  manages it:
  1. *llama.cpp:* download a build for your platform from the
     [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp/releases)
     releases (CPU, Vulkan, CUDA, ROCm, SYCL, OpenVINO on Linux and Windows,
     Metal on macOS; on Windows the CUDA runtime comes with the CUDA build),
     or point to your own `llama-server`. Builds go to
     `CHRONO_CONFIG_DIR/llama/engines/`, newest first.
  2. *Model:* choose the models folder, then download a suggested GGUF model
     (Qwen2.5 Coder 1.5B to 14B, Gemma 3 4B) or any `.gguf` URL. Downloads show
     progress, check free space first, and resume where they stopped.
  3. *Server:* port, context size and GPU layers (`-ngl`). Chrono starts
     `llama-server` when the assistant is first used (or with *Save & start*),
     waits until the model has loaded, shows its log, and stops it when
     Chrono exits; a watchdog stops it even if Chrono's backend crashes.
     *Start automatically* loads the model when Chrono starts, so the first
     draft is quick, and *Keep the model in RAM* (`--mlock`) stops the OS
     swapping it out between uses. *Listen on the local network* makes it usable from other
     machines, protected by an API key you set.
- **Server on the network:** any OpenAI-compatible server elsewhere on your
  network: llama.cpp's `llama-server`, LM Studio, vLLM, LocalAI, or another
  Chrono's self-hosted llama.cpp. Enter its address (a pasted `/v1` is fine);
  *Find models* lists what it serves; add its API key if it needs one.
- **Ollama:** an Ollama server on this machine or another one (default
  `http://127.0.0.1:11434`, model `qwen2.5:3b` or `CHRONO_LOCAL_AI_MODEL`).
  This is the default provider. Chrono preloads the model at start and when
  the settings change, and renews Ollama's `keep_alive` so it stays loaded.
- **Claude (Anthropic API):** staged diffs and commit contents are sent to
  Anthropic. Needs credentials: an API key saved on that page,
  `ANTHROPIC_API_KEY` in Chrono's environment, or an `ant auth login`
  profile. The default model is Claude Opus 5.5; short tasks run at low effort,
  and if Claude declines a request the API retries it on a fallback model.
- **Off:** offline rules only.

API keys saved on this page (Claude, network server, the self-hosted server's
network key) are stored owner-only in `CHRONO_CONFIG_DIR/ai.json` on the
server and are never sent back to the browser or written to logs.

*Save & test* waits until the model is loaded, however it is served, and shows
the server's own reason when there is no answer. The system prompt and the
commit message template start with sensible defaults; edit or clear them, or
bring them back with *Use default prompt* and *Use default template*.

![AI assistant settings: self-hosted llama.cpp with an installed build, a downloaded model and the server running](docs/screenshots/ai-self-hosted.jpg)

## Codebase landscape map

**Landscape map** in the sidebar (or *Open codebase landscape map* in the
command palette) draws the repository as terrain, so you can find your way
around it the way you find your way around a place:

- Top-level folders are islands and the sea is the boundary between them.
  Files are hills: height is the amount of code, or how many files depend on
  it. Imports are roads, and highways join regions.
- Submodules are territories with a purple border; nested ones are tinted
  deeper. Towers mark the most-imported files. Stars mark every entry point
  (`main`, `index`, `server`, `cli`… and scripts in `scripts/`, `bin/`,
  `tools/` that nothing imports); hollow green stars mark test entry points,
  the test files nothing imports.
- **Heatmap** (under the map's options) overlays what changed recently: the
  glow is how recently and how often a file was committed within the time
  window, and a ring marks uncommitted edits, submodules included. The window
  is any length from an hour to all history: drag its slider, pick a preset
  (1h, 1d, 1w, 1m, 3m, 6m, 1y, 5y, all), or type a number of hours, days,
  weeks, months or years. Set *Ending* to a date to see what was changing
  back then (uncommitted edits are shown only for windows ending now). The
  strength slider sets the glow and dims the rest of the map. It updates
  live as files change.
- **3D view** (under the map's options): tilt the map (up to 85°) and the
  landscape becomes real terrain: hills rise with the code in them, valleys
  and coasts drop away, and the level lines stay on the slopes. Drag with the **middle mouse button** to orbit freely
  (left/right turns, up/down tilts; it also starts from the flat map), or
  press Q / E to turn; the left button pans and the wheel zooms. Submodules
  can be moved up (+) or down (−) along the Z axis, each nesting level one
  step further: seen from straight above nothing changes, tilted each
  submodule is its own plate floating above the project or sunk into a pit
  below it. File dots, landmarks, labels,
  the selected file's roads and the heatmap sit on the terrain, and clicking
  picks files where they are drawn. The terrain is drawn with WebGL; where
  WebGL is missing, a simpler software renderer draws the same view. *Flat*
  goes back to the normal map.
- **Replay the history** (under the map's options) adds a slider over the
  repository's history: drag it, or press play, to watch files and folders
  appear, hills grow and shrink with each file's size, and islands take
  shape as their folders fill up. Files new at that point get a green ring;
  the bar shows the date, the commit, and how many files and lines there
  were. Deleted files have their place on the map while they existed, and
  submodules' own histories run on the same time line. Very long histories
  start from a point that holds everything older than the last 4,000
  commits. The heatmap stays on with its own settings, glowing only on
  files that exist at that point. *Today ✕* goes back to the normal map.
- **Explore** a file to see its roads in and out. **Route** gives directions
  between two files along import roads. **Walk** visits the landmarks in a
  fixed order, like a memory palace. **Runtime** overlays a profiler trace
  (Speedscope, `.cpuprofile` or folded stacks) as heat and moving traffic.
  Fog of war shows only where you have been. Your trail is saved per
  repository.
- On a selected file, *Show in Explorer*, *History* and *Blame* open it in
  Chrono. A file inside a submodule opens in that submodule's own tab.

The server reads tracked files only, submodules included, so ignored build
output stays off the map. It detects imports in about 15 languages, plus
Renode `.repl`/`.resc`/`.robot` files. Up to 12,000 files are mapped. The scan
is cached per commit in memory and under `CHRONO_CONFIG_DIR/landscape/`;
*Rescan* reads the working tree again. Renode (8,700 files, 19 submodules)
takes about half a minute the first time on a slow drive, then opens
instantly.

The map is a self-contained page (`public/landscape/index.html`) shown in a
sandboxed frame: it cannot reach Chrono or the network, loads nothing from the
internet, and only exchanges messages with the view around it.

| | |
|---|---|
| ![Landscape map of Renode: regions, highways, entry-point stars](docs/screenshots/landscape-map.jpg) | ![Landscape map of Chrono with the recent-changes heatmap on](docs/screenshots/landscape-heatmap.jpg) |
| Renode: stars mark entry points, green ones tests | Heatmap: what changed in the last month glows |

## TortoiseGit explorer

The **Explorer (TortoiseGit)** view (Ctrl+4) is a Windows-Explorer-style browser of the working copy. It shows a folder tree, sortable details and TortoiseGit icon overlays (normal, modified, staged, added, deleted, conflicted, unversioned, ignored, plus assume-unchanged and skip-worktree flags). Right-clicking an item, a selection or the empty background opens the TortoiseGit shell menu:

- **Top level:** Open, Open containing folder, Git terminal here, Git Sync…, Git Commit -> "branch"…, Git Diff / Add / Resolve (when relevant), Copy path, New folder/file, Properties.
- **TortoiseGit ▸:** Pull, Fetch, Push · Diff, Diff with previous version, Diff later / Diff two files · Show log, Show Reflog, Browse References, Revision graph, Repo-browser, Check for modifications, Blame · Resolve (mine/theirs), Revert…, Clean up… · Switch/Checkout, Merge, Create Branch, Create Tag, Export · Rebase, Stash Save/Pop/List, Bisect · Add…, Add to ignore list (by name or extension, local or root .gitignore), Delete and add to ignore list, Delete (keep local), Rename (git mv), Delete, Revert to revision · Index flags (assume-unchanged, skip-worktree) · LFS (lock, unlock, track, locks, pull) · Submodule Update · Create Patch, Apply Patch · Settings, About.

**Opening a file** (double-click, Enter, or *Open*) shows the whole file with its uncommitted changes marked: added and changed lines are highlighted, the changed characters inside a changed line are marked, and removed lines stay in place (they can be hidden). *Changes only* folds the unchanged stretches; the arrows (or F7 / Shift+F7) jump between changes. *Diff* and *Diff with previous version* open the same view on the changes, with *Full file* one click away. *Open with default app* (in the menu and in the view) opens the file in its own application.

Keyboard: F5 refresh, F2 rename, Del delete, Backspace up a folder, Ctrl+A select all, Shift+F10 opens the menu. "Open with default app" and "Open containing folder" run on the server host, so they only work when Chrono listens on localhost.

![Explorer with the TortoiseGit submenu open on a folder](docs/screenshots/explorer.jpg)

## Trust, safety and workflow features

These features come from the roadmap in `reports/Git client feature gap analysis.md`. Most settings live in **Repository settings** in the sidebar, and every action is also in the command palette.

- **Commit signing:** the graph shows a badge on each signed commit (verified, unknown key, expired, revoked, bad). Signatures are checked only for rows on screen. Settings has a setup screen for GPG, SSH and X.509 signing (`gpg.format`, `user.signingkey`, `commit.gpgSign`, `tag.gpgSign`, `gpg.ssh.allowedSignersFile`).
- **Identity profiles:** reusable sets of name, email and signing key. A profile applies to one repository (through a local `include.path`) or to every repository under a folder (through a global `includeIf "gitdir:"`). Switching profiles never rewrites the repository's own config.
- **Large-repo performance:** one click applies Scalar-style settings: a commit-graph with changed-path filters, the multi-pack index, the untracked cache, index v4 and background maintenance. A status panel shows the commit-graph, maintenance, fsmonitor, untracked cache and loose objects. Individual actions are also available, including `fsmonitor` where git supports it.
- **Search operators:** the graph search box accepts `author:`, `committer:`, `message:`, `-message:`, `path:`, `contents:` (`-G`), `since:`, `until:`, `type:merge|nomerge`, `sha:` and `ref:`, with quoted values allowed. Searches cover all history, not only the loaded window.
- **Spelling and grammar:** *Check text* under the commit message has the AI provider from the settings proofread it, in any language that model knows. Each correction is accepted or ignored on its own; code, paths, issue references and sign-off lines are never changed. The desktop app also underlines misspelled words as you type, in the languages you choose, with suggestions on right-click.
- **Hook steps:** *Repository settings → Git hooks* adds steps before a commit, on its message or before a push: format the staged files, run the tests, refuse conflict markers or large files, or run a command of your own. Chrono suggests what the project already uses (Prettier, Biome, Ruff, Black, clang-format, rustfmt, gofmt, ESLint, npm scripts, pytest, cargo, Go, .NET, make). A hook that was there before still runs first, and comes back when the steps are removed.
- **Git hooks:** Settings lists, shows and enables or disables hooks. If `pre-commit` or `commit-msg` rejects a commit, Chrono shows the hook's output and offers an explicit "Commit anyway (--no-verify)".
- **Commit message helpers:**
  - Templates: insert one with `t:` in the summary field or from the template menu. git's `commit.template` is included automatically.
  - Co-authors: pick contributors to add `Co-authored-by:` lines.
  - The AI draft follows `AGENTS.md` and `.github/copilot-instructions.md` if the repository has them.
- **Issue links:** issue IDs in commit messages become links, using per-repository regex → URL rules stored in `.git/config` (`chrono.autolink`).
- **Fork point:** the graph's *Fork* highlight mode dims history from before the current branch left its base.
- **Diff options:** ignore whitespace, choose the diff algorithm, wrap long lines, and restore a file from a commit (or from the commit before it) using the right-click menu in the commit inspector.
- **Safety snapshots:** before Chrono discards, cleans, hard resets, reverts a file, drops a stash or aborts a merge, it copies the uncommitted work (staged, unstaged, untracked, and inside submodules) to `refs/chrono/safety`. A *Restore* button appears right after, and *Safety snapshots* (Recovery & tools, or the command palette) lists the rest. Restoring merges, so it also works after new commits, and asks before replacing newer edits. The newest 50 are kept for up to 30 days and are never pushed. Ignored files and files over 100 MB are not copied. If the copy fails, the action does not run. `git config chrono.safetySnapshots false` turns it off.
- **Fix-it:** when an action fails for a reason Chrono knows, a dialog explains the cause and offers fixes with their steps, then tries the action again. It covers a push rejected because the remote is ahead, uncommitted or untracked files in the way, a missing upstream, a stale lock file, a shallow history, a missing or refused login (opens Hosting connections), and submodule commits that are on no remote or not at the `.gitmodules` URL. Fixes never force push or delete commits. *Check for problems* (Recovery & tools) looks for the lock, shallow and submodule problems (also submodules left on an older commit after a merge, lock files stuck in nested submodules, and submodules on a detached HEAD; each has one fix for all of them) without waiting for a failure.
- **Pick lines in a conflict:** besides a whole side or both, *Pick lines…* in the Conflict Center takes single lines from either side. Click, drag or shift-click them, and choose which side comes first; the picked lines are exactly what replaces the conflict.
- **Moving a tag** — drag a tag from the Branch / Tag column (or from the Tags list on the left) onto another commit in the graph; or right-click a commit and choose *Move a tag here…*; or right-click a tag and choose *Move to HEAD…* / *Move to another commit…*. Chrono asks first. An annotated tag keeps its message (and is signed again if it was signed). The notice after the move offers *Update on origin…*, which shows what the remote has and replaces it only if it is still that.
- **Double-click to check out** — double-click a commit in the graph to check out the branch on it (Chrono asks which when there are several) or, when no branch is there, the commit itself. Double-clicking a branch or tag label checks that one out.
- **Team** — who is working on what, read from the repository itself (no account, nothing sent anywhere). For every author with recent commits: their branches that are not in the base branch yet, the files they change that you are changing too, and whether merging their branch into yours would conflict (Git 2.38 or newer). From there: show the branch in the graph, check it out, *Copy a heads-up* (a short note about the shared files, for your chat), *Share my changes…* (your uncommitted work or your whole branch as a patch) and *Apply a patch…* for one a teammate sent. Only fetched work is known: *Fetch & refresh* gets the latest.
- **Wiki** — the wiki of a GitHub, GitLab or Gitea repository is a second Git repository (`<repository>.wiki.git`). *Get the wiki* clones it into the repository's Git directory, outside the working copy. Read the pages (links between pages work), edit with a live preview, create and delete pages. *Save* commits in the wiki, *Publish* pushes, *Update* gets what others wrote. *Open as repository* opens the wiki in Chrono for its history and conflicts. A wiki exists only once it has a first page, which has to be made on the hosting site.
- **Git help in the terminal** — a bar above the terminal shows the branch, what is to push or pull and how many files changed, and suggests what could come next while you type a Git command: subcommands, branches, remotes, changed files, common options. Click a suggestion or press `Ctrl+Space` for the first. Before commands that throw work away (`reset --hard`, a plain force push, `clean -fd` and others) it says what they do. Commit ids in the output are links that open the commit in the graph, and Chrono refreshes after a Git command. After Tab or the arrow keys the line cannot be followed, so suggestions return on the next line.
- **Side by side merging** — the merge center shows yours, the result and theirs next to each other. Every place where a side differs from the result is joined across the gap by a band (red for a conflict), and the buttons on it put that side's lines in: `→` / `←` takes the side, `+` keeps both. This works for conflicts and for places Git merged by itself, so a choice can be changed after it was made. The panes scroll together, the result shows where each of its lines comes from, and the strip on the right shows the whole file. The result stays a text field you can type in. *Stacked* brings back the layout with the base on top.
- **Line by line** — in the side-by-side view every line of yours and theirs that the result does not have carries a green `+`: click it to add that line. Lines the result took from one side carry a red `−` to take them out again. The first `+` in a conflict settles it with that line alone; add the others you want. Added lines keep their own order, yours above theirs.
- **Suggested resolutions** — *✨ Suggest* asks the AI assistant you set up (Settings → AI assistant) how to resolve the conflict you are on. It shows the lines, a short explanation and how sure it is; nothing changes until you choose *Use this*, and undo takes it back. Small local models that think for long may give no answer.
- **Working through conflicts:** the Conflict Center works on one conflict at a time. *Conflict 2 of 5* with the arrows (or `Alt+↑` / `Alt+↓`, `F8`) moves between them, and the three versions and the result all jump to the same lines, with line numbers; the three versions also scroll together. `Alt+1` takes yours, `Alt+2` theirs, `Alt+3` both, and *All N: yours / theirs* settles every conflict left in the file. Every choice and edit can be undone (`Ctrl+Z`, `Ctrl+Shift+Z`), and edits you have not staged are kept when you look at another file. *Why it conflicts* lists the commits of each side that changed the file.
- **Taking a resolution back:** files you resolved stay listed under *Resolved* until the merge or rebase is finished. *Reopen* brings a file's conflict back with Git's markers, and *Start over* does the same for the file you are on. A file changed in your own editor is picked up when you return to Chrono, and when nothing is left the Conflict Center offers *Continue* itself. Listing resolved files needs Git 2.36 or newer.
- **Conflict solver:** when a merge, rebase or cherry-pick stops, Chrono solves the conflicts that have one answer (*Solve N for me* in the Conflict Center, or Fix-it) and leaves the rest to you.
  - Submodule both sides moved: takes the commit that contains the other, uses a merge that already exists, or merges the two *inside* the submodule, through any number of nested levels. Missing commits are fetched and shallow submodules deepened first.
  - A submodule that went back on one side (a rollback, rewritten history) is never decided for you.
  - If files conflict inside the submodule, *Start the merge inside the submodule* opens it there; the result is then recorded in the parent.
  - Files: line-ending-only clashes, `.gitmodules` setting by setting, and conflicts you resolved before (git's `rerere`, switched on for a repository when you first use the solver, unless you set `rerere.enabled` yourself).
  - *Solve and carry on* does this at every stop of a rebase. Nothing is pushed.
- **Conflict prediction:** merge, rebase, cherry-pick, revert and drag-and-drop first run a `git merge-tree` dry run. Files that would conflict are listed before anything touches the working tree. A rebase is rehearsed commit by commit (git 2.40+, up to 200 commits).
- **Branch cleanup:** finds branches that were merged, squash- or rebase-merged, whose upstream was deleted, or that are stale. They can be archived under `refs/chrono/archive` (restorable from Settings) or deleted, and both can be undone.
- **Stacked branches:** each branch can have a parent, stored as `branch.<name>.chronoParent`. "Create stacked branch" makes a new branch on top of another. "Restack" rebases the whole stack with `rebase --update-refs` from its tip. The parent is also the default base for pull requests.
- **Pull requests and CI:**
  - Create GitHub pull requests, GitLab merge requests, Gitea/Forgejo pull requests and Bitbucket Server / Data Center pull requests (draft on 8.18+), with the repository's PR template, a preview of the commits and diffstat, and a generated description.
  - The commit inspector shows CI check status and can re-run GitHub Actions jobs or GitLab pipelines. On Bitbucket Server it shows the build statuses reported by Jenkins, Bamboo, TeamCity and others.
  - Provider tokens are kept for the browser session only. For GitHub Enterprise or self-hosted servers, set the API base in the pull-request dialog, and the provider where the URL does not give it away; Chrono remembers both per host. Bitbucket Server is recognised from `/scm/PROJECT/repo.git` clone URLs, SSH on port 7999, or a host named bitbucket.
- **Custom commands:** your own commands, defined as one argument per line, appear in the palette and on the commit, branch and file menus. They support `$REPO`, `$BRANCH`, `$SHA`, `$FILES` and `$PARAM_name`, plus parameter dialogs. Each variable is substituted into a single argument, so values never pass through a shell. Commands other than git only run when the server listens on localhost.
- **Image diff:** side by side, swipe, onion skin and pixel difference, with Git LFS content fetched through `git cat-file --filters`.
- **Agent sessions:** creates a worktree on a new branch, opens a terminal there and starts an agent CLI (Claude Code, Codex, Gemini, Aider or any command). The worktree's uncommitted work shows as its own WIP entry above the graph.
- **Git-flow:** initialise, then start and finish features, releases and hotfixes. Finishing uses `merge --no-ff` and creates the tag, signed when tag signing is on. It is all done with plain git commands and can be undone.
- **Explain:** explains a commit, a branch or your working changes in plain language. It uses the AI assistant chosen in settings (local Ollama by default, or Claude) and otherwise falls back to a deterministic summary that says why.
- **Other:** git notes on commits, sparse-checkout controls, and clone options for shallow, blobless, treeless, single-branch and sparse clones.
- **Accessibility:**
  - A colour-blind-safe graph palette, distinct node shapes per lane, high contrast and reduced motion.
  - F7 / Shift+F7 move between diff hunks.
  - Commit rows have descriptive screen-reader labels, and status messages are announced through `aria-live`.
- **Live output:** commits, fetch, pull and push stream their output (hook messages, transfer progress) into a small console while they run. It appears only if an operation takes longer than a moment, and stays open if the operation fails.
- **Treemap:** Git Intelligence → Treemap shows the repository as a squarified treemap. Area is file size or recent churn, colour is churn intensity, and clicking a folder drills into it.
- **Notifications:** an optional desktop notification when a fetch, pull, push, rebase, clone or CI check finishes while Chrono is in the background.

### Right-click menu in your file manager

Like TortoiseGit, Chrono can add a **Chrono** submenu to the operating system's file manager. Right-click files or folders and choose an action: Git Commit…, Show log, Diff, Diff with previous version, Blame, Check for modifications, Revert…, Add…, Resolve, Clean up…, Stash save…, Create patch…, Git Sync…, Properties, Open in Chrono Explorer, Show in Chrono graph, or Open Git terminal here. Chrono opens the repository that contains the selection and runs the action on exactly those files.

| Platform | Install | Remove |
|---|---|---|
| Windows Explorer | `powershell -ExecutionPolicy Bypass -File shell-integration\windows\install-context-menu.ps1` | add `-Uninstall` |
| Linux: Nautilus, Caja, Nemo, Dolphin | `sh shell-integration/linux/install.sh` | `--uninstall` |
| macOS Finder | Automator Quick Actions, see `shell-integration/macos/README.md` | |

- **Windows:** entries are written under `HKCU` only, so no administrator rights are needed. On Windows 11 they appear under *Show more options*. Pass `-ExePath` if Chrono isn't installed in the default per-user location.
- **How actions reach Chrono:** the desktop app is started as `Chrono --tgit=<action> <paths…>` and turns that into the deep link `chrono://tgit?action=<action>&path=<absolute path>`. The link also works on its own, and for the web build as `http://<server>/?chrono=tgit&action=…&path=…`.
- **Linux helper:** menus call `chrono-open`. It uses `$CHRONO_BIN` (or `chrono` on PATH) when set, otherwise `$CHRONO_WEB_URL` for the web build, otherwise the registered `chrono://` handler.
- **Not included:** TortoiseGit's status icons on the file manager's own icons need a native shell extension, which this doesn't provide. Chrono's Explorer view shows the same status icons instead.

## Install

### Installer scripts (desktop)

The installer scripts build Chrono from this checkout and install it like a normal app. At the end they print the installed version.

```bash
./install-linux.sh                     # build + install (.deb on Debian/Ubuntu, .rpm on Fedora/openSUSE, .pacman on Arch, AppImage elsewhere)
./install-linux.sh --user              # per-user AppImage in ~/.local, no sudo
./install-linux.sh --release v1.0.0    # download a GitHub release instead of building (latest if no tag)
./install-linux.sh --file Chrono-1.0.0-linux-amd64.deb
./install-linux.sh --uninstall
```

```bat
install-windows.bat                    :: build + install per user (%LOCALAPPDATA%\Programs\Chrono), no admin
install-windows.bat --release v1.0.0   :: download a GitHub release instead of building
install-windows.bat --file Chrono-Setup-1.0.0-x64.exe
install-windows.bat --dir D:\Apps\Chrono :: install on another drive (needs about 400 MB free)
install-windows.bat --uninstall
```

- **Building needs** Node.js 22+ and git. `--release` and `--file` need neither.
- **The .deb/.rpm route** asks for sudo once. It replaces an earlier per-user AppImage install, so only one Chrono remains.
- **On Windows,** close Chrono before installing. The setup runs silently and adds the Start menu and desktop shortcuts, the `chrono://` handler and the Explorer **Chrono** menu.
- **Settings are kept** when you uninstall.
- **Windows needs about 400 MB free** on the target drive. The script checks
  before building; use `--dir` to install elsewhere when C: is full.
- **No Visual Studio needed.** Packaging uses node-pty's prebuilt N-API
  binaries as they are (`"npmRebuild": false`), so the Spectre-mitigated
  libraries a source rebuild would need are not required.
- **If the setup stops with exit code 2,** the script says why: Chrono still
  running (it checks for processes started from an installed copy), an
  all-users install a per-user setup cannot replace, or a broken earlier
  install. Removing a broken install: uninstall it from Settings > Apps, or
  delete its `%LOCALAPPDATA%\Programs\Chrono` folder and its entry under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`.

### Packages

Download from the [GitHub Releases](https://github.com/xsession/chrono/releases) page and verify with `SHA256SUMS.txt`:

| Platform | Package | Notes |
|---|---|---|
| Windows | `Chrono-Setup-<v>-x64.exe` / `-arm64.exe` | Per-user install, no admin needed. Adds the Explorer **Chrono** right-click menu, removed on uninstall. A portable `.exe` is also available. |
| macOS | `Chrono-<v>-mac-x64.dmg` / `-arm64.dmg` | Unsigned builds: right-click → Open the first time. |
| Debian / Ubuntu | `sudo apt install ./Chrono-<v>-linux-amd64.deb` | Installs `chrono` and `chrono-open` and the Dolphin and Nemo menus. For Nautilus/Caja run `/opt/Chrono/resources/shell-integration/linux/install.sh`. |
| Arch Linux | `sudo pacman -U Chrono-<v>-linux-x64.pacman` | Same as `.deb`. |
| Fedora / openSUSE | `sudo dnf install ./Chrono-<v>-linux-x86_64.rpm` | Same as `.deb`. |
| Any Linux | `Chrono-<v>-linux-x86_64.AppImage` | `chmod +x` and run. |
| Server (Docker) | `docker run -d -p 127.0.0.1:1421:1421 -e CHRONO_API_TOKEN=$(openssl rand -hex 24) -v ~/src:/repos ghcr.io/xsession/chrono` | Open http://localhost:1421 and enter the token. Repositories are under `/repos`. `installers/server/docker-compose.yml` has a Compose version. |
| Server (Node) | `chrono-server-<v>.tar.gz` | `npm ci --omit=dev`, then `installers/server/install-linux-service.sh` (systemd user service) or `install-windows-service.ps1` (logon task). |
| Android | `Chrono-<v>-android.apk` | Companion client for a Chrono server reached over HTTPS. |

The server refuses to listen on a non-loopback address without `CHRONO_API_TOKEN`, unless you set `CHRONO_ALLOW_INSECURE_REMOTE=1`. Maintainers: see [docs/RELEASING.md](docs/RELEASING.md) for CI/CD and signing.

## Run (web)

Easiest — the launchers install Node.js 22+ if it is missing, install npm
dependencies, build and start:

```bash
run.bat          # Windows: opens http://localhost:1421
./run.sh         # Linux/macOS: opens http://localhost:1421
# add --check to only install + build without starting
```

Manually:

```bash
npm install
npm run typecheck
npm run dev            # API server :1421 + Vite dev server :1420
# open http://localhost:1420
```

## Desktop (Electron)

The starter installs Node 22+ if missing, builds, and launches the desktop app:

```bash
starter-electron.bat                                  # build + launch (Windows)
./starter-electron.sh                                 # build + launch (Linux/macOS)
# --check    install + build only, do not launch
# --packager build installers into release/
```

The backend starts inside the app on a random port from 14210 upwards — no
other process needed.

## Android (companion)

The starter installs Node 22+, JDK 21+ and the Android SDK as needed, then
builds the debug APK (Capacitor 8 compiles for Java 21, so JDK 17 fails with
"invalid source release: 21"):

```bash
starter-android.bat            # build + APK (Windows)
./starter-android.sh           # build + APK (Linux/macOS)
# --check    install + build only, do not build the APK
# --open     open the project in Android Studio
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk`. The companion is a
client: run a Chrono server (web build) over HTTPS, then enter its address in
the app's Backend dialog.

### Phone layout

Phones, foldables and upright tablets get a layout for touch, in the Android app
and in the browser alike. So does any window up to 720 px wide:

- **Bottom bar:** History, Commit, Branches, Files, and *More* with all other
  views, the terminal, the settings and the server connection.
- **Pages:** a commit, a diff and the changes to commit open full screen. The
  Android back button closes the top menu, dialog or page.
- **Foldables:** unfolded, the history is on the left and the commit, or the
  changes to commit, on the right, with the split at the fold. The layout follows
  folding and unfolding, and keeps the page you are on. Upright tablets get the
  two panes as well.
- **Menus:** hold a commit, file or branch to open its menu.
- **Files:** one tap opens a folder or file, `…` opens its menu.
- **Terminal:** has a row with Esc, Tab, Ctrl+C, Ctrl+D and the arrow keys. Its
  shells keep running while you are on another page.

## Production build (web)

```bash
npm run build          # typecheck + vite build -> dist/
npm start              # API server on :1421 also serves dist/
# open http://localhost:1421
```

Security: the server can run git, custom commands and a terminal, so it refuses:
- requests whose `Origin` is a different web site, including cross-site WebSocket connections to the terminal;
- requests whose `Host` isn't a loopback name while the server is bound to loopback, which blocks DNS rebinding;
- API POSTs that aren't `Content-Type: application/json`.

Set `CHRONO_API_TOKEN` to serve other machines. The Android companion then sends the token, also for the terminal. `CHRONO_DEV_ORIGINS` adds extra allowed development origins.

Environment: `CHRONO_PORT` (default 1421), `CHRONO_HOST` (default 127.0.0.1),
`CHRONO_CONFIG_DIR` (default `~/.chrono-next`).

## Tests

```bash
npm run test:markers   # pure TS unit tests (conflict marker parsing)
npm run test:graph     # commit-graph layout engine unit tests
npm run test:git       # shell smoke tests against real temp Git repositories
npm run test:api       # boots the API server and exercises every /api route
npm run test:ui-contract # verifies every visible view/control remains wired
npm run test:lines     # line-level stage/unstage/discard edge cases
npm run test:roadmap   # signing/hooks/stacks/cleanup/git-flow/custom-command smoke test
npm run test:submodules # submodule tree, bulk actions, foreach and manifest
npm run test:trust     # dubious-ownership detection and safe.directory trust
npm run test:folders   # folder picker listing; no browser prompt dialogs
npm run test:watch     # live changes: edits, commits and branch moves reported within one second
npm run test:nested-commit # commits through nested submodules, deepest first
npm run test:ai        # AI assistant settings, fallbacks and the Claude request (local mock, no internet)
npm run test:local-llm # self-hosted llama.cpp and network AI against local stand-ins (no internet)
npm run test:tui       # the terminal UI in a real pseudo-terminal: stage, commit through a submodule, branches, stash
npm run test:forks     # forks and upstreams: detection, behind counts, sync, push, merge, submodule forks
npm run test:stash-history # stash nodes in the graph
npm run test:lanes     # per-repository git lanes: sharing, isolation, cancelling
npm run test:landscape # landscape scan and the embedded map page
npm run test:all       # everything above
```

The shell smoke tests create temporary Git repositories and do not modify your own repositories.

## Notes

- Folders are picked with Chrono's own picker, which lists folders on the
  server host (where the repositories are). The Electron build also offers the
  system dialog.
- Clone/fetch/push accept optional username+token in the request for HTTPS
  credentials (embedded in the clone URL); otherwise the server's git
  credential helpers are used.
- The Android companion needs Android 7.0 or newer, and the Chrono server to be reachable over HTTPS
  (Capacitor uses an https scheme and disallows mixed content).
