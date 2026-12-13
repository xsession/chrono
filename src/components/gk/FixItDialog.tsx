import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { withLiveOutput } from "../../liveOutput";
import { pushToast } from "../../toastBus";
import type { FixItFix, FixItProblem } from "../../types";
import { Modal } from "./HostingDialogs";

// Fix-it: what went wrong, why, and the fixes Chrono can run, each with its
// plan (server: fixIt.ts). Opened by a failed action, or as a check-up of the
// whole repository.

const errorText = (error: unknown) => String(error).replace(/^Error: /, "");

export type FixItRequest = {
  /** the failed action, or null for a check-up */
  failed: { label: string; message: string; retry: () => Promise<boolean> } | null;
  problems: FixItProblem[] | null;
};

export function FixItDialog({ repositoryPath, request, onClose, onChanged, onOpenHosting }: {
  repositoryPath: string;
  request: FixItRequest;
  onClose: () => void;
  onChanged: () => void;
  onOpenHosting: () => void;
}) {
  const { failed } = request;
  const [problems, setProblems] = useState<FixItProblem[] | null>(request.problems);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const check = useCallback(() => api.diagnose(repositoryPath, null).then(setProblems).catch((reason) => { setProblems([]); setError(errorText(reason)); }), [repositoryPath]);
  useEffect(() => { if (!request.problems) void check(); }, [check, request.problems]);

  const run = async (fix: FixItFix) => {
    if (fix.id === "open_hosting") { onClose(); onOpenHosting(); return; }
    setBusy(fix.label);
    setError(null);
    let result;
    try {
      result = await withLiveOutput(fix.label, (streamId) => api.applyFix(repositoryPath, fix, streamId));
    } catch (reason) {
      setError(errorText(reason));
      setBusy(null);
      onChanged();
      return;
    }
    if (!failed) {
      setNotes((current) => [...current, result.message]);
      onChanged();
      await check();
      setBusy(null);
      return;
    }
    pushToast(result.message, "success", 6000);
    onClose();
    // `retry` refreshes and reports its own failure; then put back what the fix set aside.
    const worked = fix.retry ? await failed.retry() : false;
    if (result.after) {
      try { pushToast((await api.applyFix(repositoryPath, { id: result.after.fix, label: "Put changes back", params: result.after.params }, null)).message, "success", 6000); }
      catch (reason) { pushToast(errorText(reason), "error", 15000); }
    }
    if (!fix.retry || !worked || result.after) onChanged();
  };

  return (
    <Modal title={failed ? `${failed.label} did not work` : "Check for problems"} icon={failed ? "warning" : "check"} wide onClose={() => { if (!busy) onClose(); }} footer={<>
      <span className="tg-note">Fixes never force push, and never delete commits.</span>
      <span className="tg-spacer" />
      <button type="button" className="ux-button" disabled={busy !== null} onClick={onClose}>Close</button>
    </>}>
      {problems === null ? <div className="gk-empty"><i className="ux-spinner" />Checking the repository and its submodules…</div> : !problems.length ? <div className="gk-empty">No problems found.</div> : (
        <div className="pc-list">
          {problems.map((problem) => (
            <section key={`${problem.id} ${problem.title}`} className={`pc-issue${problem.severity === "info" ? "" : " is-blocking"}`}>
              <header><strong>{problem.title}</strong></header>
              <p>{problem.cause}</p>
              {problem.fixes.map((fix, index) => (
                <div key={`${fix.id} ${fix.label}`} className="fx-fix">
                  <ol>{fix.steps.map((step) => <li key={step}>{step}</li>)}</ol>
                  <button type="button" className={`${index === 0 ? "ux-primary-button" : "ux-button"} compact`} disabled={busy !== null} onClick={() => void run(fix)}>{busy === fix.label ? <><i className="ux-spinner" />Working…</> : fix.label}</button>
                </div>
              ))}
            </section>
          ))}
        </div>
      )}
      {notes.length > 0 && <ul className="pc-notes">{notes.map((note, index) => <li key={index}>✓ {note}</li>)}</ul>}
      {error && <p className="pc-error" role="alert">{error}</p>}
      {failed && <details className="fx-details"><summary>What git said</summary><pre>{failed.message}</pre></details>}
    </Modal>
  );
}
