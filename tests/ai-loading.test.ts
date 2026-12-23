// "Save & test" in Settings → AI assistant: saving starts loading the model in
// the background, and the test must wait for that same load, however the model
// is served, instead of getting in its way or giving up.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

if (process.platform === "win32") { console.log("ai loading: skipped on Windows (the stand-in llama-server is a shell script)"); process.exit(0); }

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-aiload-")));
Object.assign(process.env, { HOME: temp, CHRONO_CONFIG_DIR: path.join(temp, "cfg") });
const ai = await import("../server/src/ai.ts");
const llm = await import("../server/src/localLlm.ts");
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A llama-server that takes a while to load and to stop, and notes every start.
const starts = path.join(temp, "starts");
fs.writeFileSync(starts, "");
fs.writeFileSync(path.join(temp, "mock.mjs"), `
import http from "node:http"; import fs from "node:fs";
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
if (process.argv.includes("--help")) { console.log("--mlock"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(starts)}, arg("-c") + "\\n");
const at = Date.now(); const loading = () => Date.now() - at < 900;
const server = http.createServer((req, res) => {
  if (loading()) { res.writeHead(503); res.end(JSON.stringify({ error: { message: "Loading model" } })); return; }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: "ready" } }] }));
});
server.on("error", (error) => { console.error(error.message); process.exit(1); });
server.listen(Number(arg("--port")), arg("--host"));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
`);
const binary = path.join(temp, "llama-server");
fs.writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${path.join(temp, "mock.mjs")}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(temp, "a.gguf"), "x");
const port = 20000 + (process.pid % 2000);
const count = () => fs.readFileSync(starts, "utf8").split("\n").filter(Boolean).length;
/** What the settings page does: save (which starts loading), then test. */
const saveAndTest = async (update: Parameters<typeof ai.saveAiSettings>[0]) => {
  await ai.saveAiSettings(update);
  void ai.warmUpAi();
  return ai.testAi();
};

try {
  const first = await saveAndTest({ provider: "llamacpp", llamaBinary: binary, modelsDir: temp, activeModel: "a.gguf", port, contextSize: 1024, lockInRam: true });
  ok(first.ok, `the first test waits for the model (${first.message})`);
  ok(count() === 1, `and loads it once (${count()})`);
  const changed = await saveAndTest({ contextSize: 2048 });
  ok(changed.ok, `changed settings: the test waits for the reload (${changed.message})`);
  ok(count() === 2, `one reload (${count()})`);
  void saveAndTest({ contextSize: 3072 }).catch(() => undefined);
  await sleep(500);
  const again = await saveAndTest({ contextSize: 4096 });
  ok(again.ok, `saved again while still loading: the last settings win (${again.message})`);
  await llm.stopLlamaServer();
  const manual = await saveAndTest({ autoStart: false });
  ok(manual.ok, `the test starts the server even when it is not started automatically (${manual.message})`);
} finally {
  await llm.stopLlamaServer();
}

// Servers Chrono does not run: Ollama and one on the network.
let mode = "loading";
let since = 0;
const asked: Array<{ url: string; body: Record<string, unknown> }> = [];
const server = http.createServer((request, response) => {
  let raw = "";
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", async () => {
    const body = JSON.parse(raw || "{}") as Record<string, unknown>;
    asked.push({ url: request.url ?? "", body });
    const send = (status: number, value: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (request.url === "/api/generate") {
      if (mode === "missing") return send(404, { error: "model 'none' not found" });
      if (body.prompt === undefined) { await sleep(400); return send(200, { response: "", done: true }); }
      return send(200, { response: "ready" });
    }
    since ||= Date.now();
    if (mode === "loading" && Date.now() - since < 1500) return send(503, { error: { message: "Loading model", type: "unavailable_error" } });
    if (mode === "thinking") return send(200, { choices: [{ message: { content: "<think>still going" } }] });
    if (mode === "broken") return send(500, { error: { message: "out of memory" } });
    send(200, { choices: [{ message: { content: "ready" } }] });
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
try {
  const ollama = await saveAndTest({ provider: "ollama", ollamaUrl: url, ollamaModel: "small" });
  ok(ollama.ok, `Ollama: ${ollama.message}`);
  const load = asked.findIndex((entry) => entry.body.prompt === undefined);
  ok(load >= 0 && load < asked.findIndex((entry) => entry.body.prompt !== undefined), "Ollama loads the model before it is asked");
  mode = "missing";
  const missing = await saveAndTest({ ollamaModel: "none" });
  ok(!missing.ok && /ollama pull none/.test(missing.message), `a model Ollama does not have: ${missing.message}`);
  mode = "loading";
  const network = await saveAndTest({ provider: "network", netUrl: url });
  ok(network.ok, `a network server still loading is waited for (${network.message})`);
  ok(Number(asked.at(-1)!.body.max_tokens) >= 512, "room for a model that thinks before it answers");
  mode = "thinking";
  const thinking = await ai.testAi();
  ok(!thinking.ok && /empty/.test(thinking.message), `nothing but thoughts: ${thinking.message}`);
  mode = "broken";
  const broken = await ai.testAi();
  ok(!broken.ok && /out of memory/.test(broken.message), `the server's own error is shown: ${broken.message}`);
} finally {
  server.close();
  await ai.shutdownAi();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`ai loading: ${checks} checks passed`);
process.exit(0);
