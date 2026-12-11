// Update checker: versions, release selection, the changes between versions,
// checked downloads, and updating an AppImage and a git checkout, against a
// mock GitHub API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-update-")));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: process.env, stdio: "pipe" }).trim();
let checks = 0;
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };

// A "Chrono" checkout at 1.0.0 whose remote has v1.1.0 (and a pre-release).
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" });
const upstream = path.join(temp, "upstream");
fs.mkdirSync(upstream);
git(upstream, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(upstream, "package.json"), JSON.stringify({ name: "chrono-next", version: "1.0.0" }));
fs.writeFileSync(path.join(upstream, "package-lock.json"), "{}");
fs.mkdirSync(path.join(upstream, "node_modules/.bin"), { recursive: true });
git(upstream, "add", "package.json", "package-lock.json"); git(upstream, "commit", "-qm", "1.0.0"); git(upstream, "tag", "v1.0.0");
const bare = path.join(temp, "remote.git");
const checkout = path.join(temp, "checkout");
execFileSync("git", ["clone", "-q", "--bare", upstream, bare]);
execFileSync("git", ["clone", "-q", bare, checkout]);
fs.writeFileSync(path.join(upstream, "feature.txt"), "new");
fs.writeFileSync(path.join(upstream, "package.json"), JSON.stringify({ name: "chrono-next", version: "1.1.0" }));
git(upstream, "add", "."); git(upstream, "commit", "-qm", "Add a feature"); git(upstream, "tag", "v1.1.0");
git(upstream, "push", "-q", bare, "main", "--tags");
// npx --no-install vite build finds this stand-in instead of the real Vite.
fs.mkdirSync(path.join(checkout, "node_modules/.bin"), { recursive: true });
fs.writeFileSync(path.join(checkout, "node_modules/.bin/vite"), "#!/bin/sh\necho built the UI\n", { mode: 0o755 });
fs.writeFileSync(path.join(checkout, ".git/info/exclude"), "node_modules\n");

const appimage = Buffer.from("new AppImage contents");
const sha = createHash("sha256").update(appimage).digest("hex");
const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://x");
  const send = (status: number, data: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(data)); };
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const assets = (version: string) => [
    { name: `Chrono-${version}-linux-x86_64.AppImage`, size: appimage.length, browser_download_url: `${base}/dl/app` },
    { name: `Chrono-${version}-linux-amd64.deb`, size: 10, browser_download_url: `${base}/dl/deb` },
    { name: `Chrono-Setup-${version}-x64.exe`, size: 10, browser_download_url: `${base}/dl/exe` },
    { name: "SHA256SUMS.txt", size: 100, browser_download_url: `${base}/dl/sums` },
  ];
  if (url.pathname === "/repos/xsession/chrono/releases") return send(200, [
    { tag_name: "v1.2.0-beta.1", name: "Chrono 1.2.0-beta.1", html_url: "u3", published_at: "2026-11-29T00:00:00Z", body: "beta", prerelease: true, draft: false, assets: assets("1.2.0-beta.1") },
    { tag_name: "v1.1.0", name: "Chrono 1.1.0", html_url: "https://github.com/xsession/chrono/releases/tag/v1.1.0", published_at: "2026-11-28T00:00:00Z", body: "## Downloads\n| a | b |\n\n## What's Changed\n* Add a feature\n\n**Full Changelog**: x", prerelease: false, draft: false, assets: assets("1.1.0") },
    { tag_name: "v1.0.5", name: "Chrono 1.0.5", html_url: "u1", published_at: "2026-11-25T00:00:00Z", body: "Fixes", prerelease: false, draft: false, assets: assets("1.0.5") },
    { tag_name: "v1.0.0", name: "Chrono 1.0.0", html_url: "u0", published_at: "2026-11-20T00:00:00Z", body: "", prerelease: false, draft: false, assets: assets("1.0.0") },
    { tag_name: "v2.0.0", name: "draft", html_url: "", published_at: "", body: "", prerelease: false, draft: true, assets: assets("2.0.0") },
  ]);
  if (url.pathname === "/repos/xsession/chrono/compare/v1.0.0...v1.1.0") return send(200, { html_url: "https://github.com/xsession/chrono/compare/v1.0.0...v1.1.0", total_commits: 2, commits: [
    { sha: "a".repeat(40), html_url: "c1", commit: { message: "First\n\nbody", author: { name: "Ann", date: "2026-11-21T00:00:00Z" } } },
    { sha: "b".repeat(40), html_url: "c2", commit: { message: "Second", author: { name: "Bob", date: "2026-11-27T00:00:00Z" } } },
  ], files: [{ filename: "a.ts", status: "modified", additions: 5, deletions: 2 }, { filename: "b.ts", status: "added", additions: 10, deletions: 0 }] });
  if (url.pathname === "/dl/app") { response.writeHead(302, { location: "/dl/app-blob" }); return response.end(); }
  if (url.pathname === "/dl/app-blob") { response.writeHead(200, { "content-length": String(appimage.length) }); return response.end(appimage); }
  if (url.pathname === "/dl/sums") { response.writeHead(200); return response.end(`${sha}  Chrono-1.1.0-linux-x86_64.AppImage\n${"0".repeat(64)}  Chrono-1.1.0-linux-amd64.deb\n`); }
  if (url.pathname === "/dl/deb") { response.writeHead(200); return response.end("not the real package"); }
  send(404, { message: url.pathname });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
