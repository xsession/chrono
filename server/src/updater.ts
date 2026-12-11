// Update checker and installer.
//
// Releases come from GitHub (xsession/chrono, or CHRONO_UPDATE_REPO). A check
// compares the newest release with this build's version and gathers what
// changed between them: the release notes of every release in between, and
// the commits and files of the compare view. Installing depends on how this
// copy of Chrono runs (`installKind`):
//
//   git checkout       fast-forward to the release tag, npm install when the
//                      lock file changed, rebuild the UI, restart
//   AppImage           download the new AppImage, check it, swap it in, restart
//   .deb / .rpm / .pacman  download the package and install it with pkexec
//                      (the system asks for the password), restart
//   Windows installer  download and start the new setup, quit
//   Windows portable, macOS, tar.gz  download next to the app / open it; the
//                      last step is the user's
//   server / Docker    show how to update
//
// Every download is checked against the release's SHA256SUMS.txt.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppError, invalidError } from "./lib/errors.ts";
import { runGit } from "./lib/git.ts";
import { appendStream, finishStream, runGitStreaming } from "./lib/streams.ts";
import { workspacesFile } from "./workspaces.ts";

// CHRONO_UPDATE_ROOT is for tests: a scratch checkout instead of this one.
const projectRoot = process.env.CHRONO_UPDATE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const UPDATE_REPO = process.env.CHRONO_UPDATE_REPO || "xsession/chrono";
const API = process.env.CHRONO_UPDATE_API || "https://api.github.com";
const CHECK_TTL_MS = 6 * 60 * 60 * 1000;

export type InstallKind = "git" | "appimage" | "deb" | "rpm" | "pacman" | "linux-archive" | "windows-installer" | "windows-portable" | "mac" | "server";

export interface ReleaseInfo { tag: string; version: string; name: string; url: string; publishedAt: string; notes: string; prerelease: boolean }
export interface UpdateAsset { name: string; size: number; url: string }

export interface UpdateCheck {
  current: string;
  latest: string | null;
  newer: boolean;
  release: ReleaseInfo | null;
  /** Releases after the current version up to the latest, newest first. */
  releases: ReleaseInfo[];
  installKind: InstallKind;
  /** The file this kind of install would download. */
  asset: UpdateAsset | null;
  /** What pressing Update does, in words. */
  method: string;
  /** Update can run from Chrono (otherwise only a link). */
  canInstall: boolean;
  checkedAt: string;
}

export interface UpdateDiff {
  base: string;
  head: string;
  url: string;
  totalCommits: number;
  commits: Array<{ sha: string; subject: string; author: string; date: string; url: string }>;
  files: Array<{ path: string; status: string; additions: number; deletions: number }>;
  additions: number;
  deletions: number;
}

export interface UpdateResult { message: string; next: "restart" | "quit" | "none"; file?: string }

// ------------------------------------------------------------------ versions

/**
 * This build's version. A packaged desktop app passes it in
 * CHRONO_APP_VERSION (electron/main.cjs): there the server runs from
 * resources/app.asar.unpacked, and package.json is only inside app.asar next
 * to it, which Electron's Node can still read. Without either, every release
 * would look newer than "0.0.0".
 */
export function currentVersion(env: NodeJS.ProcessEnv = process.env, root: string = projectRoot): string {
  if (env.CHRONO_APP_VERSION) return env.CHRONO_APP_VERSION;
  const candidates = [path.join(root, "package.json")];
  if (path.basename(root) === "app.asar.unpacked") candidates.push(path.join(path.dirname(root), "app.asar", "package.json"));
  for (const file of candidates) {
    try {
      const version = JSON.parse(fs.readFileSync(file, "utf8")).version;
      if (typeof version === "string" && version) return version;
    } catch { /* try the next one */ }
  }
  return "0.0.0";
}

