// Ready-made and own steps for Git hooks: format the staged files, run the
// tests, check the message… Chrono writes one shell script per hook that runs
// its steps in order and stops at the first that fails. The steps are kept in
// the script itself (a JSON comment), so nothing else has to be stored and
// git runs them for every tool. A hook that was there before is kept next to
// the new one and still runs first.
import fs from "node:fs/promises";
import path from "node:path";
import { invalidError } from "./lib/errors.ts";
import { checkedStdout, repositoryRoot } from "./lib/git.ts";

export const STEP_HOOKS = ["pre-commit", "commit-msg", "pre-push"] as const;
export type StepHook = (typeof STEP_HOOKS)[number];

export interface HookStep {
  name: string;
  command: string;
  /** Runs on the staged files that match (pre-commit): they are added to the command. */
  files?: string[] | null;
  /** The command changes those files: put the result in the commit. */
  restage?: boolean;
  /** The command looks at the commit being made (git's own environment is kept). */
  git?: boolean;
}
export interface HookSuggestion extends HookStep { id: string; hook: StepHook; kind: "format" | "test" | "check"; note: string }

const MARK = "# chrono-steps: ";
const KEPT = ".before-chrono";
const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

export function hookScript(hook: StepHook, steps: HookStep[]): string {
  const lines = steps.map((step) => (step.files
    ? `on_files ${quote(step.name)} ${quote(step.command)} ${step.restage ? 1 : 0} ${step.files.map(quote).join(" ")}`.trimEnd()
    : `step ${quote(step.name)} ${quote(step.command)} ${step.git ? 1 : 0} "$@"`));
  return `#!/bin/sh
# Written by Chrono: change it in Repository settings → Git hooks. Edits made
# here are lost the next time it is changed there.
${MARK}${JSON.stringify(steps)}

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
say() { printf 'chrono: %s\\n' "$*" >&2; }
stop() { say "$1 failed (${hook}): the ${hook === "pre-push" ? "push" : "commit"} was stopped"; exit 1; }
# Git points its environment at this repository; tests that use git themselves
# would work on it instead of their own.
clean() { ( unset $(git rev-parse --local-env-vars); "$@" ); }

step() { # name, command, keep git's environment, the hook's arguments
  name=$1 command=$2 keep=$3; shift 3
  say "$name"
  if [ "$keep" = 1 ]; then sh -c "$command" sh "$@"; else clean sh -c "$command" sh "$@"; fi < "$tmp/input" || stop "$name"
}

on_files() { # name, command, add the changed files again, patterns
  name=$1 command=$2 restage=$3; shift 3
  git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMR -- "$@" > "$tmp/staged" || exit 1
  git -c core.quotePath=false diff --name-only > "$tmp/unstaged" || exit 1
  : > "$tmp/files"
  while IFS= read -r file; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    if [ "$restage" = 1 ] && grep -qxF -e "$file" "$tmp/unstaged"; then
      say "$file is only partly staged, so it is left as it is"
      continue
    fi
    printf './%s\\n' "$file" >> "$tmp/files"
  done < "$tmp/staged"
  [ -s "$tmp/files" ] || return 0
  say "$name"
  tr '\\n' '\\0' < "$tmp/files" | clean xargs -0 sh -c "$command \\"\\$@\\"" sh || stop "$name"
  [ "$restage" = 1 ] || return 0
  git -c core.quotePath=false diff --name-only > "$tmp/unstaged" || exit 1
  : > "$tmp/changed"
  while IFS= read -r file; do
    if grep -qxF -e "\${file#./}" "$tmp/unstaged"; then printf '%s\\n' "\${file#./}" >> "$tmp/changed"; fi
  done < "$tmp/files"
  [ -s "$tmp/changed" ] || return 0
  case "$GIT_INDEX_FILE" in
    *next-index-*) # a commit of chosen paths: git ignores what is staged now
      say "$name changed these files; commit again to include that:"; cat "$tmp/changed" >&2; exit 1 ;;
  esac
  GIT_LITERAL_PATHSPECS=1 git add --pathspec-from-file="$tmp/changed" || exit 1
  say "changed and staged again: $(wc -l < "$tmp/changed" | tr -d ' ') file(s)"
}

${hook === "pre-push" ? "cat > \"$tmp/input\"" : ": > \"$tmp/input\""}
# The hook that was here before.
kept="$(dirname "$0")/${hook}${KEPT}"
if [ -x "$kept" ]; then "$kept" "$@" < "$tmp/input" || exit $?; fi

${lines.join("\n")}
`;
}

