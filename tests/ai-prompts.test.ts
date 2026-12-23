// Issue #16: the user's system prompt reaches every AI request, and AI commit
// drafts follow the commit message template from Settings → AI assistant.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-aiprompt-")));
Object.assign(process.env, { HOME: temp, CHRONO_CONFIG_DIR: path.join(temp, "cfg"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };

// An OpenAI-compatible server that records what it was asked.
const seen: Array<{ system: string; prompt: string }> = [];
const server = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const messages = (JSON.parse(body || "{}").messages ?? []) as Array<{ role: string; content: string }>;
    seen.push({ system: messages.find((m) => m.role === "system")?.content ?? "", prompt: messages.find((m) => m.role === "user")?.content ?? "" });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ subject: "feat(parser): accept empty input", body: "Empty files no longer fail.\n\nRefs: #42" }) } }] }));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const ai = await import("../server/src/ai.ts");
const { draftCommitMessage } = await import("../server/src/commitWriter.ts");
try {
  eq(ai.withUserPrompt("Base.", ""), "Base.", "no user prompt: the built-in one alone");
  // The defaults: there until the user writes something else, or clears them.
  const fresh = await ai.getAiSettings();
  eq([fresh.systemPrompt, fresh.commitTemplate], [ai.DEFAULT_SYSTEM_PROMPT, ai.DEFAULT_COMMIT_TEMPLATE], "a new installation starts with the default prompt and template");
  const settingsFile = path.join(temp, "cfg", "ai.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ provider: "off", systemPrompt: "", commitTemplate: "Mine: <x>" }));
  const older = await ai.getAiSettings();
  eq([older.systemPrompt, older.commitTemplate], [ai.DEFAULT_SYSTEM_PROMPT, "Mine: <x>"], "settings from before the defaults: empty fields get them, own text stays");
  const cleared = await ai.saveAiSettings({ systemPrompt: "", commitTemplate: "" });
  eq([cleared.systemPrompt, cleared.commitTemplate, cleared.defaultSystemPrompt], ["", "", ai.DEFAULT_SYSTEM_PROMPT], "cleared stays cleared, and the default can be brought back");
  const template = "<type>(<scope>): <summary>\n\n<why>\n\nRefs: <issue>";
  const saved = await ai.saveAiSettings({ provider: "network", netUrl: url, systemPrompt: "  Write in British English.\r\nMention the module.  ", commitTemplate: template });
  eq([saved.systemPrompt, saved.commitTemplate], ["Write in British English.\nMention the module.", template], "system prompt and template saved (trimmed, LF)");
  await assert.rejects(() => ai.saveAiSettings({ systemPrompt: "x".repeat(8001) }), /at most 8000/); checks += 1;

  const repo = path.join(temp, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  fs.writeFileSync(path.join(repo, "parser.ts"), "export const parse = (s: string) => s;\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  const draft = await draftCommitMessage(repo, "auto");
  const ask = seen.at(-1)!;
  eq([ask.system.includes("Write in British English.\nMention the module."), ask.system.startsWith("You write Git commit messages.")], [true, true], "the user's system prompt follows the built-in one");
  eq(ask.prompt.includes(`MUST follow this layout`) && ask.prompt.includes(template), true, "the commit template is in the request");
  eq([draft.subject, draft.source], ["feat(parser): accept empty input", "network"], "the draft is the model's answer");

  await ai.aiComplete({ system: "You review Git changes.", prompt: "diff" });
  eq(seen.at(-1)!.system.includes("Mention the module."), true, "other AI requests get the system prompt too");
  await ai.saveAiSettings({ systemPrompt: "", commitTemplate: "" });
  await draftCommitMessage(repo, "auto");
  eq([seen.at(-1)!.system.includes("Additional instructions"), seen.at(-1)!.prompt.includes("template")], [false, false], "cleared: neither is sent");
} finally {
  server.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`ai prompts: ${checks} checks passed`);
