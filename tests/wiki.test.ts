// The repository's wiki: finding its address, cloning it into the Git
// directory, reading, editing and publishing pages, and getting others' edits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chrono-wiki-")));
Object.assign(process.env, { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", CHRONO_CONFIG_DIR: path.join(temp, "config") });
delete process.env.GIT_CONFIG_COUNT;
for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
const { wikiUrl, wikiWebUrl, pageTitle, pageFile, wikiStatus, wikiSetup, wikiPage, wikiSave, wikiDelete, wikiPull, wikiPush } = await import("../server/src/wiki.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks += 1; console.log(`  ok  ${message}`); };

eq([wikiUrl("https://github.com/acme/app.git"), wikiUrl("git@github.com:acme/app.git"), wikiUrl("https://github.com/acme/app"), wikiUrl("https://github.com/acme/app/")],
  ["https://github.com/acme/app.wiki.git", "git@github.com:acme/app.wiki.git", "https://github.com/acme/app.wiki.git", "https://github.com/acme/app.wiki.git"], "the wiki's address from the repository's");
eq([wikiUrl("https://github.com/acme/app.wiki.git"), wikiUrl("")], ["https://github.com/acme/app.wiki.git", null], "a wiki's own address stays; no address gives none");
eq([wikiWebUrl("git@github.com:acme/app.git"), wikiWebUrl("https://user@github.com/acme/app.git"), wikiWebUrl("ssh://git@host.example:2222/acme/app.git"), wikiWebUrl("/srv/git/app.git"), wikiWebUrl("C:\\repos\\app.git")],
  ["https://github.com/acme/app/wiki", "https://github.com/acme/app/wiki", "https://host.example/acme/app/wiki", null, null], "where the wiki is read in a browser");
eq([pageTitle("Getting-Started.md"), pageTitle("docs/API-Reference.markdown"), pageFile("  Getting   Started "), pageFile("What/Why?")], ["Getting Started", "API Reference", "Getting-Started.md", "WhatWhy.md"], "page titles and file names");
assert.throws(() => pageFile(" .. "), /needs a title/); checks += 1;

// Links between pages.
const { wikiLinks, findPage, newPageFile } = await import("../src/wikiText.ts");
eq(wikiLinks("See [[Getting Started]] and [[the API|API Reference]]."), "See [Getting Started](#wiki:Getting-Started) and [the API](#wiki:API-Reference).", "[[Page]] and [[Text|Page]] become links to pages");
eq(wikiLinks("[Setup](Getting-Started) [raw](./Notes.md#top) [web](https://example.test/x) [here](#usage) ![pic](images/a.png) [mail](mailto:a@b.c)"),
  "[Setup](#wiki:Getting-Started) [raw](#wiki:Notes) [web](https://example.test/x) [here](#usage) ![pic](images/a.png) [mail](mailto:a@b.c)", "links by page name too; the web, headings and pictures are left alone");
const somePages = [{ file: "Home.md", title: "Home", special: false, markdown: true }, { file: "docs/API-Reference.md", title: "API Reference", special: false, markdown: true }];
eq([findPage(somePages, "api-reference")?.file, findPage(somePages, "API Reference")?.file, findPage(somePages, "Nope")], ["docs/API-Reference.md", "docs/API-Reference.md", null], "a link finds its page whatever the case, also in a folder");
eq([newPageFile("Release  Notes"), newPageFile("???")], ["Release-Notes.md", null], "the file of a new page");

// A repository and its wiki, as bare repositories side by side.
const bare = path.join(temp, "app.git");
const bareWiki = path.join(temp, "app.wiki.git");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
const repo = path.join(temp, "app");
execFileSync("git", ["clone", "-q", bare, repo], { stdio: "pipe" });
git(repo, "config", "user.name", "Me"); git(repo, "config", "user.email", "me@example.test");
fs.writeFileSync(path.join(repo, "a.txt"), "a\n"); git(repo, "add", "-A"); git(repo, "commit", "-qm", "first");

let status = await wikiStatus(repo);
eq([status.cloned, status.url, status.pages], [false, `${path.join(temp, "app")}.wiki.git`, []], "before it is fetched: the address, no pages");
await assert.rejects(() => wikiSetup(repo), /No wiki was found[\s\S]*first page/); checks += 1; console.log("  ok  a wiki without a page yet is explained");
ok(!fs.existsSync(status.dir), "and nothing is left behind");

// Somebody creates the first pages.
execFileSync("git", ["init", "-q", "--bare", "-b", "master", bareWiki]);
const other = path.join(temp, "other-wiki");
execFileSync("git", ["clone", "-q", bareWiki, other], { stdio: "pipe" });
git(other, "config", "user.name", "Ana"); git(other, "config", "user.email", "ana@example.test");
fs.writeFileSync(path.join(other, "Home.md"), "# Welcome\n\nSee [[Getting Started]].\n");
fs.writeFileSync(path.join(other, "Getting-Started.md"), "Install it.\n");
fs.writeFileSync(path.join(other, "_Sidebar.md"), "* [[Home]]\n");
fs.writeFileSync(path.join(other, "logo.png"), "not a page");
git(other, "add", "-A"); git(other, "commit", "-qm", "first pages"); git(other, "push", "-q", "origin", "master");

status = await wikiSetup(repo);
eq([status.cloned, status.pages.map((page) => page.title), status.pages.map((page) => page.special)], [true, ["Home", "Getting Started", "_Sidebar"], [false, false, true]], "fetched: Home first, then the pages, then the parts of every page; pictures are not pages");
ok(status.dir.startsWith(path.join(repo, ".git")) && git(repo, "status", "--porcelain") === "", "the clone is inside the Git directory: the working copy stays clean");
eq((await wikiPage(repo, "Home.md")).text, "# Welcome\n\nSee [[Getting Started]].\n", "a page's text");
await assert.rejects(() => wikiPage(repo, "../../a.txt"), /invalid page name/); checks += 1;
await assert.rejects(() => wikiPage(repo, ".git/config"), /invalid page name/); checks += 1; console.log("  ok  only files of the wiki can be read");

// Edit, create, publish.
status = await wikiSave(repo, "Home.md", "# Welcome\n\nEdited here.", null);
eq([status.ahead, git(status.dir, "log", "-1", "--format=%s|%an|%ae")], [1, "Update Home|Me|me@example.test"], "saving commits in the wiki, as the repository's author");
status = await wikiSave(repo, pageFile("Release Notes"), "v1\n", "Add release notes");
eq([status.ahead, status.pages.some((page) => page.file === "Release-Notes.md"), git(status.dir, "log", "-1", "--format=%s")], [2, true, "Add release notes"], "a new page with its own message");
status = await wikiSave(repo, "Home.md", "# Welcome\n\nEdited here.\n", null);
eq(status.ahead, 2, "saving a page that did not change makes no commit");
await assert.rejects(() => wikiSave(repo, "evil.sh", "x", null), /ending such as \.md/); checks += 1;

// Meanwhile somebody else publishes a change to another page.
fs.writeFileSync(path.join(other, "Getting-Started.md"), "Install it. Then run it.\n"); git(other, "commit", "-qam", "more"); git(other, "push", "-q", "origin", "master");
await assert.rejects(() => wikiPush(repo), /Someone else changed the wiki/); checks += 1; console.log("  ok  publishing over somebody's change is refused with what to do");
status = await wikiPull(repo);
eq([status.behind, status.ahead, (await wikiPage(repo, "Getting-Started.md")).text], [0, 2, "Install it. Then run it.\n"], "updating gets their change and keeps mine on top");
status = await wikiPush(repo);
eq([status.ahead, git(bareWiki, "log", "-1", "--format=%s", "master")], [0, "Add release notes"], "publishing sends my commits");

status = await wikiDelete(repo, "Release-Notes.md");
eq([status.pages.some((page) => page.file === "Release-Notes.md"), status.ahead], [false, 1], "deleting a page is a commit too");
eq((await wikiSetup(repo)).cloned, true, "fetching again when it is there already changes nothing");

fs.rmSync(temp, { recursive: true, force: true });
console.log(`wiki: ${checks} checks passed`);
