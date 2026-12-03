import { useState } from "react";
import { api } from "../../api";
import type { SubmodulePushFix, SubmodulePushIssue } from "../../types";
import { askConfirm, askText } from "../DialogHost";

// Push with submodules, guided: the submodules the push would fail on, each
// explained in plain words with the fixes that apply. Every fix re-checks;
// Push becomes the main button once nothing is left.

type Props = {
  repositoryPath: string;
  issues: SubmodulePushIssue[];
  onPush: () => void;
  onCancel: () => void;
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function explain(issue: SubmodulePushIssue): string[] {
  const lines: string[] = [];
  if (issue.kind === "diverged") {
    lines.push(`${issue.upstream} has ${plural(issue.behind, "commit")} that your ${issue.branch} doesn't have, so its push would be rejected.`);
    if (issue.redundant && issue.redundant === issue.ahead) lines.push(`Your ${plural(issue.ahead, "commit")} ${issue.ahead === 1 ? "is" : "are"} already on ${issue.upstream} with the same changes: using the remote loses nothing.`);
    else lines.push(`Your ${plural(issue.ahead, "commit")} ${issue.ahead === 1 ? "isn't" : "aren't"} there yet${issue.redundant ? ` (${issue.redundant} of them already ${issue.redundant === 1 ? "is" : "are"}, with the same changes)` : ""}.`);
  } else if (issue.kind === "detached") {
    lines.push(`${plural(issue.ahead, "commit")} here ${issue.ahead === 1 ? "is" : "are"} on no branch and on no remote, so ${issue.ahead === 1 ? "it" : "they"} can't be pushed.`);
  } else {
    lines.push(`The project points at a commit of this submodule that is on no remote and no longer on its branch (${issue.summary.replace(/^the parent /, "the parent ")}).`);
  }
  if (issue.kind !== "pointer") {
    lines.push(issue.neededByParent
      ? "The project points at this submodule's unpushed work, so the project can't be pushed until this is fixed."
      : "The project doesn't point at these commits: it can be pushed without them.");
  }
  return lines;
}

const LABEL: Record<SubmodulePushFix, string> = {
  rebase: "Rebase onto remote",
  merge: "Merge remote",
  reset: "Use remote",
  force: "Force push mine",
  branch: "Create branch…",
  "stage-pointer": "Stage current pointer",
  "commit-pointer": "Commit current pointer",
};

function title(fix: SubmodulePushFix, issue: SubmodulePushIssue): string {
  switch (fix) {
    case "rebase": return `Replay your commits on top of ${issue.upstream}; ones it already has are dropped. Stops and undoes itself on a conflict.`;
    case "merge": return `Merge ${issue.upstream} into ${issue.branch} with a merge commit. Stops and undoes itself on a conflict.`;
    case "reset": return issue.redundant === issue.ahead ? `Make ${issue.branch} match ${issue.upstream}. Nothing is lost: it already has your changes.` : `Make ${issue.branch} match ${issue.upstream}, dropping your ${plural(issue.ahead, "commit")} (they stay in the reflog).`;
    case "force": return `Overwrite ${issue.upstream} with your ${issue.branch}; its ${plural(issue.behind, "commit")} you don't have are dropped from the remote.`;
    case "branch": return "Put these commits on a new branch so they can be pushed.";
    case "stage-pointer": return "Stage where the submodule is now in the project.";
    case "commit-pointer": return "Commit where the submodule is now in the project (a commit touching only this pointer).";
  }
}

export function PushCheckDialog({ repositoryPath, issues: initial, onPush, onCancel }: Props) {
  const [issues, setIssues] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const fix = async (issue: SubmodulePushIssue, which: SubmodulePushFix) => {
    let branch: string | undefined;
    if (which === "force" && !(await askConfirm("Force push", `Overwrite ${issue.upstream} with your ${issue.branch}? Its ${plural(issue.behind, "commit")} that you don't have are dropped from the remote.`, { confirm: "Force push", danger: true }))) return;
    if (which === "reset" && issue.redundant !== issue.ahead && !(await askConfirm("Use remote", `Drop your ${plural(issue.ahead, "commit")} on ${issue.branch} and match ${issue.upstream}? They stay in the reflog for a while.`, { confirm: "Drop and match", danger: true }))) return;
    if (which === "branch") {
      const name = await askText("Create branch", `Branch for the commits in ${issue.path}`, `wip/${issue.path.split("/").pop()}`, { confirm: "Create" });
      if (!name?.trim()) return;
      branch = name.trim();
    }
    setBusy(issue.path);
    setError(null);
    try {
      const note = await api.submodulePushFix(repositoryPath, issue.path, which, branch);
      setNotes((current) => [...current, note]);
      setIssues((await api.submodulePushCheck(repositoryPath, false)).issues);
    } catch (reason) {
      setError(String(reason).replace(/^Error: /, ""));
    } finally {
      setBusy(null);
    }
  };

  const blocking = issues.filter((issue) => issue.neededByParent || issue.kind === "pointer").length;
  return (
    <div className="ux-modal-backdrop gk-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }} onKeyDown={(event) => { if (event.key === "Escape" && !busy) { event.stopPropagation(); onCancel(); } }}>
      <div className="ux-dialog gk-dialog pc-dialog" role="dialog" aria-modal="true" aria-label="Before pushing with submodules">
        <header><h2>{issues.length ? "Before pushing with submodules" : "Ready to push"}</h2></header>
        <div className="ux-dialog-body gk-dialog-body">
          {issues.length
            ? <p className="gk-dialog-message">{plural(issues.length, "submodule")} can't be pushed as {issues.length === 1 ? "it is" : "they are"}{blocking ? `; ${blocking === issues.length ? (blocking === 1 ? "it blocks" : "they block") : `${blocking} of them block`} the project's push` : ""}. Pick a fix for each, or push anyway.</p>
            : <p className="gk-dialog-message">Every submodule can be pushed now.</p>}
          <div className="pc-list">
            {issues.map((issue) => (
              <section key={issue.path} className={`pc-issue${issue.neededByParent || issue.kind === "pointer" ? " is-blocking" : ""}`} aria-busy={busy === issue.path}>
                <header>
                  <strong>{issue.path}</strong>
                  {issue.branch && <code>{issue.branch}</code>}
                  {issue.kind === "diverged" && <span className="pc-counts" title={`${issue.ahead} only here, ${issue.behind} only on ${issue.upstream}`}>↑{issue.ahead} ↓{issue.behind}</span>}
                  {(issue.neededByParent || issue.kind === "pointer") && <span className="pc-tag">blocks the project</span>}
                </header>
                {explain(issue).map((line) => <p key={line}>{line}</p>)}
                <div className="pc-fixes">
                  {issue.fixes.map((which, index) => (
                    <button
                      key={which}
                      type="button"
                      className={which === "force" || (which === "reset" && issue.redundant !== issue.ahead) ? "ux-danger-button compact" : index === 0 ? "ux-primary-button compact" : "ux-button compact"}
                      disabled={busy !== null}
                      title={title(which, issue)}
                      onClick={() => void fix(issue, which)}
                    >
                      {busy === issue.path && index === 0 ? "Working…" : LABEL[which]}
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>
          {notes.length > 0 && <ul className="pc-notes" aria-live="polite">{notes.map((note, index) => <li key={index}>✓ {note}</li>)}</ul>}
          {notes.some((note) => /staged .* in /.test(note)) && <p className="gk-dialog-message">The submodule's new position is staged in the project. A push sends only what is committed: commit it (it shows in WIP) to record the new pointer, then push again.</p>}
          {error && <p className="pc-error" role="alert">{error}</p>}
        </div>
        <footer>
          <button type="button" className="ux-button" disabled={busy !== null} onClick={onCancel}>Cancel</button>
          {issues.length > 0 && <button type="button" className="ux-button" disabled={busy !== null} onClick={onPush} title="Push what can be pushed; the rest is reported">Push anyway</button>}
          <button type="button" className="ux-primary-button" disabled={busy !== null || issues.length > 0} onClick={onPush}>Push</button>
        </footer>
      </div>
    </div>
  );
}
