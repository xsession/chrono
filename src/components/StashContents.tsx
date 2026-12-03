import { useEffect, useState } from "react";
import { api } from "../api";
import type { RevisionDiff, StashFile } from "../types";
import { DiffHunks } from "./DiffHunks";
import { WrapToggle } from "./WrapToggle";

// What a stash holds: its files (tracked changes and untracked files) and the
// diff of the chosen one, so a stash can be read before applying it.

export function StashContents({ repositoryPath, stashRef }: { repositoryPath: string; stashRef: string }) {
  const [files, setFiles] = useState<StashFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<StashFile | null>(null);
  const [diff, setDiff] = useState<RevisionDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setFiles(null); setError(null); setSelected(null); setDiff(null);
    api.stashFiles(repositoryPath, stashRef)
      .then((list) => { if (!live) return; setFiles(list); setSelected(list[0] ?? null); })
      .catch((reason) => { if (live) setError(String(reason).replace(/^Error: /, "")); });
    return () => { live = false; };
  }, [repositoryPath, stashRef]);

  useEffect(() => {
    if (!selected) { setDiff(null); return; }
    let live = true;
    setDiff(null); setDiffError(null);
    api.stashFileDiff(repositoryPath, stashRef, selected.path, selected.untracked)
      .then((result) => { if (live) setDiff(result); })
      .catch((reason) => { if (live) setDiffError(String(reason).replace(/^Error: /, "")); });
    return () => { live = false; };
  }, [repositoryPath, stashRef, selected]);

  if (error) return <div className="ux-empty-state compact">{error}</div>;
  if (!files) return <div className="gk-empty"><i className="ux-spinner" />Reading {stashRef}…</div>;
  const added = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const removed = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  return (
    <div className="stash-contents" aria-label={`Contents of ${stashRef}`}>
      <div className="stash-files" role="listbox" aria-label="Files in the stash">
        <div className="stash-files-head">{files.length} file{files.length === 1 ? "" : "s"} · <b>+{added}</b> <i>−{removed}</i></div>
        {files.map((file) => (
          <button
            key={`${file.untracked ? "u" : "t"}:${file.path}`}
            type="button"
            role="option"
            aria-selected={selected === file}
            className={`stash-file${selected === file ? " is-selected" : ""}`}
            onClick={() => setSelected(file)}
            title={file.path}
          >
            <span className="stash-file-name">{file.path}</span>
            {file.untracked
              ? <small className="stash-badge">untracked</small>
              : file.additions === null ? <small className="stash-badge">binary</small>
              : <small><b>+{file.additions}</b> <i>−{file.deletions}</i></small>}
          </button>
        ))}
        {!files.length && <div className="ux-help-text">This stash holds no file changes.</div>}
      </div>
      <div className="stash-diff">
        {selected && (
          <div className="stash-diff-head">
            <strong>{selected.path}</strong>
            <span>{selected.untracked ? "untracked file, as stashed" : "changes against the commit it was stashed from"}</span>
            <WrapToggle />
          </div>
        )}
        {diffError ? <div className="ux-empty-state compact">{diffError}</div>
          : !selected ? <div className="gk-empty">Pick a file.</div>
          : !diff ? <div className="gk-empty"><i className="ux-spinner" />Loading diff…</div>
          : diff.binary ? <div className="gk-empty">Binary file.</div>
          : diff.hunks.length ? <div className="stash-diff-body"><DiffHunks hunks={diff.hunks} /></div>
          : <div className="gk-empty">No line changes (an empty file, or only its mode changed).</div>}
      </div>
    </div>
  );
}
