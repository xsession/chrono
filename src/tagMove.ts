// Moving a tag to another commit, from wherever the tag or the commit is on
// screen: dragging a tag onto a commit in the graph, the commit's menu, the
// tag's menu in the left panel. One confirmation, one place for the wording.
import { api } from "./api";
import { askChoice, askConfirm, askText } from "./components/DialogHost";
import { pushToast } from "./toastBus";
import type { TagRecord } from "./types";

/** dataTransfer type of a dragged tag; the value is the tag's name. */
export const TAG_DRAG_TYPE = "application/x-chrono-tag";

export type RunAction = (label: string, action: () => Promise<unknown>) => Promise<void>;
export type MovableTag = Pick<TagRecord, "name" | "target" | "annotated">;

const short = (id: string | null) => (id ? id.slice(0, 8) : "—");
const clean = (reason: unknown) => String(reason).replace(/^Error: /, "");

/** Force push one tag after showing what the remote has; the push only
 *  replaces the remote tag if it is still the one shown (lease). */
export async function forcePushTag(path: string, name: string, remote: string | null, run: RunAction): Promise<void> {
  let state;
  try {
    state = await api.tagRemoteState(path, name, remote);
  } catch (reason) {
    pushToast(clean(reason), "error", 9000);
    return;
  }
  if (!state.localId) { pushToast(`There is no local tag ${name}`, "error"); return; }
  if (state.remoteId === state.localId) { pushToast(`${name} on ${state.remote} is already the same as yours`, "info"); return; }
  if (!state.remoteId) {
    await run(`Push tag ${name}`, () => api.tagAction(path, "push", name, state.remote));
    return;
  }
  const sameCommit = state.remoteCommit === state.localCommit;
  const message = sameCommit
    ? `${name} on ${state.remote} points at the same commit (${short(state.localCommit)}) but is a different tag object (message, signature or annotation). Replace it with yours?`
    : `${name} on ${state.remote} points at ${short(state.remoteCommit)}; yours points at ${short(state.localCommit)}. Replace the remote tag? Anyone who already fetched it keeps the old one until they fetch tags with overwrite.`;
  if (!(await askConfirm(`Force push tag ${name}`, message, { confirm: "Force push", danger: true }))) return;
  await run(`Force push tag ${name}`, () => api.tagAction(path, "force_push", name, state.remote, state.remoteId));
}

/** What the confirmation says before a tag is moved. */
export function moveTagMessage(tag: MovableTag, toLabel: string, remote: string | null): string {
  const parts = [`Move ${tag.name} from ${short(tag.target)} to ${toLabel}?`];
  if (tag.annotated) parts.push("The tag keeps its message; you become its tagger, with today's date.");
  if (remote) parts.push(`If ${tag.name} was already pushed, ${remote} keeps the old one until you update it there: the notice after the move offers that.`);
  return parts.join("\n\n");
}

/** Asks, moves the tag, and offers to update it on the remote. Resolves true when the tag moved. */
export async function moveTag(path: string, tag: MovableTag, to: { revision: string; label: string }, run: RunAction, remote: string | null): Promise<boolean> {
  if (to.revision === tag.target) { pushToast(`${tag.name} is already on that commit`, "info"); return false; }
  if (!(await askConfirm(`Move tag ${tag.name}`, moveTagMessage(tag, to.label, remote), { confirm: "Move tag" }))) return false;
  let moved = false;
  await run(`Move tag ${tag.name}`, async () => { await api.moveTag(path, tag.name, to.revision); moved = true; });
  if (!moved) return false;
  pushToast(`Moved ${tag.name} to ${to.label}`, "success", remote ? 14000 : 5000,
    remote ? { label: `Update on ${remote}…`, run: () => void forcePushTag(path, tag.name, remote, run) } : undefined);
  return true;
}

const MOST_TAGS_LISTED = 12;

/** "Move a tag here…" on a commit: pick the tag (the newest ones are listed), then move it. */
export async function moveTagHere(path: string, commit: { id: string; subject: string }, run: RunAction, remote: string | null): Promise<boolean> {
  let tags: TagRecord[];
  try { tags = await api.listTags(path); } catch (reason) { pushToast(clean(reason), "error", 9000); return false; }
  const elsewhere = tags.filter((tag) => tag.target !== commit.id).sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  if (!elsewhere.length) { pushToast(tags.length ? "Every tag is already on this commit" : "This repository has no tags to move", "info"); return false; }
  const listed = elsewhere.slice(0, MOST_TAGS_LISTED);
  const choices = listed.map((tag) => ({ value: `tag:${tag.name}`, label: tag.name, description: `now on ${short(tag.target)}${tag.message ? ` — ${tag.message}` : ""}` }));
  if (elsewhere.length > listed.length) choices.push({ value: "other", label: "Another tag…", description: `${elsewhere.length - listed.length} older tags are not listed; type the name` });
  const choice = await askChoice(`Move a tag to ${short(commit.id)}`, choices, `“${commit.subject}”`);
  if (!choice) return false;
  let tag: TagRecord | undefined;
  if (choice === "other") {
    const name = (await askText("Move a tag here", "Tag name", ""))?.trim();
    if (!name) return false;
    tag = tags.find((candidate) => candidate.name === name);
    if (!tag) { pushToast(`There is no tag ${name}`, "error"); return false; }
  } else {
    tag = tags.find((candidate) => `tag:${candidate.name}` === choice);
  }
  if (!tag) return false;
  return moveTag(path, tag, { revision: commit.id, label: `${short(commit.id)} — “${commit.subject}”` }, run, remote);
}

/** A dragged tag dropped on a commit: looks the tag up as it is now, then moves it. */
export async function moveTagByName(path: string, name: string, commit: { id: string; subject: string }, run: RunAction, remote: string | null): Promise<boolean> {
  let tags: TagRecord[];
  try { tags = await api.listTags(path); } catch (reason) { pushToast(clean(reason), "error", 9000); return false; }
  const tag = tags.find((candidate) => candidate.name === name);
  if (!tag) { pushToast(`There is no tag ${name}`, "error"); return false; }
  return moveTag(path, tag, { revision: commit.id, label: `${short(commit.id)} — “${commit.subject}”` }, run, remote);
}
