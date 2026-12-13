import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { plural } from "../../plural";
import { pushToast } from "../../toastBus";
import type { SafetySnapshot } from "../../types";
import { askConfirm } from "../DialogHost";
import { Modal } from "./HostingDialogs";

// Safety snapshots: uncommitted work Chrono copied before discarding,
// cleaning, resetting or dropping it (server: snapshots.ts).

const errorText = (error: unknown) => String(error).replace(/^Error: /, "");

/** Puts a snapshot back; asks first when that replaces newer edits. True when something was restored. */
export async function restoreSafetySnapshot(repositoryPath: string, id: string): Promise<boolean> {
  try {
    let result = await api.restoreSafety(repositoryPath, id);
    if (result.status === "needs_replace") {
      const names = result.files.slice(0, 8).join(", ") + (result.files.length > 8 ? "…" : "");
      if (!(await askConfirm("Restore", `${plural(result.files.length, "file")} changed since then: ${names}. Replace ${result.files.length === 1 ? "it" : "them"} with the snapshot? What ${result.files.length === 1 ? "it holds" : "they hold"} now is kept in a new snapshot.`, { confirm: "Replace" }))) return false;
      result = await api.restoreSafety(repositoryPath, id, true);
    }
    pushToast(result.status === "conflicts" ? `${result.message}: ${result.files.slice(0, 5).join(", ")}` : result.message, result.status === "conflicts" ? "info" : "success", 8000);
    return true;
  } catch (error) {
    pushToast(`Restore failed: ${errorText(error)}`, "error", 12000);
    return false;
  }
}

export function SafetyDialog({ repositoryPath, onClose, onRestored }: { repositoryPath: string; onClose: () => void; onRestored: () => void }) {
  const [items, setItems] = useState<SafetySnapshot[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api.safetySnapshots(repositoryPath).then(setItems).catch((reason) => { setItems([]); setError(errorText(reason)); }), [repositoryPath]);
  useEffect(() => { void load(); }, [load]);

  const restore = async (id: string) => {
    setBusy(true);
    const done = await restoreSafetySnapshot(repositoryPath, id);
    setBusy(false);
    if (done) { onRestored(); onClose(); }
  };
  const remove = async (item: SafetySnapshot) => {
    if (!(await askConfirm("Delete snapshot", `Delete the copy kept before “${item.label}”? This cannot be undone.`, { confirm: "Delete", danger: true }))) return;
    try { await api.deleteSafety(repositoryPath, item.id); } catch (reason) { setError(errorText(reason)); }
    await load();
  };

  return (
    <Modal title="Safety snapshots" icon="history" wide onClose={onClose} footer={<span className="tg-note">The newest 50 are kept, for up to 30 days, only on this computer. Ignored files and files over 100 MB are not copied.</span>}>
      <p className="tg-note">Chrono keeps a copy of your uncommitted work before it discards, cleans, resets or drops something.</p>
      {error && <p className="pc-error" role="alert">{error}</p>}
      {items === null ? <div className="gk-empty"><i className="ux-spinner" />Loading…</div> : !items.length ? <div className="gk-empty">No snapshots yet.</div> : (
        <div className="pc-list">
          {items.map((item) => (
            <section key={item.id} className="pc-issue">
              <header>
                <strong>{item.label}</strong>
                <span className="pc-counts">{item.kind === "stash" ? "stash · " : ""}{plural(item.count, "file")}</span>
                <time className="sf-time" dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
              </header>
              {item.skipped.length > 0 && <p>Not copied (over 100 MB): {item.skipped.join(", ")}</p>}
              {open === item.id && <ul className="sf-files">{item.files.map((file) => <li key={file}>{file}</li>)}{item.submodules.map((sub) => <li key={`sub ${sub.path}`}>{sub.path} (submodule at {sub.commit.slice(0, 8)})</li>)}</ul>}
              <div className="pc-fixes">
                <button type="button" className="ux-primary-button compact" disabled={busy} onClick={() => void restore(item.id)}>Restore</button>
                <button type="button" className="ux-button compact" aria-expanded={open === item.id} onClick={() => setOpen(open === item.id ? null : item.id)}>{open === item.id ? "Hide files" : "Show files"}</button>
                <button type="button" className="ux-button compact" disabled={busy} onClick={() => void remove(item)}>Delete</button>
              </div>
            </section>
          ))}
        </div>
      )}
    </Modal>
  );
}
