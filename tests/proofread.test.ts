// Spelling and grammar check of commit messages: single corrections out of a
// corrected text (src/proofread.ts), and the request to the model (server).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyCorrections, corrections } from "../src/proofread.ts";

let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };
const changes = (text: string, corrected: string) => corrections(text, corrected)?.map((item) => `${item.before}→${item.after} (${item.kind})`);
const applied = (text: string, corrected: string) => applyCorrections(text, corrections(text, corrected)!);

eq(changes("Fix teh parser, it dont fail", "Fix the parser, it doesn't fail"), ["teh→the (spelling)", "dont→doesn't (grammar)"], "single words");
eq(changes("Javitja a hibás betöltest", "Javítja a hibás betöltést"), ["Javitja→Javítja (spelling)", "betöltest→betöltést (spelling)"], "Hungarian accents");
eq(changes("Behebt den fehler beim Laden", "Behebt den Fehler beim Laden"), ["fehler→Fehler (spelling)"], "German capitals");
eq(changes("Исправлена ошипка", "Исправлена ошибка"), ["ошипка→ошибка (spelling)"], "Cyrillic");
eq(changes("修正错别子", "修正错别字")?.length, 1, "Chinese");
eq(changes("Add button to page", "Add a button to the page"), ["Add→Add a (grammar)", "to→to the (grammar)"], "an added word is shown with its neighbour");
eq(changes("Fix the the bug", "Fix the bug")?.length, 1, "a doubled word");
eq(applied("Fix the the bug", "Fix the bug"), "Fix the bug", "is removed cleanly");
eq(changes("However it works", "However, it works"), ["However→However, (punctuation)"], "a missing comma");
eq(changes("nothing wrong here", "nothing wrong here"), [], "nothing to correct");

// What must stay, whatever the model did.
eq(changes("feat(parsr): suport `teh` in parseFoo and src/teh.ts", "feat(parser): support `the` in ParseFoo and src/the.ts"), ["suport→support (spelling)"], "type and scope, code, identifiers and paths are left alone");
eq(changes("Fix typo\n\nRefs: #42\nSigned-off-by: Jon Smiht <jon@x.org>", "Fix typo\n\nRefs: #43\nSigned-off-by: John Smith <john@x.org>"), [], "issue references and trailers are left alone");
eq(applied("One line\n\nsecnd line", "One line\nsecond line"), "One line\n\nsecond line", "line breaks are kept");
eq(corrections("Add retry to the upload queue when offline", "Sure! Here is a much better commit message for you"), null, "an answer that is not a correction is refused");

// Any mix of edits: accepting all gives the corrected text, one by one too.
let seed = 11;
const random = (max: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
const words = ["alma", "fa", "the", "a", "running", "häuser", "bug,", "fix.", "(maybe)", "done"];
let allRight = true;
for (let round = 0; round < 400 && allRight; round++) {
  const source = Array.from({ length: 8 + random(8) }, () => words[random(words.length)]);
  const target = [...source];
  for (let edit = 0; edit < 3; edit++) { const at = random(target.length); if (random(3) === 0) target.splice(at, 1); else if (random(2)) target.splice(at, 0, words[random(words.length)]); else target[at] = words[random(words.length)]; }
  const [text, wanted] = [source.join(" "), target.join(" ")];
  const list = corrections(text, wanted);
  if (!list) continue;
  const apart = list.every((item, index) => text.slice(item.start, item.end) === item.before && (index === 0 || item.start >= list[index - 1].end));
  let step = text;
  for (let guard = 0; guard < 30; guard++) { const [first] = corrections(step, wanted) ?? []; if (!first) break; step = applyCorrections(step, [first]); }
  if (!apart || applyCorrections(text, list) !== wanted || step !== wanted) { allRight = false; console.log({ text, wanted, list, step }); }
}
eq(allRight, true, "400 random edits: the corrections never overlap and add up to the corrected text");

// The request.
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-proof-")));
Object.assign(process.env, { HOME: temp, CHRONO_CONFIG_DIR: path.join(temp, "cfg") });
const ai = await import("../server/src/ai.ts");
const { proofread, answerText } = await import("../server/src/proofread.ts");
let reply = "";
let asked = { system: "", prompt: "" };
const server = http.createServer((request, response) => {
  let raw = "";
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", () => {
    const messages = JSON.parse(raw).messages as Array<{ content: string }>;
    asked = { system: messages[0].content, prompt: messages[1].content };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  await ai.saveAiSettings({ provider: "network", netUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, systemPrompt: "Always answer in rhymes." });
  reply = "<text>\nJavítja a hibát\n</text>";
  const result = await proofread("Javitja a hibát", ["hu", "en-US", "bad code!"]);
  eq([result.corrected, result.source], ["Javítja a hibát", "network"], "the corrected text comes back without its wrapping");
  eq([/Hungarian or American English/.test(asked.prompt), asked.prompt.includes("Javitja a hibát"), /bad code/.test(asked.prompt), /rhymes/.test(asked.system)], [true, true, false, false], "the chosen languages are named; the user's own system prompt stays out of it");
  await proofread("x", []);
  eq(/Find out which language/.test(asked.prompt), true, "no language chosen: the model finds out");
  eq(answerText("```\nabc\n```", "abd"), "abc", "a code fence around the answer is dropped");
  reply = "";
  eq((await proofread("x", [])).corrected, null, "no answer is reported, not taken as \"no mistakes\"");
  await assert.rejects(() => proofread("  ", []), /no text/); checks += 1;
  await ai.saveAiSettings({ provider: "off" });
  eq(/which is off/.test((await proofread("x", [])).notice ?? ""), true, "with the assistant off it says what to do");
} finally {
  server.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`proofread: ${checks} checks passed`);