/** The steps of a script Chrono wrote; null for any other hook. */
export function stepsOf(script: string): HookStep[] | null {
  const line = script.split("\n").find((entry) => entry.startsWith(MARK));
  if (!line) return null;
  try { const steps = JSON.parse(line.slice(MARK.length)) as unknown; return Array.isArray(steps) ? steps as HookStep[] : null; } catch { return null; }
}

/** Git for Windows runs every hook that starts with "#!": there is no
 *  executable bit, so a hook is turned off by its name. */
export const OFF = ".disabled";
const windowsHere = process.platform === "win32";
export async function findHook(dir: string, name: string, windows = windowsHere): Promise<{ file: string; enabled: boolean; mode: number; size: number } | null> {
  const file = path.join(dir, name);
  const info = await fs.stat(file).catch(() => null);
  if (info?.isFile()) return { file, enabled: windows || (info.mode & 0o111) !== 0, mode: info.mode, size: info.size };
  if (!windows) return null;
  const off = await fs.stat(file + OFF).catch(() => null);
  return off?.isFile() ? { file: file + OFF, enabled: false, mode: off.mode, size: off.size } : null;
}

export async function enableHook(dir: string, name: string, enabled: boolean, windows = windowsHere): Promise<void> {
  const found = await findHook(dir, name, windows);
  if (!found) throw invalidError(`${name} hook does not exist`);
  if (!windows) await fs.chmod(found.file, enabled ? found.mode | 0o755 : found.mode & ~0o111);
  else if (found.enabled !== enabled) await fs.rename(found.file, path.join(dir, enabled ? name : name + OFF));
}

export async function hooksFolder(root: string): Promise<string> {
  return path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-path", "hooks"])).trim());
}

/** Why hooks must not be written here, if so. */
async function problemWith(root: string, dir: string): Promise<string | null> {
  const common = path.resolve(root, (await checkedStdout(root, ["rev-parse", "--git-common-dir"])).trim());
  const inside = (parent: string) => { const relative = path.relative(parent, dir); return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative); };
  if (inside(common) || inside(root)) return null;
  return `core.hooksPath points to ${dir}, which other repositories use too: hooks added here would run in all of them. Set core.hooksPath to a folder of this repository first.`;
}

export interface HookStepsState { hooks: Array<{ hook: StepHook; steps: HookStep[]; enabled: boolean; own: boolean }>; suggestions: HookSuggestion[]; problem: string | null }

export async function hookSteps(inputPath: string): Promise<HookStepsState> {
  const root = await repositoryRoot(inputPath);
  const dir = await hooksFolder(root);
  const hooks: HookStepsState["hooks"] = [];
  for (const hook of STEP_HOOKS) {
    const found = await findHook(dir, hook);
    const steps = found ? stepsOf(await fs.readFile(found.file, "utf8").catch(() => "")) : null;
    const kept = steps ? await fs.stat(path.join(dir, hook + KEPT)).then(() => true, () => false) : Boolean(found);
    hooks.push({ hook, steps: steps ?? [], enabled: found?.enabled ?? true, own: kept });
  }
  const used = new Set(hooks.flatMap(({ steps }) => steps.map((step) => step.command)));
  return { hooks, suggestions: (await suggestions(root)).filter((item) => !used.has(item.command)), problem: await problemWith(root, dir) };
}

