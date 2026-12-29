// Team view: who is working on what, read from the repository itself. For
// every teammate with recent commits: their branches that are not in the base
// branch yet, the files they change that you are changing too, and whether
// merging their branch would conflict. Plus the tools to act on it: tell them,
// look at their work, hand your own changes over as a patch.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { TeamActivity, TeamBranch, TeamMember } from "../types";
import { authorHue, authorInitials } from "../graph";
import { ago } from "../githubContext";
import { pushToast } from "../toastBus";
import { askChoice, askText } from "./DialogHost";
import { Icon } from "./Icon";

type Props = {
  repositoryPath: string;
  refreshKey: number;
  busy: boolean;
  run: (label: string, action: () => Promise<unknown>) => Promise<void>;
  onSelectRevision: (sha: string) => void;
};

const WINDOWS = [7, 30, 90];
/** "3h ago", or "now". */
const since = (iso: string) => { const text = ago(iso); return text === "now" || !text ? "just now" : `${text} ago`; };
const clean = (reason: unknown) => String(reason).replace(/^Error: /, "");
const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
const toBase64 = (text: string) => { const bytes = new TextEncoder().encode(text); let binary = ""; for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000)); return btoa(binary); };

/** The note to send a teammate about files both are changing. */
export function headsUp(member: Pick<TeamMember, "name">, branch: Pick<TeamBranch, "name" | "overlap" | "conflicts">, myBranch: string | null): string {
  const conflict = branch.conflicts?.length ? branch.conflicts : null;
  const list = (conflict ?? branch.overlap).slice(0, 12).map((file) => `  - ${file}`).join("\n");
  const more = (conflict ?? branch.overlap).length > 12 ? `\n  … and ${(conflict ?? branch.overlap).length - 12} more` : "";
  return `Hi ${member.name.split(" ")[0] || "there"}, heads-up: we are both changing the same ${(conflict ?? branch.overlap).length === 1 ? "file" : "files"}.\n`
    + `Your branch: ${branch.name}\nMy branch: ${myBranch ?? "(detached)"}\n`
    + `${conflict ? "Git says these would conflict when merged" : "Files we both touch (they merge cleanly so far)"}:\n${list}${more}\n`
    + "Shall we agree who goes first?";
}

