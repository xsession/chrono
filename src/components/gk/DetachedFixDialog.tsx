import { useEffect, useState } from "react";
import { api } from "../../api";
import type { DetachedFix, SubmoduleBulkResult, SubmoduleNode } from "../../types";

// Fix detached HEADs: every submodule that is on no branch, what can be done
// about it, and a checkbox each. The safe fixes (nothing is checked out
// differently) are ticked; moving a checkout to its branch tip is offered
// but left for the user to tick.

type Props = {
  repositoryPath: string;
  /** Limit to these submodules and the ones nested in them; all when empty. */
  targets?: string[];
  onClose: (changed: boolean) => void;
};

const LABEL: Record<DetachedFix["action"], string> = {
  switch: "Switch to branch",
  create: "Create local branch",
  fast_forward: "Move branch up",
  checkout_tip: "Check out branch tip",
  keep_branch: "New branch here",
  none: "No safe fix",
};

/** Initialized submodules on no branch (from the submodule tree). */
export const detachedNodes = (nodes: SubmoduleNode[] | undefined) => (nodes ?? []).filter((node) => node.state !== "uninitialized" && !node.branch);

export function DetachedFixDialog({ repositoryPath, targets = [], onClose }: Props) {
  const [plan, setPlan] = useState<DetachedFix[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [results, setResults] = useState<SubmoduleBulkResult[] | null>(null);
  // Per submodule: which of its choices is picked, and an edited branch name.
  const [picks, setPicks] = useState<Map<string, number>>(new Map());
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const targetKey = targets.join("\n");

  const load = async () => {
    setPlan(null);
    setError(null);
    try {
      const next = await api.detachedPlan(repositoryPath, targets);
      setPlan(next);
      setPicks(new Map());
      setNames(new Map());
      setChosen(new Set(next.filter((item) => item.recommended && item.action !== "none").map((item) => item.path)));
    } catch (reason) {
      setError(String(reason).replace(/^Error: /, ""));
    }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [repositoryPath, targetKey]);

  const apply = async () => {
    if (!plan) return;
    setWorking(true);
    setError(null);
    try {
      setResults(await api.fixDetached(repositoryPath, fixable.filter((item) => chosen.has(item.path)).map(pickedFix)));
    } catch (reason) {
      setError(String(reason).replace(/^Error: /, ""));
    } finally {
      setWorking(false);
    }
  };

  const choicesOf = (item: DetachedFix) => (item.choices?.length ? item.choices : [item]);
  const pickedFix = (item: DetachedFix): DetachedFix => {
    const choice = choicesOf(item)[picks.get(item.path) ?? 0] ?? item;
    const name = names.get(item.path);
    return choice.action === "keep_branch" && name?.trim() ? { ...choice, branch: name.trim() } : choice;
  };
  const pick = (item: DetachedFix, index: number) => {
    setPicks((current) => new Map(current).set(item.path, index));
    setNames((current) => { const next = new Map(current); next.delete(item.path); return next; });
    // Picking another fix means wanting it done.
    const choice = choicesOf(item)[index];
    if (choice && choice.action !== "none" && !/local changes/.test(choice.detail)) setChosen((current) => new Set(current).add(item.path));
  };
  const optionLabel = (choice: DetachedFix) => `${LABEL[choice.action]}${choice.branch && choice.action !== "none" ? `: ${choice.branch}` : ""}${choice.from && choice.action === "create" ? ` (from ${choice.from})` : ""}`;
  const toggle = (path: string) => setChosen((current) => { const next = new Set(current); if (next.has(path)) next.delete(path); else next.add(path); return next; });
  const fixable = plan?.filter((item) => { const fix = pickedFix(item); return fix.action !== "none" && !/local changes/.test(fix.detail); }) ?? [];
  const changed = Boolean(results?.some((item) => item.status === "ok"));
  const close = () => { if (!working) onClose(changed); };

  return (
    <div className="ux-modal-backdrop gk-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
      <div className="ux-dialog gk-dialog pc-dialog" role="dialog" aria-modal="true" aria-label="Fix detached HEADs">
        <header><h2>Fix detached HEADs</h2></header>
        <div className="ux-dialog-body gk-dialog-body">
          {error && <p className="pc-error" role="alert">{error}</p>}
          {!plan && !error && <p className="gk-dialog-message"><i className="ux-spinner" /> Looking at the submodules…</p>}
          {plan && !results && (plan.length
            ? <p className="gk-dialog-message">{plan.length === 1 ? "1 submodule is" : `${plan.length} submodules are`} on no branch. The ticked fixes only switch to or move a branch, so nothing is checked out differently. Checking out a branch tip moves the code, so it is never ticked for you.</p>
            : <p className="gk-dialog-message">Every submodule is on a branch.</p>)}
          {plan && !results && plan.length > 0 && (
            <div className="pc-list">
              {plan.map((item) => {
                const choices = choicesOf(item);
                const index = picks.get(item.path) ?? 0;
                const current = choices[index] ?? item;
                const blocked = current.action === "none" || /local changes/.test(current.detail);
                return (
                  <div key={item.path} className={`pc-issue df-item${blocked ? " is-blocked" : ""}`}>
                    <header>
                      <input type="checkbox" disabled={blocked || working} checked={chosen.has(item.path) && !blocked} onChange={() => toggle(item.path)} aria-label={`Fix ${item.path}`} />
                      <strong>{item.path}</strong>
                      <code title={item.head}>{item.head.slice(0, 8)}</code>
                      {(item.tags ?? []).map((tag) => <span key={tag} className="df-ref is-tag" title={`Tag ${tag} is on this commit`}>🏷 {tag}</span>)}
                      {choices.length > 1
                        ? <select className={`df-choice${current.recommended ? " df-safe" : ""}`} value={index} disabled={working} onChange={(event) => pick(item, Number(event.target.value))} aria-label={`Fix for ${item.path}`}>
                            {choices.map((choice, position) => <option key={`${choice.action}:${choice.branch}`} value={position}>{optionLabel(choice)}{position === 0 && choice.recommended ? " — recommended" : ""}</option>)}
                          </select>
                        : <span className={`pc-tag${current.recommended ? " df-safe" : ""}`}>{optionLabel(current)}</span>}
                    </header>
                    <p>{current.detail}</p>
                    {current.action === "keep_branch" && (
                      <label className="df-name">Branch name
                        <input type="text" value={names.get(item.path) ?? current.branch ?? ""} disabled={working} spellCheck={false} onChange={(event) => { const value = event.target.value; setNames((map) => new Map(map).set(item.path, value)); }} />
                      </label>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {results && (
            <ul className="pc-notes" aria-live="polite">
              {results.map((item) => <li key={item.path} className={`df-result is-${item.status}`}>{item.status === "ok" ? "✓" : item.status === "skipped" ? "–" : "✗"} <strong>{item.path}</strong>: {item.message}</li>)}
            </ul>
          )}
          {results?.some((item) => item.status === "ok" && /parent records another commit/.test(item.message)) && <p className="gk-dialog-message">A submodule now points at another commit than its parent records: it shows as moved. Commit it in the parent to keep it, or update it to go back.</p>}
        </div>
        <footer>
          {results
            ? <>
                <button type="button" className="ux-button" onClick={() => { setResults(null); void load(); }}>Look again</button>
                <button type="button" className="ux-primary-button" onClick={close}>Close</button>
              </>
            : <>
                <button type="button" className="ux-button" disabled={working} onClick={close}>Cancel</button>
                {fixable.length > 1 && <button type="button" className="gk-link-button" disabled={working} onClick={() => setChosen(chosen.size === fixable.length ? new Set() : new Set(fixable.map((item) => item.path)))}>{chosen.size === fixable.length ? "Untick all" : "Tick all"}</button>}
                <button type="button" className="ux-primary-button" disabled={working || !chosen.size} onClick={() => void apply()}>{working ? "Fixing…" : `Fix ${chosen.size || ""}`.trim()}</button>
              </>}
        </footer>
      </div>
    </div>
  );
}
