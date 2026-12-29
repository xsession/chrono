// The terminal's Git help: suggestions for the line being typed, warnings
// before commands that throw work away, and following what is typed.
import assert from "node:assert/strict";
import { lineAfter, suggest, warning, type GitContext } from "../src/gitComplete.ts";

let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const context: GitContext = { current: "main", branches: ["main", "feature/login", "feature/logout", "fix/typo"], remoteBranches: ["origin/main", "origin/release/2.0", "origin/feature/login"], remotes: ["origin", "upstream"], tags: ["v1.0", "v1.1"], files: ["src/app.ts", "README.md"] };
const labels = (line: string) => suggest(line, context).map((item) => item.label);

ok(labels("").includes("git status"), "an empty line offers everyday commands");
eq(suggest("gi", context)[0], { label: "git status", insert: "t status", hint: "what changed" }, "and completes them from what is typed");
eq(labels("ls -la"), [], "another command gets no suggestions");
eq(labels("git sw"), ["switch"], "a subcommand by its first letters");
eq(suggest("git sw", context)[0].insert, "itch ", "the rest of the word and a space");
eq(labels("git switch "), ["feature/login", "feature/logout", "fix/typo", "release/2.0", "-c", "-", "--detach"], "switch: other local branches, remote ones not here yet, then options");
eq(labels("git switch fea"), ["feature/login", "feature/logout"], "filtered by what is typed");
eq(suggest("git switch feature/logi", context)[0].insert, "n ", "completing the rest of a branch name");
eq(labels("git merge "), ["feature/login", "feature/logout", "fix/typo", "origin/main", "origin/release/2.0", "origin/feature/login", "v1.0", "v1.1"], "merge: branches, remote branches and tags");
eq(labels("git push "), ["origin", "upstream", "--force-with-lease", "-u", "--tags", "--dry-run"], "push: the remote first");
eq(labels("git push origin ").slice(0, 2), ["main", "feature/login"], "then the branch, the current one first");
eq(labels("git push --f"), ["--force-with-lease"], "options by their first letters");
eq(labels("git add "), ["src/app.ts", "README.md", "-A", "-p", "."], "add: the changed files");
eq(labels("git checkout -- "), ["src/app.ts", "README.md"], "files after --");
eq(labels("git stash "), ["push -m \"\"", "pop", "apply", "list", "show -p", "drop"], "stash: what to do with it");
eq(labels("git commit "), ["-m \"\"", "--amend", "--amend --no-edit", "-a", "--fixup"], "commit: its options");
eq(suggest("git commit ", context)[0].insert, "-m \"\"", "an option that takes a value gets no space after it");
eq(labels("git status"), [], "a finished word offers nothing");

ok(warning("git reset --hard HEAD~1")?.includes("uncommitted"), "reset --hard is warned about");
ok(warning("git push --force origin main") && warning("git push -f"), "so is a plain force push");
eq(warning("git push --force-with-lease"), null, "but not force-with-lease");
ok(warning("git clean -fd"), "clean -fd");
eq(warning("git clean -nfd"), null, "a dry run of clean is fine");
ok(warning("git checkout -- .") && warning("git restore ."), "discarding everything");
ok(warning("git branch -D old") && warning("git stash drop") && warning("git rebase main") && warning("git commit --amend"), "other commands that rewrite or delete");
eq([warning("git rebase --continue"), warning("git status"), warning("rm -rf ."), warning("git reset --soft HEAD~1")], [null, null, null, null], "harmless and non-Git commands are not");

eq(lineAfter("", "git st"), "git st", "typed characters are followed");
eq(lineAfter("git stt", "\x7f"), "git st", "backspace");
eq(lineAfter("git status", "\r"), "", "Enter starts a new line");
eq(lineAfter("git st", "\t"), null, "after Tab the line is unknown");
eq(lineAfter(null, "abc"), null, "and stays unknown");
eq(lineAfter(null, "x\rgit"), "git", "until the next Enter");
eq(lineAfter("git commit -m", "\x1b[A"), null, "an arrow key (history) makes it unknown");
eq(lineAfter("git push origin", "\x17"), "git push ", "Ctrl+W removes the last word");
eq(lineAfter("whatever", "\x03"), "", "Ctrl+C clears the line");
console.log(`git complete: ${checks} checks passed`);