export function TeamView({ repositoryPath, refreshKey, busy, run, onSelectRevision }: Props) {
  const [days, setDays] = useState(() => Number(localStorage.getItem("chrono.team.days")) || 30);
  const [team, setTeam] = useState<TeamActivity | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const load = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.teamActivity(repositoryPath, days)
      .then((next) => { if (!cancelled) setTeam(next); })
      .catch((reason) => { if (!cancelled) setError(clean(reason)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [repositoryPath, days]);
  useEffect(() => load(), [load, refreshKey]);
  useEffect(() => setTeam(null), [repositoryPath]);

  const copy = async (text: string, done: string) => {
    try { await navigator.clipboard.writeText(text); pushToast(done, "success", 3500); }
    catch { pushToast("The clipboard is not available here.", "error"); }
  };

  const share = async () => {
    const kind = await askChoice("Share my changes as a patch", [
      { value: "working", label: "What I have not committed yet", description: "Changes to tracked files and staged new files." },
      { value: "branch", label: `My branch against ${team?.base ?? "the base branch"}`, description: "Every commit of the branch, as one patch." },
    ], "A teammate applies it with “Apply a patch” here, or with git apply. Nothing is pushed.");
    if (kind !== "working" && kind !== "branch") return;
    try {
      const patch = await api.teamPatch(repositoryPath, kind);
      const how = await askChoice(`${patch.name} · ${files(patch.files)}`, [
        { value: "copy", label: "Copy to the clipboard", description: "Paste it into a chat or an e-mail." },
        { value: "save", label: "Save as a file" },
      ]);
      if (how === "copy") await copy(patch.text, `Patch copied (${files(patch.files)})`);
      if (how === "save") {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([patch.text], { type: "text/x-diff" }));
        link.download = patch.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      }
    } catch (reason) { pushToast(clean(reason), "error", 9000); }
  };
  const applyPatch = async () => {
    const text = await askText("Apply a patch from a teammate", "Patch text", "", { multiline: true, confirm: "Apply", message: "Paste the patch. It is applied to your working copy, not committed; where it does not fit, Git leaves conflict markers." });
    if (!text?.trim()) return;
    await run("Apply patch", () => api.applyPatch(repositoryPath, toBase64(text.endsWith("\n") ? text : `${text}\n`), ""));
  };
  const checkout = (branch: TeamBranch) => run(`Checkout ${branch.name}`, () => (branch.remote ? api.checkoutRemoteBranch(repositoryPath, branch.name) : api.switchBranch(repositoryPath, branch.name)));

  const others = team?.members.filter((member) => !member.me) ?? [];
  const risky = others.flatMap((member) => member.branches.filter((branch) => branch.overlap.length).map((branch) => ({ member, branch })));
  const conflicting = risky.filter((item) => item.branch.conflicts?.length);

  return (
    <div className="ux-team" aria-label="Team">
      <header className="ux-team-toolbar">
        <div>
          <span className="ux-eyebrow">Team</span>
          <h2>Who is working on what</h2>
          <small>{team ? `${others.length} teammate${others.length === 1 ? "" : "s"} active in the last ${team.days} days${team.base ? ` · work not yet in ${team.base}` : ""}` : "Reading the repository…"}</small>
        </div>
        <div className="ux-team-actions">
          <span className="gk-seg" role="tablist" aria-label="Time window">
            {WINDOWS.map((value) => <button key={value} type="button" role="tab" aria-selected={days === value} className={days === value ? "is-active" : ""} onClick={() => { setDays(value); localStorage.setItem("chrono.team.days", String(value)); }}>{value} days</button>)}
          </span>
          <button type="button" className="ux-button" disabled={busy} title="Your uncommitted changes, or your whole branch, as a patch a teammate can apply" onClick={() => void share()}><Icon name="upload" />Share my changes…</button>
          <button type="button" className="ux-button" disabled={busy} title="Apply a patch a teammate sent you to the working copy" onClick={() => void applyPatch()}><Icon name="download" />Apply a patch…</button>
          <button type="button" className="ux-button" disabled={busy || loading} title="Fetch all remotes, then read the team's branches again" onClick={() => void run("Fetch", () => api.fetch(repositoryPath)).then(load)}><Icon name="refresh" />{loading ? "Reading…" : "Fetch & refresh"}</button>
        </div>
      </header>

      {error && <div className="ux-inline-error" role="alert"><Icon name="warning" /><span>{error}</span></div>}

      {team && (
        <div className="ux-team-body">
          <section className={`ux-team-summary${conflicting.length ? " is-conflict" : risky.length ? " is-overlap" : ""}`}>
            <Icon name={risky.length ? "warning" : "check"} />
            <div>
              <strong>{conflicting.length ? `${conflicting.length} branch${conflicting.length === 1 ? "" : "es"} of teammates would conflict with your work`
                : risky.length ? `${risky.length} branch${risky.length === 1 ? "" : "es"} of teammates touch files you are changing; they merge cleanly so far`
                : team.myFiles.length ? "Nobody else is changing the files you are changing" : "You have no changes of your own to compare with"}</strong>
              <small>You are on {team.current ?? "a detached HEAD"} and changed {files(team.myFiles.length)}{team.base ? ` against ${team.base}` : ""}. Only what has been fetched is known: fetch to see newer work.{!team.predicted && " This Git is older than 2.38, so conflicts cannot be checked; overlaps are shown."}{team.truncated && " Only the 40 most recent branches were read."}</small>
            </div>
          </section>

          {!others.length && <div className="ux-empty-state large"><Icon name="users" /><strong>No teammate has commits in the last {team.days} days</strong><span>Fetch, or choose a longer time.</span></div>}

          {team.members.map((member) => (
            <article key={member.email || member.name} className={`ux-team-member${member.me ? " is-me" : ""}`}>
              <header>
                <i className="ux-team-avatar" style={{ background: `hsl(${authorHue(member.name, member.email)} 45% 42%)` }} aria-hidden="true">{authorInitials(member.name)}</i>
                <div>
                  <strong>{member.name || member.email}{member.me && <em>you</em>}</strong>
                  <small>{member.email}</small>
                </div>
                <span className="ux-team-stats">{member.commits} commit{member.commits === 1 ? "" : "s"} · active {since(member.lastActive)}{member.branches.length ? ` · ${member.branches.length} branch${member.branches.length === 1 ? "" : "es"} in progress` : ""}</span>
                {!member.me && member.email && <a className="ux-button compact" href={`mailto:${member.email}`} title={`Write to ${member.email}`}>E-mail</a>}
              </header>
              {member.branches.map((branch) => {
                const key = `${member.email}\0${branch.name}`;
                const state = branch.conflicts?.length ? "conflict" : branch.overlap.length ? "overlap" : "clear";
                return (
                  <div key={branch.name} className={`ux-team-branch is-${member.me ? "clear" : state}`}>
                    <div className="ux-team-branch-row">
                      <Icon name={branch.remote ? "cloud" : "branch"} />
                      <button type="button" className="ux-team-branch-name" title={`${branch.subject}\nShow in the graph`} onClick={() => onSelectRevision(branch.tip)}>{branch.name}</button>
                      <small title={branch.subject}>{branch.subject}</small>
                      <span className="ux-team-chip" title={`${branch.ahead} commit${branch.ahead === 1 ? "" : "s"} not in ${team.base}; ${branch.behind} behind it`}>↑{branch.ahead} ↓{branch.behind}</span>
                      <span className="ux-team-chip">{since(branch.date)}</span>
                      <button type="button" className="ux-team-chip is-button" aria-expanded={Boolean(open[key])} onClick={() => setOpen((all) => ({ ...all, [key]: !all[key] }))}>{files(branch.fileCount)}<Icon name={open[key] ? "chevronDown" : "chevronRight"} /></button>
                      {!member.me && state === "conflict" && <span className="ux-team-chip is-conflict" title={branch.conflicts!.join("\n")}>would conflict in {files(branch.conflicts!.length)}</span>}
                      {!member.me && state === "overlap" && <span className="ux-team-chip is-overlap" title={branch.overlap.join("\n")}>{files(branch.overlap.length)} you change too{branch.conflicts ? " · merges cleanly" : ""}</span>}
                      <span className="ux-team-branch-actions">
                        {!member.me && branch.overlap.length > 0 && <button type="button" className="ux-button compact" title="Copies a short note about the shared files, to paste into your chat" onClick={() => void copy(headsUp(member, branch, team.current), "Note copied: paste it into your chat")}>Copy a heads-up</button>}
                        <button type="button" className="ux-button compact" disabled={busy} title={branch.remote ? "Creates a local branch that tracks it, and checks it out" : "Checks the branch out"} onClick={() => void checkout(branch)}>Check out</button>
                      </span>
                    </div>
                    {open[key] && (
                      <ul className="ux-team-files">
                        {branch.files.map((file) => <li key={file} className={branch.conflicts?.includes(file) ? "is-conflict" : branch.overlap.includes(file) && !member.me ? "is-overlap" : undefined}>{file}{branch.conflicts?.includes(file) ? <em>would conflict</em> : branch.overlap.includes(file) && !member.me ? <em>you change it too</em> : null}</li>)}
                        {branch.fileCount > branch.files.length && <li className="ux-sm-more">… and {branch.fileCount - branch.files.length} more</li>}
                      </ul>
                    )}
                  </div>
                );
              })}
              {!member.branches.length && <p className="ux-team-none">{member.me ? "Your checked-out branch is what the others are compared with." : `No branch in progress: the recent commits are in ${team.base ?? "the base branch"} already.`}</p>}
            </article>
          ))}
        </div>
      )}
      {!team && !error && <div className="ux-empty-state large"><Icon name="users" /><strong>Reading the team's branches…</strong></div>}
    </div>
  );
}
