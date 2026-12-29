// Git help for the terminal: what could come next on the line being typed,
// and a warning before a command that throws work away. The terminal is a
// real shell, so the line is only known while it is typed plainly; after an
// arrow key, Tab or a history search it is unknown until the next Enter.

export type GitContext = {
  current: string | null;
  branches: string[];
  remoteBranches: string[];
  remotes: string[];
  tags: string[];
  /** changed files of the working copy */
  files: string[];
};

/** `insert` is what to type to get it: the rest of the word and a space. */
export type Suggestion = { label: string; insert: string; hint?: string };

const STARTERS: Array<[string, string]> = [
  ["git status", "what changed"],
  ["git log --oneline --graph -20", "recent history"],
  ["git diff", "changes not staged"],
  ["git fetch --all --prune", "get everything from the remotes"],
  ["git pull --rebase", "bring my branch up to date"],
  ["git stash", "put my changes aside"],
];

const COMMANDS: Array<[string, string]> = [
  ["status", "what changed"], ["add", "stage files"], ["commit", "record staged changes"], ["diff", "show changes"],
  ["log", "history"], ["switch", "change branch"], ["checkout", "change branch or restore files"], ["branch", "list, create or delete branches"],
  ["merge", "join another branch into this one"], ["rebase", "replay my commits onto another branch"], ["pull", "fetch and integrate"],
  ["push", "send commits to a remote"], ["fetch", "get commits from a remote"], ["stash", "put changes aside"], ["restore", "discard or unstage changes"],
  ["reset", "move the branch or unstage"], ["cherry-pick", "copy a commit here"], ["revert", "undo a commit with a new one"], ["show", "one commit"],
  ["tag", "list or create tags"], ["remote", "manage remotes"], ["blame", "who wrote each line"], ["clean", "delete untracked files"],
  ["reflog", "where HEAD has been"], ["bisect", "find the commit that broke it"], ["worktree", "more working copies"], ["submodule", "nested repositories"],
];

const FLAGS: Record<string, Array<[string, string]>> = {
  commit: [["-m \"\"", "with a message"], ["--amend", "change the last commit"], ["--amend --no-edit", "add to the last commit"], ["-a", "all tracked changes"], ["--fixup", "a fix for an earlier commit"]],
  push: [["--force-with-lease", "overwrite, unless someone pushed"], ["-u", "set the upstream"], ["--tags", "send tags too"], ["--dry-run", "only show what would go"]],
  pull: [["--rebase", "replay my commits on top"], ["--ff-only", "only if no merge is needed"], ["--autostash", "put my changes aside meanwhile"]],
  fetch: [["--all", "every remote"], ["--prune", "forget deleted branches"], ["--tags", "tags too"]],
  log: [["--oneline", "one line each"], ["--graph", "draw the branches"], ["--stat", "changed files"], ["-p", "with the changes"], ["--all", "every branch"], ["--author=", "by one person"], ["--since=", "from a date"]],
  diff: [["--staged", "what is staged"], ["--stat", "only the file list"], ["--name-only", "only the names"]],
  rebase: [["-i", "choose what happens to each commit"], ["--continue", "after resolving"], ["--abort", "back to before"], ["--skip", "leave this commit out"], ["--onto", "onto another base"]],
  merge: [["--no-ff", "always a merge commit"], ["--squash", "as one change"], ["--abort", "back to before"], ["--continue", "after resolving"]],
  "cherry-pick": [["--continue", "after resolving"], ["--abort", "back to before"], ["-x", "note where it came from"]],
  reset: [["--soft", "keep changes staged"], ["--mixed", "keep changes, unstaged"], ["--hard", "discard changes"]],
  stash: [["push -m \"\"", "with a name"], ["pop", "bring back and drop"], ["apply", "bring back and keep"], ["list", "what is put aside"], ["show -p", "what the newest holds"], ["drop", "delete one"]],
  branch: [["-d", "delete a merged branch"], ["-D", "delete even if not merged"], ["-m", "rename"], ["-a", "list all"], ["-vv", "with upstreams"]],
  switch: [["-c", "create and switch"], ["-", "the previous branch"], ["--detach", "a commit, no branch"]],
  checkout: [["-b", "create and switch"], ["-", "the previous branch"], ["--", "files follow"]],
  restore: [["--staged", "unstage"], ["--source=", "from a commit"], [".", "everything"]],
  clean: [["-n", "only show what would go"], ["-fd", "delete untracked files and folders"]],
  tag: [["-a", "annotated"], ["-d", "delete"], ["-l", "list"]],
  add: [["-A", "everything"], ["-p", "choose parts"], [".", "this folder"]],
  remote: [["-v", "list with addresses"], ["add", "a new remote"], ["remove", "forget one"], ["set-url", "change an address"]],
  show: [["--stat", "changed files"], ["--name-only", "only the names"]],
};

const REF_COMMANDS = new Set(["switch", "checkout", "merge", "rebase", "branch", "cherry-pick", "log", "diff", "reset", "show", "revert", "tag", "blame"]);
const FILE_COMMANDS = new Set(["add", "restore", "diff", "checkout", "blame", "rm", "log"]);
const REMOTE_COMMANDS = new Set(["push", "pull", "fetch"]);