function validStep(step: HookStep, hook: StepHook): HookStep {
  const name = String(step.name ?? "").replace(/\s+/g, " ").trim();
  const command = String(step.command ?? "").replace(/\r\n/g, "\n").trim();
  if (!name || name.length > 100) throw invalidError("give the step a name (at most 100 characters)");
  if (!command || command.length > 4000 || command.includes("\0")) throw invalidError("give the step a command (at most 4000 characters)");
  const files = Array.isArray(step.files) ? step.files.map((pattern) => String(pattern).trim()).filter(Boolean) : null;
  if (files && hook !== "pre-commit") throw invalidError("only pre-commit steps can run on the staged files");
  if (files?.some((pattern) => /[\0\n]/.test(pattern)) || (files?.length ?? 0) > 100) throw invalidError("invalid file patterns");
  return { name, command, ...(files ? { files, restage: step.restage === true } : {}), ...(step.git ? { git: true } : {}) };
}

/** Set the steps of one hook. Without steps the hook goes, and the one it replaced comes back. */
export async function saveHookSteps(inputPath: string, hook: string, given: HookStep[]): Promise<HookStepsState> {
  if (!STEP_HOOKS.includes(hook as StepHook)) throw invalidError(`steps can be added to ${STEP_HOOKS.join(", ")}`);
  if (given.length > 30) throw invalidError("at most 30 steps");
  const name = hook as StepHook;
  const steps = given.map((step) => validStep(step, name));
  const root = await repositoryRoot(inputPath);
  const dir = await hooksFolder(root);
  const problem = await problemWith(root, dir);
  if (problem) throw invalidError(problem);
  const found = await findHook(dir, name);
  const ours = found ? stepsOf(await fs.readFile(found.file, "utf8")) !== null : false;
  const kept = path.join(dir, name + KEPT);
  const hasKept = await fs.stat(kept).then(() => true, () => false);
  if (!steps.length) {
    if (found && ours) {
      if (hasKept) await fs.rename(kept, found.file); else await fs.unlink(found.file);
    }
    return hookSteps(root);
  }
  if (found && !ours) {
    if (hasKept) throw invalidError(`${kept} already exists: move it away first`);
    // One that was turned off stays off: only an executable one is run.
    if (windowsHere && !found.enabled) await fs.rename(found.file, kept + OFF);
    else await fs.rename(found.file, kept);
  }
  await fs.mkdir(dir, { recursive: true });
  const target = found && ours ? found.file : path.join(dir, name);
  await fs.writeFile(`${target}.new`, hookScript(name, steps), { mode: 0o755 });
  if (found && ours && !found.enabled) await fs.chmod(`${target}.new`, 0o644);
  await fs.rename(`${target}.new`, target);
  return hookSteps(root);
}

// ------------------------------------------------------------- suggestions

