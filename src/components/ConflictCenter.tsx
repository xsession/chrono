import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import type {
  ConflictFileDetail,
  ConflictFileSummary,
  ConflictResolutionRequest,
  ConflictStage,
  RepositoryOperationKind,
  SubmoduleConflictInfo,
  SubmoduleConflictSide,
  SolvedConflict
} from "../types";
import { api } from "../api";
import { parseConflictBlocks, replaceConflictBlock, type ConflictBlockChoice } from "../conflictMarkers";
import { pushToast } from "../toastBus";
import { Icon } from "./Icon";
import { ConflictLinePicker } from "./ConflictLinePicker";
import { baseMarks, resultOrigins, sideMarks, splitLines, type LineMark, type Origin } from "../mergeView";

type Props = {
  repositoryPath: string;
  operation: RepositoryOperationKind | null;
  onRepositoryChanged: () => Promise<void>;
};

const kindLabels: Record<ConflictFileSummary["kind"], string> = {
  content: "Both modified",
  addAdd: "Both added",
  currentDeleted: "Deleted / modified",
  incomingDeleted: "Modified / deleted",
  bothDeleted: "Both deleted",
  complex: "Complex conflict"
};

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

/** One line with its changed characters highlighted. */
function MarkedLine({ text, mark }: { text: string; mark: LineMark | undefined }) {
  const span = mark?.span;
  return (
    <div className={`ux-merge-line is-${mark?.kind ?? "same"}${mark?.by ? ` by-${mark.by}` : ""}`}>
      {span ? <>{text.slice(0, span.from)}<mark>{text.slice(span.from, span.to)}</mark>{text.slice(span.to)}</> : text || " "}
    </div>
  );
}

/** Which part of a conflict block each line of the edited text is in. */
function markerRegions(lines: string[]): Array<"current" | "incoming" | "base" | "marker" | null> {
  let region: "current" | "incoming" | "base" | null = null;
  return lines.map((line) => {
    if (line.startsWith("<<<<<<<")) { region = "current"; return "marker"; }
    if (line.startsWith("|||||||") && region) { region = "base"; return "marker"; }
    if (line.startsWith("=======") && region) { region = "incoming"; return "marker"; }
    if (line.startsWith(">>>>>>>") && region) { region = null; return "marker"; }
    return region;
  });
}

const ORIGIN_LABEL: Record<Origin, string> = { base: "unchanged", current: "yours", incoming: "theirs", both: "both sides", edited: "edited by hand", conflict: "unresolved", marker: "marker" };

type Side = "base" | "current" | "incoming";
const SIDE_WORD: Record<Side, string> = { base: "common ancestor", current: "yours", incoming: "theirs" };

function StagePreview({ side, label, refName, stage, marks, changed }: { side: Side; label: string; refName?: string | null; stage: ConflictStage | null; marks?: LineMark[]; changed?: number }) {
  return (
    <section className={`ux-conflict-stage side-${side}`}>
      <header>
        <strong><i className="ux-side-dot" />{label} <em className="ux-side-word">{SIDE_WORD[side]}</em>{refName && <small className="ux-side-ref" title={refName}>{refName}</small>}</strong>
        {stage && <span>{changed !== undefined && changed > 0 ? `${changed} changed line${changed === 1 ? "" : "s"} · ` : ""}{stage.kind === "gitlink" ? "submodule" : stage.kind === "symlink" ? "symlink" : formatSize(stage.size)}</span>}
      </header>
      {!stage && <div className="ux-stage-empty"><Icon name="minus" /><span>Deleted on this side</span></div>}
      {stage?.kind === "gitlink" && (
        <div className="ux-stage-special"><span>Gitlink commit</span><code>{stage.oid}</code></div>
      )}
      {stage?.kind === "symlink" && (
        <div className="ux-stage-special"><span>Symbolic link target</span><code>{stage.text || stage.oid}</code></div>
      )}
      {stage?.binary && (
        <div className="ux-stage-special"><span>Binary content</span><code>{stage.oid.slice(0, 12)}</code><small>{formatSize(stage.size)}</small></div>
      )}
      {stage?.truncated && (
        <div className="ux-stage-special"><span>Too large for inline editing</span><code>{stage.oid.slice(0, 12)}</code><small>{formatSize(stage.size)}</small></div>
      )}
      {stage?.kind === "blob" && !stage.binary && !stage.truncated && (marks
        ? <pre className="ux-merge-lines">{splitLines(stage.text).map((line, index) => <MarkedLine key={index} text={line} mark={marks[index]} />)}</pre>
        : <pre>{stage.text ?? ""}</pre>)}
    </section>
  );
}

const shortDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

function SubmoduleSideCard({ side, label, refName, info, checkedOut, recommended }: { side: Side; label: string; refName?: string | null; info: SubmoduleConflictSide | null; checkedOut: string | null; recommended: boolean }) {
  return (
    <section className={`ux-sm-side side-${side}${recommended ? " is-recommended" : ""}`}>
      <header>
        <i className="ux-side-dot" /><strong>{label}</strong><em className="ux-side-word">{SIDE_WORD[side]}</em>
        {recommended && <span className="ux-sm-badge is-good">loses nothing</span>}
        {info && checkedOut === info.oid && <span className="ux-sm-badge" title="The submodule has this commit checked out right now">checked out</span>}
      </header>
      {refName && <small className="ux-side-ref" title={refName}>{refName}</small>}
      {!info ? <p className="ux-sm-missing">Deleted on this side</p> : (
        <>
          <code className="ux-sm-hash" title={info.oid}>{info.oid.slice(0, 10)}</code>
          {info.present ? (
            <>
              <p className="ux-sm-subject" title={info.subject ?? ""}>{info.subject}</p>
              <small className="ux-sm-meta">{info.author} · {shortDate(info.date)}</small>
              {info.refs.length > 0 && (
                <div className="ux-sm-refs">
                  {info.refs.map((ref) => <span key={ref.name} className={`ux-sm-ref${ref.at ? " is-at" : ""}`} title={ref.at ? `${ref.name} points at this commit` : `${ref.name} contains this commit`}>{ref.at ? "" : "in "}{ref.name}</span>)}
                </div>
              )}
            </>
          ) : <p className="ux-sm-missing">Not in the submodule's checkout: fetch it to see what this commit is.</p>}
        </>
      )}
    </section>
  );
}

function SubmoduleConflictView({ detail, info, plan, busy, onResolve, onFetch, onSolve, onStartMerge }: {
  detail: ConflictFileDetail;
  info: SubmoduleConflictInfo;
  busy: boolean;
  onResolve: (strategy: "current" | "incoming" | "working", checkout: boolean) => void;
  onFetch: () => void;
  plan: SolvedConflict | undefined;
  onSolve: () => void;
  onStartMerge: () => void;
}) {
  const newer = info.wentBack ? null : info.relation;
  const [checkout, setCheckout] = useState(true);
  const missing = [info.current, info.incoming].some((side) => side && !side.present);
  const checkedSide = info.checkedOut === info.current?.oid ? "current" : info.checkedOut === info.incoming?.oid ? "incoming" : info.checkedOut === info.base?.oid ? "base" : null;
  const list = (side: "current" | "incoming", items: Array<{ oid: string; subject: string }>, count: number) => (
    <section className={`ux-sm-only side-${side}`}>
      <header><i className="ux-side-dot" />Only in {side === "current" ? detail.labels.current : detail.labels.incoming} <em className="ux-side-word">{SIDE_WORD[side]}</em><b>{count}</b></header>
      {items.length ? (
        <ol>
          {items.map((item) => <li key={item.oid}><code title={item.oid}>{item.oid.slice(0, 8)}</code><span title={item.subject}>{item.subject}</span></li>)}
          {count > items.length && <li className="ux-sm-more">… and {count - items.length} more</li>}
        </ol>
      ) : <p>Nothing: every commit here is also on the other side.</p>}
    </section>
  );
  return (
    <div className="ux-sm-conflict">
      <div className="ux-sm-sides">
        <SubmoduleSideCard side="base" label={detail.labels.base} info={info.base} checkedOut={info.checkedOut} recommended={false} />
        <SubmoduleSideCard side="current" label={detail.labels.current} refName={detail.labels.currentRef} info={info.current} checkedOut={info.checkedOut} recommended={newer === "current_ahead"} />
        <SubmoduleSideCard side="incoming" label={detail.labels.incoming} refName={detail.labels.incomingRef} info={info.incoming} checkedOut={info.checkedOut} recommended={newer === "incoming_ahead"} />
      </div>
      <p className={`ux-sm-suggestion is-${info.wentBack ? "unknown" : info.relation}`}><Icon name={info.wentBack || info.relation === "diverged" || info.relation === "unknown" ? "warning" : "check"} />{info.suggestion}</p>
      {(info.relation === "diverged" || info.relation === "current_ahead" || info.relation === "incoming_ahead") && (
        <div className="ux-sm-lists">
          {list("current", info.currentOnly, info.currentOnlyCount)}
          {list("incoming", info.incomingOnly, info.incomingOnlyCount)}
        </div>
      )}
      {plan && ["merge", "existing_merge", "checked_out"].includes(plan.how) && <p className="ux-sm-suggestion"><Icon name="check" />{plan.reason}</p>}
      {plan?.canStartMerge && <p className="ux-sm-suggestion is-diverged"><Icon name="warning" />{plan.reason}</p>}
      <div className="ux-sm-actions">
        {plan?.solved && ["merge", "existing_merge", "checked_out"].includes(plan.how) && <button type="button" className="ux-primary-button" disabled={busy} title="Keeps the commits of both sides. The merge stays on this computer until you push the submodule." onClick={onSolve}>{plan.how === "merge" ? "Merge both inside the submodule" : plan.how === "existing_merge" ? "Use the merge that is already there" : "Record the merge it has checked out"}</button>}
        {plan?.canStartMerge && <button type="button" className="ux-primary-button" disabled={busy} title="Merges the two commits in the submodule and leaves the conflicting files there for you" onClick={onStartMerge}>Start the merge inside the submodule</button>}
        <button type="button" className={`ux-button side-${"current"}${newer === "current_ahead" ? " is-recommended" : ""}`} disabled={busy || !detail.current} onClick={() => onResolve("current", checkout)}>
          <i className="ux-side-dot" />Use yours{info.current ? ` · ${info.current.oid.slice(0, 8)}` : ""}
        </button>
        <button type="button" className={`ux-button side-incoming${newer === "incoming_ahead" ? " is-recommended" : ""}`} disabled={busy || !detail.incoming} onClick={() => onResolve("incoming", checkout)}>
          <i className="ux-side-dot" />Use theirs{info.incoming ? ` · ${info.incoming.oid.slice(0, 8)}` : ""}
        </button>
        <button type="button" className="ux-button" disabled={busy || !info.checkedOut} title="Record the commit the submodule has checked out now (after merging inside it, for example)" onClick={() => onResolve("working", false)}>
          Use checked-out{info.checkedOut ? ` · ${info.checkedOut.slice(0, 8)}` : ""}{checkedSide ? ` (${SIDE_WORD[checkedSide]})` : ""}
        </button>
        {missing && <button type="button" className="ux-button" disabled={busy} onClick={onFetch}>Fetch in submodule</button>}
        <label className="ux-sm-check"><input type="checkbox" checked={checkout} onChange={(event) => setCheckout(event.target.checked)} /> Also check the chosen commit out in the submodule</label>
      </div>
    </div>
  );
}

export function ConflictCenter({ repositoryPath, operation, onRepositoryChanged }: Props) {
  const [conflicts, setConflicts] = useState<ConflictFileSummary[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConflictFileDetail | null>(null);
  const [mergedText, setMergedText] = useState("");
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<SolvedConflict[]>([]);

  const loadConflicts = useCallback(async (preferred?: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.conflicts(repositoryPath);
      setConflicts(next);
      // Comes later: with nested submodules it takes a moment to work out.
      if (next.length) void api.conflictPlan(repositoryPath).then(setPlan).catch(() => setPlan([])); else setPlan([]);
      setSelectedPath((current) => {
        if (preferred && next.some((item) => item.path === preferred)) return preferred;
        if (current && next.some((item) => item.path === current)) return current;
        return next[0]?.path ?? null;
      });
      if (!next.length) setDetail(null);
      return next;
    } catch (reason) {
      setError(String(reason));
      return [];
    } finally {
      setLoading(false);
    }
  }, [repositoryPath]);

  useEffect(() => { void loadConflicts(); }, [loadConflicts]);

  useEffect(() => {
    if (!selectedPath) { setDetail(null); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.conflictDetail(repositoryPath, selectedPath)
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        setMergedText(next.workingText ?? next.current?.text ?? next.incoming?.text ?? "");
      })
      .catch((reason) => { if (!cancelled) setError(String(reason)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [repositoryPath, selectedPath]);

  const markerBlocks = useMemo(() => parseConflictBlocks(mergedText), [mergedText]);
  const backdropRef = useRef<HTMLPreElement>(null);
  // The conflict whose lines are being picked one by one. Once it is resolved
  // the next one takes its place in the list, so the picker moves on to it.
  const [picking, setPicking] = useState<number | null>(null);
  useEffect(() => setPicking(null), [repositoryPath, selectedPath]);
  const [resultView, setResultView] = useState<"edit" | "preview">(() => (localStorage.getItem("chrono.merge.view") === "preview" ? "preview" : "edit"));
  const chooseResultView = (view: "edit" | "preview") => { setResultView(view); localStorage.setItem("chrono.merge.view", view); };
  // What each side changed against the base (issue #20).
  const sides = useMemo(() => {
    const text = (stage: ConflictStage | null) => (stage?.kind === "blob" && !stage.binary && !stage.truncated ? splitLines(stage.text) : null);
    const base = text(detail?.base ?? null) ?? [];
    const current = text(detail?.current ?? null);
    const incoming = text(detail?.incoming ?? null);
    if (!current && !incoming) return null;
    const currentMarks = current ? sideMarks(base, current) : undefined;
    const incomingMarks = incoming ? sideMarks(base, incoming) : undefined;
    return {
      base, current: current ?? [], incoming: incoming ?? [],
      baseMarks: baseMarks(base, current ?? [], incoming ?? []),
      currentMarks, incomingMarks,
      currentChanged: currentMarks?.filter((mark) => mark.kind !== "same").length ?? 0,
      incomingChanged: incomingMarks?.filter((mark) => mark.kind !== "same").length ?? 0,
    };
  }, [detail]);
  // Where every line of the result comes from.
  const resultLines = useMemo(() => splitLines(mergedText), [mergedText]);
  const regions = useMemo(() => (resultView === "edit" ? markerRegions(resultLines) : []), [resultLines, resultView]);
  const origins = useMemo(() => (sides && resultView === "preview" ? resultOrigins(sides.base, sides.current, sides.incoming, resultLines) : null), [sides, resultLines, resultView]);
  const originCounts = useMemo(() => {
    const counts = new Map<Origin, number>();
    for (const origin of origins ?? []) if (origin !== "marker") counts.set(origin, (counts.get(origin) ?? 0) + 1);
    return counts;
  }, [origins]);
  const selectedSummary = conflicts.find((item) => item.path === selectedPath) ?? null;
  const textEditable = Boolean(detail)
    && !detail!.workingBinary
    && !detail!.workingTruncated
    && [detail!.base, detail!.current, detail!.incoming].filter(Boolean).every((stage) => stage!.kind === "blob" && !stage!.binary && !stage!.truncated);

  const applyBlock = (index: number, choice: ConflictBlockChoice | { text: string }) => {
    setMergedText((current) => replaceConflictBlock(current, index, choice));
  };

  const resolve = async (request: ConflictResolutionRequest, label: string, checkoutSubmodule = false) => {
    if (!selectedPath || pending) return;
    setPending(label);
    setError(null);
    try {
      const result = await api.resolveConflict(repositoryPath, request);
      if (checkoutSubmodule) {
        const [outcome] = await api.submoduleBulk(repositoryPath, "update", [request.file]);
        if (outcome && outcome.status === "failed") setError(`Recorded, but the submodule was not checked out: ${outcome.message}`);
      }
      await loadConflicts(result.nextPath);
      await onRepositoryChanged();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(null);
    }
  };

  const solvable = plan.filter((item) => item.solved && conflicts.some((conflict) => conflict.path === item.path));
  const selectedPlan = plan.find((item) => item.path === selectedPath);
  const solve = async (files: string[]) => {
    if (pending) return;
    setPending("solve");
    setError(null);
    try {
      const results = await api.solveConflicts(repositoryPath, files);
      const left = results.filter((item) => !item.solved);
      if (results.length > left.length) pushToast(`${results.length - left.length} conflict${results.length - left.length === 1 ? "" : "s"} solved and staged`, "success");
      await loadConflicts(selectedPath);
      if (left.length) setError(left.map((item) => `${item.path}: ${item.reason}`).join(" "));
      await onRepositoryChanged();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(null);
    }
  };
  const startMerge = async (file: string) => {
    if (pending) return;
    setPending("start-merge");
    setError(null);
    try {
      pushToast(await api.startSubmoduleMerge(repositoryPath, file), "info", 15000);
      await loadConflicts(file);
      await onRepositoryChanged();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(null);
    }
  };

  const selectedCanEdit = textEditable && detail !== null;
  const pickIndex = picking !== null && selectedCanEdit && markerBlocks.length ? Math.min(picking, markerBlocks.length - 1) : null;
  const hasCurrent = Boolean(detail?.current);
  const hasIncoming = Boolean(detail?.incoming);
  const fetchSubmodule = async () => {
    if (!detail || pending) return;
    setPending("fetch");
    setError(null);
    try {
      const [outcome] = await api.submoduleBulk(repositoryPath, "fetch", [detail.path]);
      if (outcome?.status === "failed") setError(outcome.message);
      setDetail(await api.conflictDetail(repositoryPath, detail.path));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(null);
    }
  };

  if (error && !conflicts.length && !loading) {
    return (
      <div className="ux-conflict-center ux-conflicts-done is-error">
        <Icon name="warning" />
        <h2>Conflict Center unavailable</h2>
        <p>{error}</p>
      </div>
    );
  }

  if (!conflicts.length && !loading) {
    return (
      <div className="ux-conflict-center ux-conflicts-done">
        <Icon name="check" />
        <h2>All conflicts resolved</h2>
        <p>The index no longer contains unmerged entries. {operation ? "Use Continue in the operation banner to resume Git." : "You can return to Changes or History."}</p>
      </div>
    );
  }

  return (
    <div className="ux-conflict-center">
      <aside className="ux-conflict-files" aria-label="Unresolved files">
        <header>
          <div><span className="ux-eyebrow">Conflict Center</span><strong>{conflicts.length} unresolved</strong></div>
          <button className="ux-icon-button" onClick={() => void loadConflicts(selectedPath)} title="Refresh conflicts" aria-label="Refresh conflicts"><Icon name="refresh" /></button>
        </header>
        {solvable.length > 0 && (
          <div className="ux-conflict-solve">
            <button type="button" className="ux-primary-button compact" disabled={pending !== null} title={solvable.map((item) => `${item.path}: ${item.reason}`).join("\n")} onClick={() => void solve(solvable.map((item) => item.path))}>{pending === "solve" ? "Solving…" : `Solve ${solvable.length} for me`}</button>
            <small>Only conflicts with one answer that keeps both sides' work.</small>
          </div>
        )}
        <div className="ux-conflict-file-list">
          {conflicts.map((conflict) => (
            <button
              key={conflict.path}
              className={conflict.path === selectedPath ? "is-active" : ""}
              onClick={() => setSelectedPath(conflict.path)}
              title={conflict.path}
            >
              <Icon name={conflict.special ? "submodule" : conflict.binary ? "file" : "warning"} />
              <span><strong>{conflict.path.split(/[\\/]/).pop()}</strong><small>{conflict.path}</small></span>
              <em>{conflict.special ? "Special" : conflict.binary ? "Binary" : kindLabels[conflict.kind]}</em>
            </button>
          ))}
        </div>
      </aside>

      <main className="ux-conflict-workspace">
        <header className="ux-conflict-toolbar">
          <div>
            <span className="ux-eyebrow">Three-way resolution</span>
            <h2 title={selectedPath || undefined}>{selectedPath || "Select a conflict"}</h2>
            {selectedSummary && <small>{kindLabels[selectedSummary.kind]}{selectedSummary.tooLarge ? " · large file" : ""}</small>}
          </div>
          <div className="ux-conflict-toolbar-actions">
            <button
              className="ux-button side-current"
              disabled={!detail || pending !== null}
              title={detail?.labels.currentRef ?? undefined}
              onClick={() => void resolve({ file: detail!.path, strategy: "current" }, hasCurrent ? "current" : "delete-current")}
            >
              <i className="ux-side-dot" />{hasCurrent ? `Use ${detail?.labels.current || "current"}` : `Accept deletion (${detail?.labels.current || "current"})`}
            </button>
            <button
              className="ux-button side-incoming"
              disabled={!detail || pending !== null}
              title={detail?.labels.incomingRef ?? undefined}
              onClick={() => void resolve({ file: detail!.path, strategy: "incoming" }, hasIncoming ? "incoming" : "delete-incoming")}
            >
              <i className="ux-side-dot" />{hasIncoming ? `Use ${detail?.labels.incoming || "incoming"}` : `Accept deletion (${detail?.labels.incoming || "incoming"})`}
            </button>
          </div>
        </header>

        {error && <div className="ux-inline-error" role="alert"><Icon name="warning" /><span>{error}</span></div>}

        {detail ? (
          <>
            {detail.submodule ? (
              <SubmoduleConflictView
                detail={detail}
                info={detail.submodule}
                busy={pending !== null}
                onResolve={(strategy, checkout) => void resolve({ file: detail.path, strategy }, strategy, checkout)}
                onFetch={() => void fetchSubmodule()}
                plan={selectedPlan}
                onSolve={() => void solve([detail.path])}
                onStartMerge={() => void startMerge(detail.path)}
              />
            ) : (
              <div className="ux-conflict-stages">
                <StagePreview side="base" label={detail.labels.base} stage={detail.base} marks={sides?.baseMarks} />
                <StagePreview side="current" label={detail.labels.current} refName={detail.labels.currentRef} stage={detail.current} marks={sides?.currentMarks} changed={sides?.currentChanged} />
                <StagePreview side="incoming" label={detail.labels.incoming} refName={detail.labels.incomingRef} stage={detail.incoming} marks={sides?.incomingMarks} changed={sides?.incomingChanged} />
              </div>
            )}

            {!detail.submodule && <section className="ux-merge-result">
              <header>
                <div>
                  <strong>Merged result</strong>
                  <span>{selectedCanEdit ? markerBlocks.length ? `${markerBlocks.length} unresolved block${markerBlocks.length === 1 ? "" : "s"}` : "Ready to stage" : "Side selection only for this conflict type"}</span>
                </div>
                <div>
                  {selectedCanEdit && sides && (
                    <span className="gk-seg ux-merge-view-toggle" role="tablist" aria-label="Merged result view">
                      <button type="button" role="tab" aria-selected={resultView === "edit"} className={resultView === "edit" ? "is-active" : ""} onClick={() => chooseResultView("edit")}>Edit</button>
                      <button type="button" role="tab" aria-selected={resultView === "preview"} className={resultView === "preview" ? "is-active" : ""} onClick={() => chooseResultView("preview")} title="Every line of the result, coloured by where it comes from">Preview</button>
                    </span>
                  )}
                  {selectedCanEdit && <button className="ux-button" disabled={pending !== null} onClick={() => setMergedText(detail.workingText ?? detail.current?.text ?? detail.incoming?.text ?? "")}>Reset working copy</button>}
                  {selectedCanEdit && (
                    <button
                      className="ux-primary-button compact"
                      disabled={pending !== null || markerBlocks.length > 0}
                      title={markerBlocks.length ? "Resolve all conflict blocks before staging" : "Write this result and stage the file"}
                      onClick={() => void resolve({ file: detail.path, strategy: "merged", content: mergedText }, "merged")}
                    >
                      {pending === "merged" ? "Saving…" : "Save, stage & next"}
                    </button>
                  )}
                </div>
              </header>

              {selectedCanEdit && markerBlocks.length > 0 && (
                <div className="ux-conflict-block-list" aria-label="Conflict blocks">
                  {markerBlocks.map((_, index) => (
                    <div key={`${detail.path}-block-${index}`} className={pickIndex === index ? "is-picking" : undefined}>
                      <strong>Conflict {index + 1}</strong>
                      <button className="side-current" onClick={() => applyBlock(index, "current")}><i className="ux-side-dot" />Use {detail.labels.current}</button>
                      <button className="side-incoming" onClick={() => applyBlock(index, "incoming")}><i className="ux-side-dot" />Use {detail.labels.incoming}</button>
                      <button onClick={() => applyBlock(index, "bothCurrent")}>Both · current first</button>
                      <button onClick={() => applyBlock(index, "bothIncoming")}>Both · incoming first</button>
                      <button aria-pressed={pickIndex === index} title="Choose single lines from either side" onClick={() => setPicking(pickIndex === index ? null : index)}>Pick lines…</button>
                    </div>
                  ))}
                </div>
              )}

              {pickIndex !== null && (
                <ConflictLinePicker
                  key={JSON.stringify([detail.path, markerBlocks.length, pickIndex, markerBlocks[pickIndex].current, markerBlocks[pickIndex].incoming])}
                  title={`Conflict ${pickIndex + 1}`}
                  current={markerBlocks[pickIndex].current}
                  incoming={markerBlocks[pickIndex].incoming}
                  labels={detail.labels}
                  onApply={(text) => { applyBlock(pickIndex, { text }); setPicking(markerBlocks.length > 1 ? pickIndex : null); }}
                  onClose={() => setPicking(null)}
                />
              )}
              {pickIndex === null && selectedCanEdit && resultView === "preview" && origins && (
                <div className="ux-merge-preview" aria-label={`What ${detail.path} becomes`}>
                  <div className="ux-merge-legend">
                    {(["current", "incoming", "both", "base", "edited", "conflict"] as Origin[]).map((origin) => (
                      <span key={origin} className={`is-${origin}`}><i />{origin === "current" ? detail.labels.current || "yours" : origin === "incoming" ? detail.labels.incoming || "theirs" : ORIGIN_LABEL[origin]} <b>{originCounts.get(origin) ?? 0}</b></span>
                    ))}
                  </div>
                  <pre className="ux-merge-lines ux-merge-result-lines">
                    {resultLines.map((line, index) => (
                      <div key={index} className={`ux-merge-line origin-${origins[index]}`} title={ORIGIN_LABEL[origins[index]]}>
                        <span className="ux-merge-no">{index + 1}</span>{line || " "}
                      </div>
                    ))}
                  </pre>
                </div>
              )}
              {pickIndex !== null || (selectedCanEdit && resultView === "preview" && origins) ? null : selectedCanEdit ? (
                <div className="ux-merge-editor">
                <pre className="ux-merge-backdrop" aria-hidden="true" ref={backdropRef}>
                  {resultLines.map((line, index) => { const region = regions[index]; return <div key={index} className={region ? (region === "marker" ? "is-marker" : `side-${region}`) : undefined}>{line || " "}</div>; })}
                </pre>
                <textarea
                  onScroll={(event) => { if (backdropRef.current) { backdropRef.current.scrollTop = event.currentTarget.scrollTop; backdropRef.current.scrollLeft = event.currentTarget.scrollLeft; } }}
                  aria-label={`Merged result for ${detail.path}`}
                  value={mergedText}
                  spellCheck={false}
                  onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setMergedText(event.target.value)}
                  onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && markerBlocks.length === 0 && pending === null) {
                      event.preventDefault();
                      void resolve({ file: detail.path, strategy: "merged", content: mergedText }, "merged");
                    }
                  }}
                />
                </div>
              ) : detail.submodule ? null : (
                <div className="ux-merge-special">
                  <Icon name={detail.current?.kind === "gitlink" || detail.incoming?.kind === "gitlink" ? "submodule" : "file"} />
                  <strong>{detail.workingBinary ? "Binary conflict" : detail.workingTruncated ? "Large file conflict" : "Special Git object conflict"}</strong>
                  <span>Inline text editing is intentionally disabled. Choose the correct side above, or stage a working copy you resolved with an external tool.</span>
                  <button className="ux-button" disabled={pending !== null} onClick={() => void resolve({ file: detail.path, strategy: "working" }, "working")}>Stage working copy & next</button>
                </div>
              )}
            </section>}
          </>
        ) : (
          <div className="ux-empty-state large"><Icon name="warning" /><strong>{loading ? "Loading conflict…" : "Select a conflict"}</strong></div>
        )}
      </main>
    </div>
  );
}