Object.assign(process.env, { CHRONO_UPDATE_API: `http://127.0.0.1:${port}`, CHRONO_UPDATE_ROOT: checkout, CHRONO_CONFIG_DIR: path.join(temp, "cfg"), CHRONO_PARENT_PIPE: "1", CHRONO_APP_PACKAGED: "0" });
const updater = await import("../server/src/updater.ts");

try {
  eq([updater.compareVersions("1.10.0", "1.9.9"), updater.compareVersions("1.2.0-beta.1", "1.2.0"), updater.compareVersions("v1.1.0", "1.1.0"), updater.compareVersions("1.0", "1.0.1")], [1, -1, 0, -1], "version order, pre-releases before releases");
  eq(updater.cleanNotes("## Downloads\n| x |\n\n## What's Changed\n* A\n"), "## What's Changed\n* A", "downloads table removed from the notes");
  eq(updater.installKind({ ...process.env, CHRONO_PARENT_PIPE: undefined }), "server", "no desktop shell: server");
  eq(updater.installKind({ ...process.env, APPIMAGE: "/x/Chrono.AppImage" }), "appimage", "AppImage detected");
  eq(updater.installKind(process.env), "git", "desktop app from a git checkout");

  // Packaged app: the server runs from resources/app.asar.unpacked, and
  // package.json is only inside resources/app.asar (here a plain folder).
  const resources = path.join(temp, "resources");
  fs.mkdirSync(path.join(resources, "app.asar.unpacked"), { recursive: true });
  fs.mkdirSync(path.join(resources, "app.asar"), { recursive: true });
  fs.writeFileSync(path.join(resources, "app.asar", "package.json"), JSON.stringify({ version: "1.1.10" }));
  const unpacked = path.join(resources, "app.asar.unpacked");
  eq([updater.currentVersion({}, unpacked), updater.currentVersion({ CHRONO_APP_VERSION: "2.0.0" }, unpacked), updater.currentVersion({}, path.join(temp, "nowhere"))], ["1.1.10", "2.0.0", "0.0.0"], "packaged app knows its version (from app.asar or the desktop shell), not 0.0.0");

  let check = await updater.checkForUpdate({ force: true });
  eq([check.current, check.latest, check.newer, check.releases.map((release) => release.version)], ["1.0.0", "1.1.0", true, ["1.1.0", "1.0.5"]], "newest stable release found; drafts and pre-releases left out");
  eq(check.release?.notes, "## What's Changed\n* Add a feature\n\n**Full Changelog**: x", "notes without the downloads table");
  eq([check.canInstall, check.asset], [true, null], "a git checkout updates without a download");
  eq((await updater.checkForUpdate({ force: true, prerelease: true })).latest, "1.2.0-beta.1", "pre-releases when asked for");

  const diff = await updater.updateDiff("1.0.0", "1.1.0");
  eq([diff.totalCommits, diff.commits.map((commit) => commit.subject), diff.additions, diff.deletions, diff.files.length], [2, ["Second", "First"], 15, 2, 2], "changes between the versions, newest commit first");

  // Checked downloads
  check = await updater.checkForUpdate({ force: true });
  const assets = (await (await fetch(`http://127.0.0.1:${port}/repos/xsession/chrono/releases`)).json() as Array<{ tag_name: string; assets: Array<{ name: string; size: number; browser_download_url: string }> }>)[1].assets.map((asset) => ({ name: asset.name, size: asset.size, url: asset.browser_download_url }));
  eq(updater.pickAsset("appimage", assets, "1.1.0")?.name, "Chrono-1.1.0-linux-x86_64.AppImage", "AppImage asset picked");
  eq(updater.pickAsset("windows-installer", assets, "1.1.0")?.name, "Chrono-Setup-1.1.0-x64.exe", "Windows installer for this architecture");
  const sums = await (await fetch(`http://127.0.0.1:${port}/dl/sums`)).text();
  const good = await updater.download(assets[0], sums, path.join(temp, "dl", "app"), null);
  eq(fs.readFileSync(good).equals(appimage), true, "download follows the redirect and matches its checksum");
  await assert.rejects(() => updater.download(assets[1], sums, path.join(temp, "dl", "deb"), null), /damaged/); checks += 1; console.log("  ok  a download with the wrong checksum is refused");
  eq(fs.existsSync(path.join(temp, "dl", "deb")) || fs.existsSync(path.join(temp, "dl", "deb.part")), false, "and nothing of it is left behind");

  // AppImage: swapped in place
  const image = path.join(temp, "Chrono.AppImage");
  fs.writeFileSync(image, "old");
  process.env.APPIMAGE = image;
  const appResult = await updater.installUpdate();
  eq([appResult.next, fs.readFileSync(image, "utf8"), (fs.statSync(image).mode & 0o111) !== 0], ["restart", "new AppImage contents", true], "AppImage replaced by the new one, executable, restart next");
  delete process.env.APPIMAGE;

  // git checkout: refuses with local changes, then fast-forwards and builds
  fs.writeFileSync(path.join(checkout, "package.json"), "changed");
  await assert.rejects(() => updater.installUpdate(), /uncommitted changes/); checks += 1; console.log("  ok  a checkout with uncommitted changes is not touched");
  git(checkout, "checkout", "--", "package.json");
  const gitResult = await updater.installUpdate();
  eq([gitResult.next, git(checkout, "describe", "--tags"), fs.existsSync(path.join(checkout, "feature.txt")), updater.currentVersion()], ["restart", "v1.1.0", true, "1.1.0"], "git checkout fast-forwarded to the release and rebuilt");
  await assert.rejects(() => updater.installUpdate(), /newest version/); checks += 1; console.log("  ok  nothing to install once up to date");
} finally {
  server.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log(`updater: ${checks} checks passed`);
