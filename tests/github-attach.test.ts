// Issue #22: images pasted into issues and comments are committed to the
// chrono-attachments branch and linked with a URL GitHub renders.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-attach-")));
Object.assign(process.env, { HOME: temp, CHRONO_CONFIG_DIR: path.join(temp, "cfg") });
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };

let branchExists = false;
const calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
const server = http.createServer((request, response) => {
  let raw = "";
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", () => {
    const url = new URL(request.url ?? "/", "http://x");
    calls.push({ method: request.method ?? "", path: decodeURIComponent(url.pathname), body: raw ? JSON.parse(raw) : null });
    const send = (status: number, data: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(data)); };
    const p = url.pathname;
    if (p === "/repos/o/r/git/ref/heads/chrono-attachments") return branchExists ? send(200, { object: { sha: "c1" } }) : send(404, { message: "Not Found" });
    if (p === "/repos/o/r/git/trees") return send(201, { sha: "t1" });
    if (p === "/repos/o/r/git/commits") return send(201, { sha: "c1" });
    if (p === "/repos/o/r/git/refs") { branchExists = true; return send(201, { ref: "refs/heads/chrono-attachments" }); }
    if (p.startsWith("/repos/o/r/contents/images/") && request.method === "PUT") return send(201, { content: { path: p } });
    send(404, { message: `no mock ${p}` });
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v3`;
// Route /api/v3/... to the mock's /repos/... (GitHub Enterprise layout).
const original = server.listeners("request")[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
server.removeAllListeners("request");
server.on("request", (req, res) => { req.url = (req.url ?? "").replace(/^\/api\/v3/, ""); original(req, res); });

const github = await import("../server/src/github.ts");
const target = { apiBase, owner: "o", repository: "r" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
try {
  const first = await github.uploadAttachment(target, "tok", { name: "Screen Shot 1.png", type: "image/png", base64: png.toString("base64") });
  eq(calls.map((call) => `${call.method} ${call.path}`).slice(0, 4), ["GET /repos/o/r/git/ref/heads/chrono-attachments", "POST /repos/o/r/git/trees", "POST /repos/o/r/git/commits", "POST /repos/o/r/git/refs"], "first image: the attachments branch is created");
  eq(calls[2].body?.parents, [], "as an orphan branch that shares nothing with the code");
  const put = calls.find((call) => call.method === "PUT")!;
  eq([put.body?.branch, Buffer.from(String(put.body?.content), "base64").equals(png)], ["chrono-attachments", true], "the image is committed to that branch");
  eq(/^images\/\d{4}\/\d\d\/[a-z0-9]+-[a-z0-9]+-Screen-Shot-1\.png$/.test(first.path), true, `stored under images/<year>/<month>/ (${first.path})`);
  eq(first.url, `http://127.0.0.1:${(server.address() as { port: number }).port}/o/r/blob/chrono-attachments/${first.path}?raw=true`, "linked through the web host, so private repositories render it");
  eq(first.markdown, `![Screen-Shot-1](${first.url})`, "as Markdown");
  calls.length = 0;
  await github.uploadAttachment(target, "tok", { name: "b.jpg", type: "image/jpeg", base64: png.toString("base64") });
  eq(calls.map((call) => call.method), ["GET", "PUT"], "later images reuse the branch");
  await assert.rejects(() => github.uploadAttachment(target, "tok", { name: "x.exe", type: "application/octet-stream", base64: "AA==" }), /only PNG/); checks += 1;
  await assert.rejects(() => github.uploadAttachment(target, "tok", { name: "big.png", type: "image/png", base64: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") }), /10 MB/); checks += 1;
  await assert.rejects(() => github.uploadAttachment(target, "", { name: "a.png", type: "image/png", base64: "AA==" }), /connect to GitHub/); checks += 1;
  eq(github.webBase("https://api.github.com"), "https://github.com", "github.com links go to github.com");
} finally {
  server.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`github attachments: ${checks} checks passed`);