/** What this project already uses, as steps ready to add. */
async function suggestions(root: string): Promise<HookSuggestion[]> {
  const read = (file: string) => fs.readFile(path.join(root, file), "utf8").catch(() => "");
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const has = (test: string | RegExp) => names.some((name) => (typeof test === "string" ? name === test : test.test(name)));
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; prettier?: unknown } = {};
  try { pkg = JSON.parse(await read("package.json")) ?? {}; } catch { /* none, or not valid */ }
  const depends = (name: string) => Boolean(pkg.dependencies?.[name] ?? pkg.devDependencies?.[name]);
  const python = (await read("pyproject.toml")) + (await read("requirements-dev.txt")) + (await read("setup.cfg"));
  const cargo = await read("Cargo.toml");
  const list: HookSuggestion[] = [];
  const format = (id: string, tool: string, command: string, files: string[]) => list.push({ id, hook: "pre-commit", kind: "format", name: `Format with ${tool}`, command, files, restage: true, note: "Formats the staged files and commits the result" });
  const test = (id: string, name: string, command: string, note = "Stops the push when the tests fail") => list.push({ id, hook: "pre-push", kind: "test", name, command, note });

  if (depends("prettier") || pkg.prettier || has(/^\.prettierrc|^prettier\.config\./)) format("prettier", "Prettier", "npx --no-install prettier --write --ignore-unknown", []);
  if (depends("@biomejs/biome") || has(/^biome\.jsonc?$/)) format("biome", "Biome", "npx --no-install biome format --write --no-errors-on-unmatched --files-ignore-unknown=true", []);
  if (/\bruff\b/.test(python) || has(/^\.?ruff\.toml$/)) format("ruff", "Ruff", "ruff format", ["*.py", "*.pyi"]);
  else if (/\bblack\b/.test(python)) format("black", "Black", "black -q", ["*.py", "*.pyi"]);
  if (has(/^[._]clang-format$/)) format("clang-format", "clang-format", "clang-format -i", ["*.c", "*.h", "*.cc", "*.cpp", "*.cxx", "*.hh", "*.hpp", "*.hxx"]);
  if (cargo) format("rustfmt", "rustfmt", `rustfmt --edition ${/^\s*edition\s*=\s*"(\d{4})"/m.exec(cargo)?.[1] ?? "2021"}`, ["*.rs"]);
  if (has("go.mod")) format("gofmt", "gofmt", "gofmt -w", ["*.go"]);
  if (depends("eslint")) list.push({ id: "eslint", hook: "pre-commit", kind: "check", name: "Lint with ESLint", command: "npx --no-install eslint", files: ["*.js", "*.jsx", "*.mjs", "*.cjs", "*.ts", "*.tsx"], note: "Checks the staged files" });

  const runner = has("pnpm-lock.yaml") ? "pnpm run" : has("yarn.lock") ? "yarn run" : has(/^bun\.lockb?$/) ? "bun run" : "npm run";
  const scripts = Object.entries(pkg.scripts ?? {}).filter(([name, body]) => /^[\w:.-]+$/.test(name) && !/no test specified/.test(body)).map(([name]) => name);
  if (scripts.includes("typecheck")) list.push({ id: "typecheck", hook: "pre-commit", kind: "check", name: "Check types", command: `${runner} typecheck`, note: "Checks the whole project before each commit" });
  const tests = scripts.filter((name) => /^test(:|$)/.test(name));
  for (const name of ["test", "test:all", "test:unit", "test:regression"].filter((entry) => tests.includes(entry))) test(`script-${name}`, `Run ${name}`, `${runner} ${name}`);
  if (!tests.some((name) => ["test", "test:all", "test:unit", "test:regression"].includes(name)) && tests[0]) test(`script-${tests[0]}`, `Run ${tests[0]}`, `${runner} ${tests[0]}`);
  if (/\bpytest\b/.test(python) || has("pytest.ini") || has("conftest.py")) test("pytest", "Run pytest", windowsHere ? "python -m pytest -q" : "python3 -m pytest -q");
  if (cargo) test("cargo-test", "Run cargo test", "cargo test --quiet");
  if (has("go.mod")) test("go-test", "Run go test", "go test ./...");
  if (has(/\.(sln|slnx|csproj)$/)) test("dotnet-test", "Run dotnet test", "dotnet test --nologo -v quiet");
  if (/^test:/m.test(await read("Makefile"))) test("make-test", "Run make test", "make test");

  list.push(
    { id: "markers", hook: "pre-commit", kind: "check", name: "No conflict markers", git: true, note: "Stops a commit with <<<<<<< or >>>>>>> left in it",
      command: "found=$(git diff --cached --check | grep 'leftover conflict marker'); [ -z \"$found\" ] || { printf '%s\\n' \"$found\" >&2; exit 1; }" },
    { id: "large", hook: "pre-commit", kind: "check", name: "No files over 10 MB", git: true, note: "Large files belong in Git LFS",
      command: "found=$(git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMR | while IFS= read -r file; do size=$(git cat-file -s \":$file\" 2>/dev/null) && [ \"$size\" -gt 10485760 ] && printf '%s\\n' \"$file\"; done)\n[ -z \"$found\" ] || { printf 'Over 10 MB:\\n%s\\n' \"$found\" >&2; exit 1; }" },
    { id: "conventional", hook: "commit-msg", kind: "check", name: "Conventional commit message", note: "Subjects such as \"feat(parser): accept empty input\"",
      command: "head -n 1 \"$1\" | grep -qE '^((build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\\([^)]+\\))?!?: .|Merge |Revert |fixup! |squash! )' || { echo 'Start the subject with a type, such as \"fix: …\" or \"feat(parser): …\".' >&2; exit 1; }" },
  );
  return list;
}
