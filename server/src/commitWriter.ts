// Local-first commit message drafting.
//
// The helper never sends repository data to a hosted service. In auto mode it
// gives an optional loopback Ollama instance a bounded, redacted-to-diff-only
// prompt and falls back to a deterministic local draft when no model is
// available. The fallback is deliberately conservative: it describes what is
// staged without inventing behavior or test results.

import { repoInstructions } from "./features.ts";
import { invalidError } from "./lib/errors.ts";
import { repositoryRoot, runGit } from "./lib/git.ts";
import { aiComplete, AiUnavailableError, readStored } from "./ai.ts";
import { submodulesOf } from "./nestedCommit.ts";
import path from "node:path";

export type CommitDraftMode = "auto" | "rules" | "ollama";

export type CommitDraftStyle = "plain" | "conventional";

export interface CommitDraftOptions {
  style?: CommitDraftStyle;
  issueReference?: string | null;
}

export interface StagedFileDraft {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** A submodule pointer (gitlink), not file content. */
  submodule?: boolean;
}

export interface CommitDraft {
  subject: string;
  body: string;
  message: string;
  style: CommitDraftStyle;
  issueReference: string | null;
  source: "ollama" | "network" | "llamacpp" | "claude" | "local-rules";
  model: string | null;
  /** Why the AI provider could not be used (missing SDK or credentials). */
  notice?: string;
  files: StagedFileDraft[];
  truncatedDiff: boolean;
}

const MAX_DIFF_CHARS = 24000;
const DEFAULT_MODEL = process.env.CHRONO_LOCAL_AI_MODEL?.trim() || "qwen2.5:3b";

function validModel(value: string): string {
  const model = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model)) throw invalidError("invalid local AI model");
  return model;
}

function validIssueReference(value: string | null | undefined): string | null {
  const reference = value?.trim() ?? "";
  if (!reference) return null;
  if (!/^(?:#[0-9]{1,12}|[A-Za-z][A-Za-z0-9_.-]{1,31}-[0-9]{1,12})$/.test(reference)) {
    throw invalidError("issue reference must look like #123 or PROJECT-123");
  }
  return reference;
}

function parseNameStatus(output: string): Array<{ path: string; status: string }> {
  const tokens = output.split("\0").filter((value) => value.length > 0);
  const result: Array<{ path: string; status: string }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const statusToken = tokens[index] ?? "";
    const status = statusToken.slice(0, 1) || "M";
    if (status === "R" || status === "C") {
      const oldPath = tokens[index + 1] ?? "";
      const newPath = tokens[index + 2] ?? oldPath;
      index += 2;
      result.push({ path: newPath, status: `${status}${statusToken.slice(1)}` });
    } else {
      result.push({ path: tokens[index + 1] ?? "", status });
      index += 1;
    }
  }
  return result.filter((file) => file.path.length > 0);
}

function parseNumstat(output: string): Map<string, { additions: number | null; deletions: number | null; binary: boolean }> {
  const result = new Map<string, { additions: number | null; deletions: number | null; binary: boolean }>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [add, del, ...pathParts] = line.split("\t");
    const path = pathParts.join("\t");
    if (!path) continue;
    const binary = add === "-" || del === "-";
    result.set(path, {
      additions: binary ? null : Number.parseInt(add ?? "", 10) || 0,
      deletions: binary ? null : Number.parseInt(del ?? "", 10) || 0,
      binary,
    });
  }
  return result;
}

type Staged = { files: StagedFileDraft[]; diffs: string[]; stats: string[]; pointers: string[] };
const ZERO = /^0+$/;

/** Staged changes of `dir` and of every submodule below it (Chrono stages
 *  inside a submodule when you stage it from the parent, and the parent's
 *  own index only changes at commit time). Paths carry the submodule prefix.
 *  Staged submodule pointers come with the subjects of the commits they bring. */
