import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import type { IntegrateMode, IntegratePlanRow, IntegrateResult } from "../../types";

// Merge or rebase the same-named branch in many submodules in one step: pick
// the branch with the work and where it goes, see what that does in each
// selected submodule, then run it for the ticked ones.

type Props = {
  repositoryPath: string;
  targets: string[];
  /** Opens a submodule in its own tab (to resolve a conflict left there). */
  onOpen: (submodulePath: string) => void;
  onClose: (changed: boolean) => void;
};

const MARK: Record<IntegrateResult["status"], string> = { ok: "✓", skipped: "–", failed: "✕", conflict: "⚠" };
const text = (reason: unknown) => String(reason).replace(/^Error: /, "");

/** The branch to offer first: the one most of the selection is working on. */
function likelySource(plan: IntegratePlanRow[]): string {
  const score = new Map<string, number>();
  for (const row of plan) {
    for (const name of row.branches) if (name !== row.defaultBranch) score.set(name, (score.get(name) ?? 0) + 1);
    // Checked out counts double: that is where the work is going on now.
    if (row.current && row.current !== row.defaultBranch) score.set(row.current, (score.get(row.current) ?? 0) + 2);
  }
  return [...score].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "";
}

export function SubmoduleIntegrateDialog({ repositoryPath, targets, onOpen, onClose }: Props) {
  const [plan, setPlan] = useState<IntegratePlanRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<IntegrateMode>("merge");
  const [source, setSource] = useState("");
  const [target, setTarget] = useState(""); // "": the default branch of each submodule
  const [noFastForward, setNoFastForward] = useState(false);
  const [keepConflicts, setKeepConflicts] = useState(false);
  const [record, setRecord] = useState(false);
  const [preview, setPreview] = useState<IntegrateResult[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState(false);
  const [results, setResults] = useState<IntegrateResult[] | null>(null);
  const changed = useRef(false);

  useEffect(() => {
    let cancelled = false;
    api.submoduleIntegratePlan(repositoryPath, targets).then((rows) => {
      if (cancelled) return;
      setPlan(rows);
      setSource(likelySource(rows));
    }).catch((reason) => { if (!cancelled) setError(text(reason)); });
    return () => { cancelled = true; };
  }, [repositoryPath, targets]);

  // Every branch name of the selection, with how many submodules have it.
  const names = useMemo(() => {
    const count = new Map<string, number>();
    for (const row of plan ?? []) for (const name of [...row.branches, ...row.remoteOnly]) count.set(name, (count.get(name) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, submodules]) => ({ name, submodules }));
  }, [plan]);
  const ready = (plan ?? []).filter((row) => row.initialized);
  const defaults = [...new Set(ready.map((row) => row.defaultBranch).filter((name): name is string => Boolean(name)))];

  // What the choice would do, asked again whenever it changes.
  useEffect(() => {
    if (!plan || !source || results) return;
    let cancelled = false;
    setPreview(null);
    const timer = window.setTimeout(() => {
      api.submoduleIntegrate(repositoryPath, { targets, mode, source, target, noFastForward, preview: true }).then((rows) => {
        if (cancelled) return;
        setPreview(rows);
        setChosen(new Set(rows.filter((row) => row.status === "ok" || row.status === "conflict").map((row) => row.path)));
        setError(null);
      }).catch((reason) => { if (!cancelled) setError(text(reason)); });
    }, 200);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [plan, repositoryPath, targets, mode, source, target, noFastForward, results]);

  const close = () => { if (!working) onClose(changed.current); };
  const apply = async () => {
    setWorking(true);
    setError(null);
    try {
      const rows = await api.submoduleIntegrate(repositoryPath, { targets: [...chosen], mode, source, target, noFastForward, keepConflicts, record });
      changed.current = true;
      setResults(rows);
    } catch (reason) {
      changed.current = true; // it may have stopped halfway
      setError(text(reason));
    } finally {
      setWorking(false);
    }
  };

  const verb = mode === "merge" ? "Merge" : "Rebase";
  const currentOf = (path: string) => plan?.find((row) => row.path === path)?.current ?? null;
  const shown = results ?? preview;
  const possible = (preview ?? []).filter((row) => row.status === "ok" || row.status === "conflict");
  const conflicts = possible.filter((row) => row.status === "conflict" && chosen.has(row.path)).length;
  const tally = (rows: IntegrateResult[]) => (["ok", "conflict", "skipped", "failed"] as const)
    .map((status) => [status, rows.filter((row) => row.status === status).length] as const).filter(([, count]) => count > 0)
    .map(([status, count]) => `${count} ${status === "ok" ? (results ? "done" : "ready") : status === "conflict" ? (count === 1 ? "conflict" : "conflicts") : status}`).join(" · ");

  return (
    <div className="ux-modal-backdrop gk-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
      <div className="ux-dialog gk-dialog pc-dialog si-dialog" role="dialog" aria-modal="true" aria-label="Merge or rebase a branch in the selected submodules">
        <header><h2>Merge or rebase a branch in {targets.length} submodule{targets.length === 1 ? "" : "s"}</h2></header>
        <div className="ux-dialog-body gk-dialog-body">
          {error && <p className="pc-error" role="alert">{error}</p>}
          {!plan && !error && <p className="gk-dialog-message"><i className="ux-spinner" /> Reading the branches of the selected submodules…</p>}
          {plan && !results && (
            <>
              <div className="si-choice">
                <div className="si-mode" role="radiogroup" aria-label="What to do">
                  {(["merge", "rebase"] as const).map((value) => (
                    <button key={value} type="button" role="radio" aria-checked={mode === value} className={mode === value ? "is-active" : ""} disabled={working} onClick={() => setMode(value)}>{value === "merge" ? "Merge" : "Rebase"}</button>
                  ))}
                </div>
                <label>Branch
                  <select value={source} disabled={working} onChange={(event) => setSource(event.target.value)}>
                    {!source && <option value="">Choose a branch…</option>}
                    {names.map((entry) => <option key={entry.name} value={entry.name}>{entry.name} · in {entry.submodules} of {ready.length}</option>)}
                  </select>
                </label>
                <label>{mode === "merge" ? "into" : "onto"}
                  <select value={target} disabled={working} onChange={(event) => setTarget(event.target.value)}>
                    <option value="">the default branch of each{defaults.length ? ` (${defaults.join(", ")})` : ""}</option>
                    {names.filter((entry) => entry.name !== source).map((entry) => <option key={entry.name} value={entry.name}>{entry.name} · in {entry.submodules} of {ready.length}</option>)}
                  </select>
                </label>
              </div>
              <p className="gk-dialog-message">
                {mode === "merge"
                  ? <>Each ticked submodule switches to its target branch and merges <strong>{source || "the branch"}</strong> into it.</>
                  : <>Each ticked submodule switches to <strong>{source || "the branch"}</strong> and replays its commits on top of the target branch. This rewrites those commits: a branch that is already pushed then needs a force push.</>}
              </p>
              <div className="si-options">
                {mode === "merge" && <label><input type="checkbox" checked={noFastForward} disabled={working} onChange={(event) => setNoFastForward(event.target.checked)} /> Always make a merge commit</label>}
                <label title="Otherwise a submodule that conflicts is put back exactly as it was"><input type="checkbox" checked={keepConflicts} disabled={working} onChange={(event) => setKeepConflicts(event.target.checked)} /> Leave conflicts open, to resolve them in that submodule</label>
                <label title="git add of each submodule that moved, in the repository that contains it"><input type="checkbox" checked={record} disabled={working} onChange={(event) => setRecord(event.target.checked)} /> Stage the new submodule commits in the superproject</label>
              </div>
            </>
          )}
          {plan && source && !shown && !error && <p className="gk-dialog-message"><i className="ux-spinner" /> Checking what this does in each submodule…</p>}
          {shown && (
            <>
              <p className="si-tally" aria-live="polite"><strong>{results ? `${verb} finished` : "Preview"}</strong> · {tally(shown)}</p>
              <div className="pc-list si-list">
                {shown.map((row) => {
                  const selectable = !results && (row.status === "ok" || row.status === "conflict");
                  return (
                    <div key={row.path} className={`si-row is-${row.status}`}>
                      {results
                        ? <b aria-hidden="true">{MARK[row.status]}</b>
                        : <input type="checkbox" checked={chosen.has(row.path)} disabled={!selectable || working} aria-label={`${verb} in ${row.path}`} onChange={() => setChosen((current) => { const next = new Set(current); if (next.has(row.path)) next.delete(row.path); else next.add(row.path); return next; })} />}
                      <span className="si-path" title={row.path}>{row.path}</span>
                      <span className="si-branch" title="Checked out now">{currentOf(row.path) ?? "detached"}</span>
                      <span className="si-message">
                        {!results && <b aria-hidden="true">{MARK[row.status]} </b>}{row.message}
                        {row.conflicts?.length ? <small title={row.conflicts.join("\n")}> · {row.conflicts.slice(0, 3).join(", ")}{row.conflicts.length > 3 ? ` and ${row.conflicts.length - 3} more` : ""}</small> : null}
                      </span>
                      {results && row.status === "conflict" && keepConflicts && <button type="button" className="gk-link-button" onClick={() => onOpen(row.path)}>Open</button>}
                    </div>
                  );
                })}
              </div>
              {!results && conflicts > 0 && <p className="gk-dialog-message">{conflicts === 1 ? "1 ticked submodule is" : `${conflicts} ticked submodules are`} expected to conflict. {keepConflicts ? "A conflicting submodule is left in the conflict, on the branch that receives the result." : "A conflicting submodule is put back as it was; the others still go through."}</p>}
            </>
          )}
        </div>
        <footer>
          {results ? (
            <>
              <button type="button" className="ux-button" onClick={() => setResults(null)}>Back to the preview</button>
              <button type="button" className="ux-primary-button" onClick={close}>Close</button>
            </>
          ) : (
            <>
              <button type="button" className="ux-button" disabled={working} onClick={close}>Cancel</button>
              <button type="button" className="ux-primary-button" disabled={working || !preview || !chosen.size} onClick={() => void apply()}>{working ? `${verb === "Merge" ? "Merging" : "Rebasing"}…` : `${verb} in ${chosen.size} submodule${chosen.size === 1 ? "" : "s"}`}</button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
