// Git error messages: the real errors, labelled with their submodule, without
// the progress chatter of a recursive fetch.
import assert from "node:assert/strict";
import { gitErrorText } from "../server/src/lib/git.ts";

let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1; console.log(`  ok  ${message}`); };

const fetch = [
  "Fetching submodule externals/openFPGALoader",
  "Fetching submodule externals/openFPGALoader/externals/libwdi",
  "remote: Repository not found.",
  "fatal: repository 'https://github.com/xsesion/libwdi.git/' not found",
  "Fetching submodule externals/openFPGALoader/externals/xilinx-usb-driver",
  "Errors during submodule fetch:",
  "\texternals/libwdi",
  "Fetching submodule externals/openocd",
  "From https://github.com/xsession/openocd",
  " * [new branch]      feature    -> origin/feature",
  "   1a2b3c4..5d6e7f8  master     -> origin/master",
  " - [deleted]         (none)     -> origin/old",
  "remote: Enumerating objects: 5, done.",
  "Receiving objects: 100% (5/5), done.",
  "Fetching submodule externals/renode",
  "Fetching submodule externals/renode/lib/AntShell",
  "Errors during submodule fetch:",
  "\texternals/openFPGALoader",
].join("\n");
const text = gitErrorText(fetch);
ok(text.startsWith("[externals/openFPGALoader/externals/libwdi] remote: Repository not found. fatal: repository 'https://github.com/xsesion/libwdi.git/' not found"), `the failing submodule and its error come first (${text})`);
ok(!/Fetching submodule|From https|\[new branch\]|->|Enumerating|Receiving/.test(text), "progress lines and ref updates are dropped");
ok(/Errors during submodule fetch: externals\/libwdi/.test(text) && /Errors during submodule fetch: externals\/openFPGALoader/.test(text), "git's list of failed submodules is kept");
ok(/check that URL/.test(text), "a missing repository gets a hint about the URL");

const push = "To https://github.com/x/y.git\n ! [rejected]        master -> master (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/x/y.git'\nhint: Updates were rejected because the tip of your current branch is behind";
ok(/! \[rejected\] master -> master \(non-fast-forward\)/.test(gitErrorText(push)) && /error: failed to push/.test(gitErrorText(push)), "push rejections are kept");
ok(gitErrorText("fatal: not a git repository (or any of the parent directories): .git") === "fatal: not a git repository (or any of the parent directories): .git", "a plain error is unchanged");
ok(gitErrorText("Fetching submodule a\nFetching submodule b") === "Fetching submodule a Fetching submodule b", "with nothing but progress, the last lines are shown rather than nothing");

console.log(`git errors: ${checks} checks passed`);