async function collectStaged(dir: string, prefix: string, depth: number, out: Staged): Promise<void> {
  const quiet = await runGit(dir, ["diff", "--cached", "--quiet", "--ignore-submodules=none", "--"]);
  if (quiet.code !== 0 && quiet.code !== 1) {
    if (!prefix) throw new Error(quiet.stderr.trim() || "could not inspect staged changes");
    return;
  }
  if (quiet.code === 1) {
    const base = ["diff", "--cached", "--ignore-submodules=none"];
    const [names, stats, diff, raw] = await Promise.all([
      runGit(dir, [...base, "--name-status", "-z", "--"]),
      runGit(dir, [...base, "--numstat", "--"]),
      runGit(dir, [...base, "--no-ext-diff", "--unified=0", `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`, "--"]),
      runGit(dir, [...base, "--raw", "-z", "--no-abbrev", "--"]),
    ]);
    if (names.code !== 0 || stats.code !== 0 || diff.code !== 0) {
      throw new Error(names.stderr.trim() || stats.stderr.trim() || diff.stderr.trim() || "could not read staged changes");
    }
    const statMap = parseNumstat(stats.stdout);
    for (const file of parseNameStatus(names.stdout)) {
      const stat = statMap.get(file.path) ?? { additions: null, deletions: null, binary: false };
      out.files.push({ ...file, path: prefix + file.path, ...stat });
    }
    out.diffs.push(diff.stdout);
    out.stats.push(stats.stdout.split("\n").filter(Boolean).map((line) => line.replace(/^(\S+\t\S+\t)/, `$1${prefix}`)).join("\n"));
    const tokens = raw.stdout.split("\0");
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const [oldMode, newMode, oldSha, newSha] = tokens[index].replace(/^:/, "").split(" ");
      if (oldMode !== "160000" && newMode !== "160000") continue;
      const sub = tokens[index + 1];
      const where = prefix + sub;
      const entry = out.files.find((file) => file.path === where);
      if (entry) Object.assign(entry, { submodule: true, additions: null, deletions: null, binary: false });
      if (!newSha || ZERO.test(newSha)) { out.pointers.push(`Submodule ${where} is removed.`); continue; }
      const range = !oldSha || ZERO.test(oldSha) ? newSha : `${oldSha}..${newSha}`;
      const log = await runGit(path.join(dir, sub), ["log", "--format=%s", "-n", "30", range]);
      const subjects = log.code === 0 ? log.stdout.split("\n").filter(Boolean) : [];
      const head = ZERO.test(oldSha ?? "") ? `Submodule ${where} is added at ${newSha.slice(0, 8)}` : `Submodule ${where} moves from ${oldSha.slice(0, 8)} to ${newSha.slice(0, 8)}`;
      out.pointers.push(subjects.length ? `${head}, bringing these commits (newest first):\n${subjects.map((subject) => `  - ${subject}`).join("\n")}` : `${head}.`);
    }
  }
  if (depth >= 4) return;
  for (const sub of await submodulesOf(dir)) await collectStaged(path.join(dir, sub), `${prefix}${sub}/`, depth + 1, out);
}

async function stagedSnapshot(root: string): Promise<{ files: StagedFileDraft[]; diff: string; truncatedDiff: boolean; stat: string; pointers: string[] }> {
  const staged: Staged = { files: [], diffs: [], stats: [], pointers: [] };
  await collectStaged(root, "", 0, staged);
  if (!staged.files.length) throw invalidError("no staged changes to describe");
  const text = [
    ...(staged.pointers.length ? ["Submodule updates:", ...staged.pointers, ""] : []),
    ...staged.diffs,
  ].join("\n");
  const truncatedDiff = text.length > MAX_DIFF_CHARS;
  return { files: staged.files, diff: text.slice(0, MAX_DIFF_CHARS), truncatedDiff, stat: staged.stats.filter(Boolean).join("\n"), pointers: staged.pointers };
}

