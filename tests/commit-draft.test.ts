// Commit drafts see what will be committed: staged changes in the project and
// inside its submodules (staged from the parent), and staged submodule
// pointers with the commits they bring.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-draft-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" });
const { draftCommitMessage } = await import("../server/src/commitWriter.ts");
const { stagePathsNested } = await import("../server/src/nestedCommit.ts");
const ai = await import("../server/src/ai.ts");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };

const lib = path.join(temp, "lib");
fs.mkdirSync(lib); git(lib, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(lib, "parser.ts"), "export const parse = 1;\n"); git(lib, "add", "."); git(lib, "commit", "-qm", "lib 1");
const app = path.join(temp, "app");
fs.mkdirSync(app); git(app, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(app, "r.txt"), "app\n"); git(app, "add", "."); git(app, "commit", "-qm", "app");
git(app, "submodule", "add", "-q", lib, "lib"); git(app, "commit", "-qm", "add lib");
const sub = path.join(app, "lib");

await ai.saveAiSettings({ provider: "off" });
await assert.rejects(() => draftCommitMessage(app, "auto"), /no staged changes/); checks += 1;

// 1. Changes staged inside the submodule from the parent: the parent's own
//    index is unchanged, yet the draft describes them.
fs.writeFileSync(path.join(sub, "parser.ts"), "export const parse = 2;\n");
await stagePathsNested(app, ["lib"]);
ok(git(app, "diff", "--cached", "--name-only") === "", "setup: the project's own index has nothing staged");
let draft = await draftCommitMessage(app, "auto");
ok(draft.files.length === 1 && draft.files[0].path === "lib/parser.ts" && draft.files[0].additions === 1, `changes staged inside a submodule are drafted from, under their full path (${draft.subject})`);
git(sub, "reset", "-q");

// 2. Only a staged submodule pointer: the draft names the commits it brings.
fs.writeFileSync(path.join(sub, "parser.ts"), "export const parse = 3;\n"); git(sub, "commit", "-qam", "Fix the parser for empty input");
fs.writeFileSync(path.join(sub, "lexer.ts"), "export const lex = 1;\n"); git(sub, "add", "."); git(sub, "commit", "-qm", "Add a lexer");
git(app, "add", "lib");
draft = await draftCommitMessage(app, "auto");
ok(draft.files.length === 1 && draft.files[0].submodule && draft.files[0].additions === null, "a staged pointer is marked as a submodule, not as +1/−1");
ok(draft.subject === "chore: update submodule lib" && /Add a lexer/.test(draft.body) && /Fix the parser for empty input/.test(draft.body), `the offline draft lists the commits the pointer brings (${draft.subject} | ${draft.body.split("\n")[0]})`);

// 3. The AI is shown those commits too.
let prompt = "";
const server = http.createServer((request, response) => {
  let body = ""; request.on("data", (chunk) => { body += chunk; }); request.on("end", () => {
    prompt = (JSON.parse(body).messages as Array<{ content: string }>).map((message) => message.content).join("\n");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ subject: "chore: bump lib for the lexer and parser fix", body: "" }) } }] }));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
await ai.saveAiSettings({ provider: "network", netUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
draft = await draftCommitMessage(app, "auto");
ok(draft.source === "network" && draft.subject === "chore: bump lib for the lexer and parser fix", "the AI's draft is used");
ok(/Submodule lib moves from [0-9a-f]{8} to [0-9a-f]{8}, bringing these commits/.test(prompt) && /- Add a lexer/.test(prompt) && /- Fix the parser for empty input/.test(prompt), "the AI is told which commits the submodule update brings");
server.close();

fs.rmSync(temp, { recursive: true, force: true });
console.log(`commit draft: ${checks} checks passed`);