/** -1, 0 or 1. Pre-release suffixes sort before the release (1.2.0-beta < 1.2.0). */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const [main, pre = ""] = value.replace(/^v/, "").split("-", 2);
    return { parts: main.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.parts.length, right.parts.length); index++) {
    const difference = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
    if (difference) return difference > 0 ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** Release notes without the downloads table the release workflow adds. */
export function cleanNotes(body: string): string {
  return body.replace(/\r\n/g, "\n").replace(/## Downloads\n[\s\S]*?(?=\n## |\n\*\*Full Changelog|$)/, "").replace(/\n{3,}/g, "\n\n").trim();
}

// -------------------------------------------------------------- install kind

export function installKind(env: NodeJS.ProcessEnv = process.env): InstallKind {
  if (!env.CHRONO_PARENT_PIPE) return "server"; // not started by the desktop app
  if (env.APPIMAGE) return "appimage";
  if (env.PORTABLE_EXECUTABLE_FILE) return "windows-portable";
  if (env.CHRONO_APP_PACKAGED !== "1") return fs.existsSync(path.join(projectRoot, ".git")) ? "git" : "server";
  if (process.platform === "win32") return "windows-installer";
  if (process.platform === "darwin") return "mac";
  const exec = env.CHRONO_EXEC_PATH || process.execPath;
  const owns = (command: string, args: string[]) => { try { return spawnSync(command, [...args, exec], { stdio: "ignore", timeout: 5000 }).status === 0; } catch { return false; } };
  if (owns("dpkg", ["-S"])) return "deb";
  if (owns("rpm", ["-qf"])) return "rpm";
  if (owns("pacman", ["-Qo"])) return "pacman";
  return "linux-archive";
}

function archNames(): string[] {
  return process.arch === "arm64" ? ["arm64", "aarch64"] : ["x64", "x86_64", "amd64"];
}

/** The release file for this kind of install. */
export function pickAsset(kind: InstallKind, assets: UpdateAsset[], version: string): UpdateAsset | null {
  const arch = archNames();
  const find = (test: (name: string) => boolean) => assets.find((asset) => test(asset.name)) ?? null;
  const archMatch = (name: string) => arch.some((value) => name.includes(value));
  switch (kind) {
    case "appimage": return find((name) => name.endsWith(".AppImage") && archMatch(name));
    case "deb": return find((name) => name.endsWith(".deb") && archMatch(name));
    case "rpm": return find((name) => name.endsWith(".rpm") && archMatch(name));
    case "pacman": return find((name) => name.endsWith(".pacman") && archMatch(name));
    case "linux-archive": return find((name) => name.endsWith(".tar.gz") && name.includes("linux") && archMatch(name));
    case "windows-installer": return find((name) => /^Chrono-Setup-.*\.exe$/.test(name) && archMatch(name)) ?? find((name) => name === `Chrono-Setup-${version}.exe`);
    case "windows-portable": return find((name) => name.endsWith("-portable.exe"));
    case "mac": return find((name) => name.endsWith(".dmg") && name.includes(process.arch === "arm64" ? "arm64" : "x64"));
    case "server": return find((name) => /^chrono-server-.*\.tar\.gz$/.test(name));
    default: return null;
  }
}

export function methodFor(kind: InstallKind, version: string): { method: string; canInstall: boolean } {
  switch (kind) {
    case "git": return { method: `Fast-forwards this git checkout to v${version}, installs packages if they changed, rebuilds and restarts Chrono.`, canInstall: true };
    case "appimage": return { method: "Downloads the new AppImage, checks it, puts it in place of this one and restarts Chrono.", canInstall: true };
    case "deb": case "rpm": case "pacman": return { method: `Downloads the .${kind} package and installs it; your system asks for your password. Then Chrono restarts.`, canInstall: true };
    case "windows-installer": return { method: "Downloads the new installer and starts it; Chrono closes so it can be updated.", canInstall: true };
    case "windows-portable": return { method: "Downloads the new portable Chrono next to this one; start that one and delete the old file.", canInstall: true };
    case "mac": return { method: "Downloads the new disk image and opens it; drag Chrono to Applications to replace this version.", canInstall: true };
    case "linux-archive": return { method: "Downloads the new .tar.gz to your Downloads folder and shows it; unpack it in place of this folder.", canInstall: true };
    case "server": return { method: `Update the server: docker pull ghcr.io/${UPDATE_REPO}:${version}, or unpack chrono-server-${version}.tar.gz, or git pull and restart.`, canInstall: false };
  }
}

// ---------------------------------------------------------------- GitHub API

async function github<T>(route: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API}${route}`, { headers: { accept: "application/vnd.github+json", "user-agent": "chrono-git-client" }, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new AppError("http", `could not reach GitHub to check for updates: ${(error as Error).message}`);
  }
  if (!response.ok) {
    const limited = response.headers.get("x-ratelimit-remaining") === "0";
    throw new AppError("http", limited ? "GitHub's limit for update checks is used up for this hour; try again later" : `GitHub responded ${response.status} for ${route}`);
  }
  return response.json() as Promise<T>;
}

type GithubRelease = { tag_name: string; name: string | null; html_url: string; published_at: string; body: string | null; prerelease: boolean; draft: boolean; assets: Array<{ name: string; size: number; browser_download_url: string }> };

let cached: { at: number; prerelease: boolean; data: { releases: GithubRelease[] } } | null = null;

const stateFile = () => path.join(path.dirname(workspacesFile()), "update.json");

export async function checkForUpdate(options: { force?: boolean; prerelease?: boolean } = {}): Promise<UpdateCheck> {
  const prerelease = options.prerelease === true;
  if (!cached || options.force || cached.prerelease !== prerelease || Date.now() - cached.at > CHECK_TTL_MS) {
    const releases = await github<GithubRelease[]>(`/repos/${UPDATE_REPO}/releases?per_page=30`);
    cached = { at: Date.now(), prerelease, data: { releases } };
    try { fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.writeFileSync(stateFile(), JSON.stringify({ checkedAt: new Date().toISOString() })); } catch { /* not important */ }
  }
  const current = currentVersion();
  const kind = installKind();
  const usable = cached.data.releases
    .filter((release) => !release.draft && (prerelease || !release.prerelease) && /^v?\d+\.\d+/.test(release.tag_name) && release.assets.length > 0)
    .map((release) => ({ raw: release, info: { tag: release.tag_name, version: release.tag_name.replace(/^v/, ""), name: release.name || release.tag_name, url: release.html_url, publishedAt: release.published_at, notes: cleanNotes(release.body ?? ""), prerelease: release.prerelease } }))
    .sort((a, b) => compareVersions(b.info.version, a.info.version));
  const latest = usable[0] ?? null;
  const newer = latest ? compareVersions(latest.info.version, current) > 0 : false;
  const assets = latest ? latest.raw.assets.map((asset) => ({ name: asset.name, size: asset.size, url: asset.browser_download_url })) : [];
  const version = latest?.info.version ?? current;
  const { method, canInstall } = methodFor(kind, version);
  const asset = latest ? pickAsset(kind, assets, version) : null;
  return {
    current,
    latest: latest?.info.version ?? null,
    newer,
    release: latest?.info ?? null,
    releases: usable.filter((entry) => compareVersions(entry.info.version, current) > 0).map((entry) => entry.info),
    installKind: kind,
    asset,
    method,
    canInstall: canInstall && (kind === "git" || asset !== null),
    checkedAt: new Date(cached.at).toISOString(),
  };
}

export async function updateDiff(from: string, to: string): Promise<UpdateDiff> {
  const tag = (value: string) => {
    const clean = value.replace(/^v/, "");
    if (!/^[\w.-]+$/.test(clean)) throw invalidError("invalid version");
    return `v${clean}`;
  };
  const base = tag(from);
  const head = tag(to);
  type Compare = { html_url: string; total_commits: number; commits: Array<{ sha: string; html_url: string; commit: { message: string; author: { name: string; date: string } | null } }>; files?: Array<{ filename: string; status: string; additions: number; deletions: number }> };
  const data = await github<Compare>(`/repos/${UPDATE_REPO}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
  const files = (data.files ?? []).map((file) => ({ path: file.filename, status: file.status, additions: file.additions, deletions: file.deletions }));
  return {
    base,
    head,
    url: data.html_url,
    totalCommits: data.total_commits,
    // Newest first, like the history view.
    commits: data.commits.map((commit) => ({ sha: commit.sha, subject: commit.commit.message.split("\n")[0], author: commit.commit.author?.name ?? "", date: commit.commit.author?.date ?? "", url: commit.html_url })).reverse(),
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

// ----------------------------------------------------------------- installing

function log(streamId: string | null, text: string) {
  if (streamId) appendStream(streamId, text.endsWith("\n") ? text : `${text}\n`);
}

/** Downloads a release file, showing progress, and checks it against SHA256SUMS.txt. */
export async function download(asset: UpdateAsset, sums: string | null, destination: string, streamId: string | null): Promise<string> {
  log(streamId, `Downloading ${asset.name} (${(asset.size / 1024 / 1024).toFixed(1)} MB)`);
  let response: Response;
  try { response = await fetch(asset.url, { headers: { "user-agent": "chrono-git-client" }, redirect: "follow" }); }
  catch (error) { throw new AppError("http", `download failed: ${(error as Error).message}`); }
  if (!response.ok || !response.body) throw new AppError("http", `download failed: ${response.status}`);
  const partial = `${destination}.part`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const out = fs.createWriteStream(partial);
  const hash = createHash("sha256");
  let received = 0;
  let reported = 0;
  const total = Number(response.headers.get("content-length")) || asset.size;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      received += chunk.length;
      if (!out.write(chunk)) await new Promise<void>((resolve) => out.once("drain", () => resolve()));
      const percent = total ? Math.floor((received / total) * 100) : 0;
      if (percent >= reported + 10) { reported = percent - (percent % 10); log(streamId, `  ${reported}%`); }
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
  } catch (error) {
    out.destroy();
    fs.rmSync(partial, { force: true });
    throw new AppError("http", `download failed: ${(error as Error).message}`);
  }
  const digest = hash.digest("hex");
  const expected = sums?.split("\n").map((line) => line.trim().split(/\s+\*?/)).find((parts) => parts[1] === asset.name)?.[0];
  if (expected && expected !== digest) { fs.rmSync(partial, { force: true }); throw new AppError("command", `${asset.name} is damaged: its checksum does not match SHA256SUMS.txt`); }
  log(streamId, expected ? "Checksum matches SHA256SUMS.txt" : "No checksum published for this file");
  fs.renameSync(partial, destination);
  return destination;
}

async function gitStep(args: string[], streamId: string | null): Promise<{ code: number; stderr: string }> {
  if (streamId) return runGitStreaming(projectRoot, args, streamId);
  const result = await runGit(projectRoot, args);
  return { code: result.code, stderr: result.stderr };
}

function run(command: string, args: string[], cwd: string, streamId: string | null): Promise<number> {
  log(streamId, `$ ${command} ${args.join(" ")}`);
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // npm must run as itself, not as Electron's node
    const child = spawn(command, args, { cwd, env, shell: process.platform === "win32" });
    child.stdout.on("data", (data: Buffer) => log(streamId, data.toString("utf8")));
    child.stderr.on("data", (data: Buffer) => log(streamId, data.toString("utf8")));
    child.on("error", (error) => { log(streamId, error.message); resolve(1); });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function updateGitCheckout(version: string, streamId: string | null): Promise<UpdateResult> {
  const tag = `v${version}`;
  const dirty = await runGit(projectRoot, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.stdout.trim()) throw new AppError("command", "this Chrono checkout has uncommitted changes; commit or stash them, then update");
  const remotes = (await runGit(projectRoot, ["remote", "-v"])).stdout;
  const remote = remotes.split("\n").find((line) => line.toLowerCase().includes(UPDATE_REPO.toLowerCase()))?.split(/\s+/)[0] ?? "origin";
  const fetched = await gitStep(["fetch", "--tags", remote], streamId);
  if (fetched.code !== 0) throw new AppError("command", `git fetch failed: ${fetched.stderr.trim()}`);
  const lockBefore = (await runGit(projectRoot, ["rev-parse", "HEAD:package-lock.json"])).stdout.trim();
  const merged = await gitStep(["merge", "--ff-only", tag], streamId);
  if (merged.code !== 0) throw new AppError("command", `this checkout cannot fast-forward to ${tag} (it has commits of its own); merge it yourself`);
  const lockAfter = (await runGit(projectRoot, ["rev-parse", "HEAD:package-lock.json"])).stdout.trim();
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  if (lockBefore !== lockAfter && (await run(npm, ["install", "--no-audit", "--no-fund"], projectRoot, streamId)) !== 0) throw new AppError("command", "npm install failed; see the output");
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  if ((await run(npx, ["--no-install", "vite", "build"], projectRoot, streamId)) !== 0) throw new AppError("command", "building the UI failed; see the output");
  return { message: `Chrono is updated to ${version}`, next: "restart" };
}

export async function installUpdate(streamId: string | null = null): Promise<UpdateResult> {
  const check = await checkForUpdate();
  if (!check.newer || !check.latest || !check.release) throw invalidError(`Chrono ${check.current} is the newest version`);
  const version = check.latest;
  const finish = (result: UpdateResult) => { log(streamId, result.message); if (streamId) finishStream(streamId, 0); return result; };
  try {
    if (check.installKind === "git") return finish(await updateGitCheckout(version, streamId));
    if (!check.canInstall || !check.asset) throw new AppError("unsupported", check.method);
    const sumsAsset = cached?.data.releases.find((release) => release.tag_name === check.release!.tag)?.assets.find((asset) => asset.name === "SHA256SUMS.txt");
    const sums = sumsAsset ? await fetch(sumsAsset.browser_download_url, { headers: { "user-agent": "chrono-git-client" } }).then((response) => (response.ok ? response.text() : null)).catch(() => null) : null;
    const downloads = path.join(os.homedir(), "Downloads");
    switch (check.installKind) {
      case "appimage": {
        const target = process.env.APPIMAGE!;
        const file = await download(check.asset, sums, `${target}.new`, streamId);
        fs.chmodSync(file, 0o755);
        fs.renameSync(file, target); // the running copy stays mounted until Chrono exits
        return finish({ message: `Chrono ${version} is in place of the old AppImage`, next: "restart" });
      }
      case "deb": case "rpm": case "pacman": {
        const file = await download(check.asset, sums, path.join(os.tmpdir(), check.asset.name), streamId);
        const command = check.installKind === "deb" ? ["apt-get", "install", "-y", file] : check.installKind === "rpm" ? (spawnSync("which", ["dnf"]).status === 0 ? ["dnf", "install", "-y", file] : ["rpm", "-U", file]) : ["pacman", "-U", "--noconfirm", file];
        if (spawnSync("which", ["pkexec"]).status !== 0) {
          spawn("xdg-open", [file], { detached: true, stdio: "ignore" }).unref();
          return finish({ message: `Downloaded ${check.asset.name}; your software installer opened it`, next: "none", file });
        }
        const code = await run("pkexec", command, os.tmpdir(), streamId);
        if (code !== 0) throw new AppError("command", code === 126 || code === 127 ? "the installation was cancelled" : `the package manager failed (exit ${code}); see the output`);
        return finish({ message: `Chrono ${version} is installed`, next: "restart" });
      }
      case "windows-installer": {
        const file = await download(check.asset, sums, path.join(os.tmpdir(), check.asset.name), streamId);
        spawn(file, [], { detached: true, stdio: "ignore" }).unref();
        return finish({ message: "The installer is starting; Chrono closes now", next: "quit", file });
      }
      case "windows-portable": {
        const dir = path.dirname(process.env.PORTABLE_EXECUTABLE_FILE!);
        const file = await download(check.asset, sums, path.join(dir, check.asset.name), streamId);
        spawn("explorer", ["/select,", file], { detached: true, stdio: "ignore" }).unref();
        return finish({ message: `Downloaded ${check.asset.name} next to this Chrono; start it and delete the old file`, next: "none", file });
      }
      case "mac": {
        const file = await download(check.asset, sums, path.join(downloads, check.asset.name), streamId);
        spawn("open", [file], { detached: true, stdio: "ignore" }).unref();
        return finish({ message: "The disk image is open: drag Chrono to Applications, then start it again", next: "quit", file });
      }
      case "linux-archive": {
        const file = await download(check.asset, sums, path.join(downloads, check.asset.name), streamId);
        spawn("xdg-open", [downloads], { detached: true, stdio: "ignore" }).unref();
        return finish({ message: `Downloaded ${check.asset.name} to ${downloads}; unpack it in place of this Chrono`, next: "none", file });
      }
      default:
        throw new AppError("unsupported", check.method);
    }
  } catch (error) {
    if (streamId) { log(streamId, String((error as Error).message ?? error)); finishStream(streamId, 1); }
    throw error;
  }
}