function pathLabel(files: StagedFileDraft[]): string {
  if (files.length === 1) return files[0].path;
  if (files.length === 2) return `${files[0].path} and ${files[1].path}`;
  return `${files[0].path} and ${files.length - 1} other files`;
}

function draftType(files: StagedFileDraft[], diff: string): string {
  const paths = files.map((file) => file.path.toLowerCase());
  if (paths.length > 0 && paths.every((file) => file.startsWith("docs/") || file.endsWith(".md") || file.endsWith(".mdx"))) return "docs";
  if (paths.some((file) => /(^|\/)(test|tests|__tests__)(\/|\.)/.test(file) || /\.(test|spec)\.[^.]+$/.test(file))) return "test";
  if (paths.some((file) => /(^|\/)(package(-lock)?\.json|tsconfig.*|vite\.config\.|\.github\/)/.test(file))) return "chore";
  if (/\b(fix|bug|regression|crash|error|broken)\b/i.test(diff)) return "fix";
  if (files.some((file) => file.status.startsWith("A"))) return "feat";
  return "chore";
}

function actionFor(files: StagedFileDraft[]): string {
  const statuses = new Set(files.map((file) => file.status.slice(0, 1)));
  if (statuses.size === 1 && statuses.has("A")) return "add";
  if (statuses.size === 1 && statuses.has("D")) return "remove";
  if (statuses.size === 1 && statuses.has("R")) return "rename";
  return "update";
}

function localRulesDraft(files: StagedFileDraft[], stat: string, style: CommitDraftStyle, pointers: string[] = []): { subject: string; body: string } {
  if (files.length && files.every((file) => file.submodule)) {
    const what = files.length === 1 ? `submodule ${files[0].path}` : `submodules ${pathLabel(files)}`;
    const subject = (style === "conventional" ? `chore: update ${what}` : `Update ${what}`).slice(0, 72);
    return { subject, body: `${pointers.join("\n")}\n\nReview the staged diff before committing.` };
  }
  const action = actionFor(files);
  const subject = (style === "conventional"
    ? `${draftType(files, stat)}: ${action} ${pathLabel(files)}`
    : `${action[0].toUpperCase()}${action.slice(1)} ${pathLabel(files)}`)
    .replace(/\s+/g, " ").slice(0, 72).trim();
  const lines = files.slice(0, 8).map((file) => {
    const counts = file.submodule ? "submodule" : file.binary ? "binary" : `+${file.additions ?? 0}/−${file.deletions ?? 0}`;
    return `- ${file.status} ${file.path} (${counts})`;
  });
  if (files.length > 8) lines.push(`- … ${files.length - 8} more files`);
  return {
    subject,
    body: `Staged changes:\n${lines.join("\n")}${pointers.length ? `\n\n${pointers.join("\n")}` : ""}\n\nReview the staged diff before committing.`,
  };
}

function compose(subject: string, body: string): { subject: string; body: string; message: string } {
  const cleanSubject = subject.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 72);
  const cleanBody = body.replace(/^\s+|\s+$/g, "");
  return { subject: cleanSubject, body: cleanBody, message: cleanBody ? `${cleanSubject}\n\n${cleanBody}` : cleanSubject };
}

function appendIssueReference(body: string, issueReference: string | null): string {
  if (!issueReference || body.includes(issueReference)) return body;
  return body ? `${body}\n\nRefs: ${issueReference}` : `Refs: ${issueReference}`;
}

