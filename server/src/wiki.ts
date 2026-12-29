// The wiki of a repository on GitHub (GitLab and Gitea work the same way): a
// second Git repository at "<repository>.wiki.git". Chrono keeps a clone of
// it inside the repository's own Git directory, where it is out of the way of
// the working copy and goes when the repository goes. Pages are read, edited
// and committed there, and pushed when the user publishes.
import fs from "node:fs/promises";
import path from "node:path";
import { AppError, invalidError } from "./lib/errors.ts";
import { checked, checkedStdout, repositoryRoot, runGit } from "./lib/git.ts";

export interface WikiPage {
  /** path inside the wiki, with forward slashes */
  file: string;
  title: string;
  /** _Sidebar, _Footer and _Header are parts of every page */
  special: boolean;
  /** rendered as Markdown here; other formats are shown as text */
  markdown: boolean;
}

export interface WikiStatus {
  /** the remote the wiki belongs to, null when the repository has none */
  remote: string | null;
  url: string | null;
  /** the wiki's page in the browser, when the remote is on the web */
  webUrl: string | null;
  cloned: boolean;
  /** where the clone is: it can be opened as a repository of its own */
  dir: string;
  pages: WikiPage[];
  /** commits not published yet, and commits to pull */
  ahead: number;
  behind: number;
  /** files changed outside Chrono and not committed */
  dirty: number;
}

const PAGE_EXTENSIONS = /\.(md|markdown|mdown|mkdn|textile|rdoc|org|creole|mediawiki|wiki|rst|asciidoc|adoc|asc|pod|txt)$/i;
const MARKDOWN = /\.(md|markdown|mdown|mkdn)$/i;

/** The wiki's address for a repository's address: "….git" or no suffix becomes "….wiki.git". */
export function wikiUrl(remoteUrl: string): string | null {
  const url = remoteUrl.trim().replace(/\/+$/, "");
  if (!url || /\.wiki(\.git)?$/i.test(url)) return url ? url.replace(/\.wiki$/i, ".wiki.git") : null;
  return `${url.replace(/\.git$/i, "")}.wiki.git`;
}

/** Where the wiki is read in a browser: https://host/owner/name/wiki. Null for addresses that are not on the web. */
export function wikiWebUrl(remoteUrl: string): string | null {
  const url = remoteUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\.wiki$/i, "");
  const ssh = /^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)[:/](?:\d+\/)?(.+)$/.exec(url);
  if (/^https?:\/\//i.test(url)) return `${url.replace(/^(https?:\/\/)[^@/]+@/i, "$1")}/wiki`;
  if (ssh && !/^[a-zA-Z]:[\\/]/.test(url) && !url.startsWith("/") && !url.startsWith(".") && !/^file:/i.test(url)) return `https://${ssh[1]}/${ssh[2]}/wiki`;
  return null;
}

/** "Getting-Started.md" is the page "Getting Started". */
export function pageTitle(file: string): string {
  return (file.split("/").pop() ?? file).replace(PAGE_EXTENSIONS, "").replace(/-/g, " ");
}

/** The file a new page with this title is kept in. */
export function pageFile(title: string): string {
  const name = title.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, "-").replace(/^[.-]+/, "");
  if (!name) throw invalidError("A page needs a title.");
  return `${name}.md`;
}