/** What could come next on `line`. Empty when the line is not a Git command. */
export function suggest(line: string, context: GitContext, limit = 8): Suggestion[] {
  const text = line.replace(/^\s+/, "");
  if (!/^git(\s|$)/.test(text)) {
    if (text && !"git".startsWith(text)) return [];
    return STARTERS.slice(0, limit).map(([command, hint]) => ({ label: command, insert: command.slice(text.length), hint }));
  }
  const words = text.split(/\s+/);
  const partial = /\s$/.test(text) ? "" : words.pop() ?? "";
  const args = words.slice(1).filter(Boolean);
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  const offer = (candidates: Iterable<string | [string, string]>, hint?: string) => {
    for (const candidate of candidates) {
      const [value, own] = typeof candidate === "string" ? [candidate, hint] : candidate;
      if (out.length >= limit) return;
      if (!value.startsWith(partial) || value === partial || seen.has(value)) continue;
      seen.add(value);
      out.push({ label: value, insert: `${value.slice(partial.length)}${/[="]$/.test(value) ? "" : " "}`, hint: own });
    }
  };
  if (!args.length) { offer(COMMANDS); return out; }
  const command = args[0];
  const given = args.slice(1);
  const plain = given.filter((word) => !word.startsWith("-"));
  if (partial.startsWith("-") || (!partial && !given.length && FLAGS[command] && !REF_COMMANDS.has(command) && !REMOTE_COMMANDS.has(command) && !FILE_COMMANDS.has(command))) {
    offer(FLAGS[command] ?? []);
    if (partial.startsWith("-")) return out;
  }
  if (command === "stash" || command === "remote") { if (!plain.length) offer(FLAGS[command]); return out; }
  if (REMOTE_COMMANDS.has(command)) {
    if (!plain.length) offer(context.remotes, "remote");
    else if (plain.length === 1) { if (context.current) offer([context.current], "this branch"); offer(context.branches, "branch"); }
    if (!partial) offer(FLAGS[command] ?? []);
    return out;
  }
  const afterDashes = given.includes("--");
  if (FILE_COMMANDS.has(command) && (afterDashes || command === "add" || command === "restore" || command === "rm")) { offer(context.files, "changed file"); if (!partial && !afterDashes) offer(FLAGS[command] ?? []); return out; }
  if (REF_COMMANDS.has(command)) {
    const others = context.branches.filter((branch) => branch !== context.current);
    offer(others, "branch");
    if (command === "switch" || command === "checkout") offer(context.remoteBranches.map((branch) => branch.slice(branch.indexOf("/") + 1)).filter((name) => !context.branches.includes(name)), "from a remote");
    else offer(context.remoteBranches, "remote branch");
    if (command !== "switch" && command !== "branch") offer(context.tags, "tag");
    if (FILE_COMMANDS.has(command) && partial) offer(context.files, "changed file");
  }
  if (!partial) offer(FLAGS[command] ?? []);
  return out;
}

/** What a risky command does, in a few words; null for the others. */
export function warning(line: string): string | null {
  const text = ` ${line.trim().replace(/\s+/g, " ")} `;
  if (!/^ git /.test(text)) return null;
  if (/ reset .*--hard /.test(text)) return "Throws away uncommitted changes to tracked files. Chrono's Undo cannot bring those back.";
  if (/ push /.test(text) && / (--force|-f|--force [^ ]+|-[a-z]*f[a-z]*) /.test(text) && !/--force-with-lease/.test(text)) return "Overwrites the branch on the remote, also commits somebody pushed meanwhile. --force-with-lease refuses in that case.";
  if (/ clean /.test(text) && / -[a-z]*f/.test(text) && !/ (-n|--dry-run) | -[a-z]*n/.test(text)) return "Deletes untracked files for good: they are not in Git, so nothing can restore them. Try -n first to see the list.";
  if (/ (checkout -- |restore )(\.|:\/) /.test(text) || / checkout \. /.test(text)) return "Discards every uncommitted change in this folder.";
  if (/ branch .*-D /.test(text)) return "Deletes the branch even when its commits are nowhere else. They stay reachable through the reflog for a while.";
  if (/ stash (drop|clear) /.test(text)) return "Deletes stashed changes. A dropped stash is hard to get back.";
  if (/ rebase /.test(text) && !/ --(continue|abort|skip) /.test(text)) return "Rewrites the commits of this branch. If they are pushed already, the next push needs --force-with-lease.";
  if (/ commit .*--amend /.test(text)) return "Replaces the last commit. If it is pushed already, the next push needs --force-with-lease.";
  return null;
}

/** The line being typed after `data` was sent to the shell; null when it can
 *  no longer be known (arrow keys, Tab, history search, a full-screen program). */
export function lineAfter(line: string | null, data: string): string | null {
  let next = line;
  for (const char of data) {
    if (char === "\r" || char === "\n" || char === "\x03" || char === "\x15") next = "";
    else if (next === null) continue;
    else if (char === "\x7f" || char === "\b") next = next.slice(0, -1);
    else if (char === "\x17") next = next.replace(/\S+\s*$/, ""); // Ctrl+W: the last word
    else if (char >= " " && char !== "\x7f") next += char;
    else next = null;
  }
  return next;
}