function parseModelDraft(raw: string): { subject: string; body: string } | null {
  const text = raw.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const firstObject = text.indexOf("{");
  const lastObject = text.lastIndexOf("}");
  if (firstObject >= 0 && lastObject > firstObject) {
    try {
      const parsed = JSON.parse(text.slice(firstObject, lastObject + 1)) as { subject?: unknown; body?: unknown };
      if (typeof parsed.subject === "string" && typeof parsed.body === "string" && parsed.subject.trim()) {
        return { subject: parsed.subject, body: parsed.body };
      }
    } catch {
      // Some local models ignore JSON mode; fall through to line parsing.
    }
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  return { subject: lines[0].replace(/^subject:\s*/i, ""), body: lines.slice(1).join("\n") };
}

export async function draftCommitMessage(
  inputPath: string,
  mode: CommitDraftMode = "auto",
  requestedModel: string | null = null,
  options: CommitDraftOptions = {},
): Promise<CommitDraft> {
  const root = await repositoryRoot(inputPath);
  const model = validModel(requestedModel?.trim() || DEFAULT_MODEL);
  const snapshot = await stagedSnapshot(root);
  const style: CommitDraftStyle = options.style === "plain" ? "plain" : "conventional";
  const issueReference = validIssueReference(options.issueReference);
  const fallback = localRulesDraft(snapshot.files, snapshot.stat, style, snapshot.pointers);
  let draft = fallback;
  let source: CommitDraft["source"] = "local-rules";
  let usedModel: string | null = null;
  let notice: string | undefined;
  if (mode === "auto" || mode === "ollama") {
    const instructions = await repoInstructions(root).catch(() => "");
    // A template from Settings → AI assistant (issue #16): the message must take its shape.
    const template = (await readStored().catch(() => null))?.commitTemplate?.trim() ?? "";
    const prompt = [
      ...(instructions ? ["Repository commit guidelines (follow them):", instructions, ""] : []),
      ...(template ? [
        "Commit message template (the message MUST follow this layout; fill the placeholders from the diff, keep its fixed text, drop optional parts that do not apply; the first line is the subject, the rest the body):",
        template,
        "",
      ] : []),
      "Write a concise Git commit message for the staged diff below.",
      "Return only JSON with keys subject and body.",
      "Use an imperative subject of at most 72 characters; do not invent tests, behavior, issue IDs or files.",
      template ? "Where the template does not say otherwise:" : "",
      style === "conventional"
        ? "Use Conventional Commits: type: description, with a lowercase type and no scope unless clearly supported by the diff."
        : "Use a plain imperative subject without a type prefix.",
      issueReference ? `If an issue reference is supplied, include it in the body as: Refs: ${issueReference}` : "Do not add an issue reference.",
      "The body may be empty. Do not include markdown fences.",
      "\nStaged file summary:",
      snapshot.files.map((file) => `${file.status} ${file.path}`).join("\n"),
      "\nStaged diff:",
      snapshot.diff,
    ].join("\n");
    try {
      const answer = await aiComplete({
        system: "You write Git commit messages. Follow the instructions exactly and return only the JSON object.",
        prompt,
        maxTokens: 180,
        timeoutMs: mode === "auto" ? undefined : 60_000,
        ollamaModel: requestedModel?.trim() ? model : null,
      });
      const modelDraft = answer ? parseModelDraft(answer.text) : null;
      if (answer && modelDraft?.subject.trim()) {
        draft = modelDraft;
        source = answer.source;
        usedModel = answer.model;
      } else {
        // Say so, rather than passing the offline rules off as the AI's work.
        const provider = (await readStored().catch(() => null))?.provider ?? "";
        if (provider && provider !== "off") {
          notice = answer
            ? `The AI model answered, but not with a usable commit message (${answer.text.replace(/\s+/g, " ").slice(0, 120)}).`
            : "The AI model gave no answer (it timed out, returned an error or an empty reply; Settings → AI assistant → Test shows why).";
        }
      }
    } catch (error) {
      if (!(error instanceof AiUnavailableError)) throw error;
      notice = error.message;
    }
  }
  const composed = compose(draft.subject, appendIssueReference(draft.body, issueReference));
  return {
    ...composed,
    style,
    issueReference,
    source,
    model: usedModel,
    ...(notice ? { notice } : {}),
    files: snapshot.files,
    truncatedDiff: snapshot.truncatedDiff,
  };
}