async function wikiDir(root: string): Promise<string> {
  const common = (await checkedStdout(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  return path.join(common, "chrono-wiki");
}

async function isCloned(dir: string): Promise<boolean> {
  try { return (await fs.stat(path.join(dir, ".git"))).isDirectory(); } catch { return false; }
}

async function remoteOf(root: string): Promise<{ name: string; url: string } | null> {
  const names = (await runGit(root, ["remote"])).stdout.split(/\r?\n/).filter(Boolean);
  const name = names.includes("origin") ? "origin" : names[0];
  if (!name) return null;
  const url = (await runGit(root, ["remote", "get-url", name])).stdout.trim();
  return url ? { name, url } : null;
}

/** A page's file, checked to be inside the wiki and not in its Git data. */
function pagePath(dir: string, file: string): string {
  const relative = file.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!relative || relative.includes("\0") || relative.split("/").some((part) => part === ".." || part === ".git" || part === "")) throw invalidError("invalid page name");
  const full = path.resolve(dir, relative);
  if (full !== dir && !full.startsWith(dir + path.sep)) throw invalidError("invalid page name");
  return full;
}

async function listPages(dir: string): Promise<WikiPage[]> {
  const tracked = (await runGit(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).stdout.split("\0").filter(Boolean);
  const pages = tracked.filter((file) => PAGE_EXTENSIONS.test(file)).map((file) => {
    const title = pageTitle(file);
    return { file, title, special: /^_(Sidebar|Footer|Header)$/i.test(title), markdown: MARKDOWN.test(file) };
  });
  const rank = (page: WikiPage) => (page.title.toLowerCase() === "home" ? 0 : page.special ? 2 : 1);
  return pages.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
}

export async function wikiStatus(inputPath: string): Promise<WikiStatus> {
  const root = await repositoryRoot(inputPath);
  const [dir, remote] = await Promise.all([wikiDir(root), remoteOf(root)]);
  const cloned = await isCloned(dir);
  const status: WikiStatus = { remote: remote?.name ?? null, url: remote ? wikiUrl(remote.url) : null, webUrl: remote ? wikiWebUrl(remote.url) : null, cloned, dir, pages: [], ahead: 0, behind: 0, dirty: 0 };
  if (!cloned) return status;
  // The clone knows its own address: the repository's remote may have changed since.
  const own = (await runGit(dir, ["remote", "get-url", "origin"])).stdout.trim();
  if (own) status.url = own;
  status.pages = await listPages(dir);
  const counts = (await runGit(dir, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])).stdout.trim().split(/\s+/);
  status.ahead = Number(counts[0]) || 0;
  status.behind = Number(counts[1]) || 0;
  status.dirty = (await runGit(dir, ["status", "--porcelain"])).stdout.split(/\r?\n/).filter(Boolean).length;
  return status;
}

/** Clones the wiki. A wiki that has no page yet does not exist as a repository:
 *  the first page has to be made on the hosting site. */
export async function wikiSetup(inputPath: string): Promise<WikiStatus> {
  const root = await repositoryRoot(inputPath);
  const dir = await wikiDir(root);
  if (await isCloned(dir)) return wikiStatus(root);
  const remote = await remoteOf(root);
  if (!remote) throw new AppError("invalid", "This repository has no remote, so there is no wiki to get. Add a remote first.");
  const url = wikiUrl(remote.url);
  if (!url) throw new AppError("invalid", "The remote's address gives no wiki address.");
  await fs.rm(dir, { recursive: true, force: true }); // what a clone that failed half-way left
  const cloned = await runGit(root, ["clone", "--", url, dir]);
  if (cloned.code !== 0) {
    await fs.rm(dir, { recursive: true, force: true });
    const reason = cloned.stderr.trim();
    if (/not found|does not exist|not appear to be a git repository|access denied|403|404/i.test(reason)) {
      throw new AppError("command", `No wiki was found at ${url}. A wiki exists only once it has a page: create the first page on the hosting site (the Wiki tab), and check that wikis are turned on for the repository and that you may read it.\n\n${reason}`);
    }
    throw new AppError("command", `The wiki could not be cloned from ${url}: ${reason}`);
  }
  return wikiStatus(root);
}

async function clonedDir(inputPath: string): Promise<{ root: string; dir: string }> {
  const root = await repositoryRoot(inputPath);
  const dir = await wikiDir(root);
  if (!(await isCloned(dir))) throw new AppError("invalid", "The wiki has not been fetched yet.");
  return { root, dir };
}

/** Who commits to the wiki: the wiki clone has no identity of its own, so the repository's is used. */
async function identity(root: string): Promise<string[]> {
  const [name, email] = await Promise.all([runGit(root, ["config", "user.name"]), runGit(root, ["config", "user.email"])]);
  return [...(name.stdout.trim() ? ["-c", `user.name=${name.stdout.trim()}`] : []), ...(email.stdout.trim() ? ["-c", `user.email=${email.stdout.trim()}`] : [])];
}

export async function wikiPage(inputPath: string, file: string): Promise<{ file: string; title: string; text: string }> {
  const { dir } = await clonedDir(inputPath);
  const full = pagePath(dir, file);
  let text: string;
  try { text = await fs.readFile(full, "utf8"); } catch { throw new AppError("invalid", `There is no page ${file} in the wiki.`); }
  return { file, title: pageTitle(file), text };
}

/** Writes a page and commits it in the wiki clone. Nothing is published yet. */
export async function wikiSave(inputPath: string, file: string, text: string, message: string | null): Promise<WikiStatus> {
  const { root, dir } = await clonedDir(inputPath);
  if (!PAGE_EXTENSIONS.test(file)) throw invalidError("A page's file needs an ending such as .md");
  const full = pagePath(dir, file);
  const existed = await fs.stat(full).then(() => true, () => false);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, text.endsWith("\n") || !text ? text : `${text}\n`);
  const relative = path.relative(dir, full).split(path.sep).join("/");
  await checked(dir, ["add", "--", relative]);
  if ((await runGit(dir, ["diff", "--cached", "--quiet", "--", relative])).code !== 0) {
    await checked(dir, [...await identity(root), "commit", "-m", message?.trim() || `${existed ? "Update" : "Create"} ${pageTitle(file)}`, "--", relative]);
  }
  return wikiStatus(root);
}

export async function wikiDelete(inputPath: string, file: string): Promise<WikiStatus> {
  const { root, dir } = await clonedDir(inputPath);
  const relative = path.relative(dir, pagePath(dir, file)).split(path.sep).join("/");
  await checked(dir, ["rm", "-q", "-f", "--", relative]);
  await checked(dir, [...await identity(root), "commit", "-m", `Delete ${pageTitle(file)}`, "--", relative]);
  return wikiStatus(root);
}

/** Gets what others wrote. Own commits not published yet are replayed on top. */
export async function wikiPull(inputPath: string): Promise<WikiStatus> {
  const { root, dir } = await clonedDir(inputPath);
  const pulled = await runGit(dir, [...await identity(root), "pull", "--rebase", "--autostash"]);
  if (pulled.code !== 0) {
    await runGit(dir, ["rebase", "--abort"]);
    throw new AppError("command", `The wiki could not be updated: ${pulled.stderr.trim() || pulled.stdout.trim()}\nYour own edits are kept as they were. If the same page was changed by someone else, open the wiki as a repository to sort it out.`);
  }
  return wikiStatus(root);
}

/** Publishes the commits made here. */
export async function wikiPush(inputPath: string): Promise<WikiStatus> {
  const { root, dir } = await clonedDir(inputPath);
  const pushed = await runGit(dir, ["push"]);
  if (pushed.code !== 0) {
    const reason = pushed.stderr.trim();
    throw new AppError("command", /rejected|fetch first|non-fast-forward/i.test(reason) ? "Someone else changed the wiki meanwhile. Get their changes first (Update), then publish again." : `The wiki could not be published: ${reason}`);
  }
  return wikiStatus(root);
}
