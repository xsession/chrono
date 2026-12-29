import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, MouseEvent as ReactMouseEvent, Ref } from "react";
import type {
  ConflictFileDetail,
  ConflictHistory,
  ConflictSuggestion,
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
import { MergeSideBySide } from "./MergeSideBySide";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { askConfirm } from "./DialogHost";
import { baseMarks, conflictPlaces, emptyHistory, recordChange, resultOrigins, sideMarks, splitLines, stepHistory, type LineMark, type LineRange, type Origin } from "../mergeView";

type Props = {
  repositoryPath: string;
  operation: RepositoryOperationKind | null;
  /** Changes when the set of conflicted files does (a file resolved in a terminal or an editor). */
  conflictKey?: string;
  canContinue?: boolean;
  onContinue?: () => Promise<unknown>;
  onRepositoryChanged: () => Promise<void>;
};

// Edits not staged yet, per file, kept while the app runs: looking at another
// file (or another view) and coming back must not lose them. `from` is the
// file as it was on disk; when that changed, the edits no longer apply.
const drafts = new Map<string, { from: string; text: string }>();
const draftKey = (repository: string, file: string) => `${repository}\0${file}`;
const startText = (detail: ConflictFileDetail) => detail.workingText ?? detail.current?.text ?? detail.incoming?.text ?? "";
const OPERATION_WORD: Record<string, string> = { merge: "merge", rebase: "rebase", cherryPick: "cherry-pick", revert: "revert" };
const stored = (key: string, fallback: boolean) => { const value = localStorage.getItem(key); return value === null ? fallback : value === "1"; };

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
function MarkedLine({ text, mark, focus }: { text: string; mark: LineMark | undefined; focus?: "in" | "gap" }) {
  const span = mark?.span;
  return (
    <div className={`ux-merge-line is-${mark?.kind ?? "same"}${mark?.by ? ` by-${mark.by}` : ""}${focus ? ` is-focus-${focus}` : ""}`}>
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

/** `focus` is the conflict being worked on: its lines here, or the place it would be when this side has none. */
function StagePreview({ side, label, refName, stage, marks, changed, focus, paneRef, onScroll }: { side: Side; label: string; refName?: string | null; stage: ConflictStage | null; marks?: LineMark[]; changed?: number; focus?: LineRange | null; paneRef?: Ref<HTMLPreElement>; onScroll?: () => void }) {
  const focusOf = (index: number) => (!focus ? undefined : focus.to > focus.from ? (index >= focus.from && index < focus.to ? "in" as const : undefined) : index === focus.from ? "gap" as const : undefined);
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
        ? <pre className="ux-merge-lines" ref={paneRef} onScroll={onScroll}>{splitLines(stage.text).map((line, index) => <MarkedLine key={index} text={line} mark={marks[index]} focus={focusOf(index)} />)}</pre>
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

export function ConflictCenter({ repositoryPath, operation, conflictKey, canContinue, onContinue, onRepositoryChanged }: Props) {
  const [conflicts, setConflicts] = useState<ConflictFileSummary[]>([]);
  const [resolved, setResolved] = useState<string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConflictFileDetail | null>(null);
  const [mergedText, setMergedText] = useState("");
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<SolvedConflict[]>([]);
  const [why, setWhy] = useState<ConflictHistory | null>(null);
  const [whyOpen, setWhyOpen] = useState(() => stored("chrono.merge.why", false));
  const [showSides, setShowSides] = useState(() => stored("chrono.merge.sides", true));
  const [syncScroll, setSyncScroll] = useState(() => stored("chrono.merge.syncScroll", true));
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  // Side by side (yours | result | theirs, linked) or stacked (the three versions above the result).
  const [layout, setLayout] = useState<"sbs" | "stacked">(() => (localStorage.getItem("chrono.merge.layout") === "stacked" ? "stacked" : "sbs"));
  const chooseLayout = (next: "sbs" | "stacked") => { setLayout(next); localStorage.setItem("chrono.merge.layout", next); setJump((value) => value + 1); };
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 900px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 900px)");
    const changed = () => setNarrow(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  const sideBySide = layout === "sbs" && !narrow;
  // What the AI assistant suggested for a conflict, by the conflict's text.
  const [suggestions, setSuggestions] = useState<Record<string, { state: "asking" } | { state: "error"; message: string } | { state: "ready"; suggestion: ConflictSuggestion }>>({});
  // The file as it is on disk now, when that is no longer what the edits here started from.
  const [onDisk, setOnDisk] = useState<ConflictFileDetail | null>(null);
  const [reload, setReload] = useState(0);
  const remember = (key: string, value: boolean, set: (value: boolean) => void) => { set(value); localStorage.setItem(key, value ? "1" : "0"); };

  const loadConflicts = useCallback(async (preferred?: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.conflicts(repositoryPath);
      setConflicts(next);
      void api.resolvedConflicts(repositoryPath).then(setResolved).catch(() => setResolved([]));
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

  // Also when a file was resolved somewhere else (a terminal, an editor).
  useEffect(() => { void loadConflicts(); }, [loadConflicts, conflictKey]);

  const history = useRef(emptyHistory());
  // The conflict being worked on, and a counter that asks the panes to show it.
  const [active, setActive] = useState(0);
  const [jump, setJump] = useState(0);
  const showFile = (next: ConflictFileDetail) => {
    const key = draftKey(repositoryPath, next.path);
    const from = startText(next);
    const draft = drafts.get(key);
    if (draft && draft.from !== from) drafts.delete(key);
    setDetail(next);
    setOnDisk(null);
    setMergedText(draft && draft.from === from ? draft.text : from);
    history.current = emptyHistory();
    setActive(0);
    setJump((value) => value + 1);
  };

  useEffect(() => {
    if (!selectedPath) { setDetail(null); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.conflictDetail(repositoryPath, selectedPath)
      .then((next) => { if (!cancelled) showFile(next); })
      .catch((reason) => { if (!cancelled) setError(String(reason)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [repositoryPath, selectedPath, reload]);

  useEffect(() => {
    setWhy(null);
    if (!selectedPath) return;
    let cancelled = false;
    api.conflictHistory(repositoryPath, selectedPath).then((next) => { if (!cancelled) setWhy(next); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [repositoryPath, selectedPath]);

  const dirty = detail !== null && mergedText !== startText(detail);
  useEffect(() => {
    if (!detail) return;
    const key = draftKey(repositoryPath, detail.path);
    if (mergedText !== startText(detail)) drafts.set(key, { from: startText(detail), text: mergedText }); else drafts.delete(key);
  }, [detail, mergedText, repositoryPath]);

  // Coming back from an editor: show what the file is now. Edits made here are
  // never replaced without asking.
  useEffect(() => {
    const check = () => {
      if (!detail || pending) return;
      const file = detail.path;
      api.conflictDetail(repositoryPath, file).then((next) => {
        if (next.path !== file || startText(next) === startText(detail)) return;
        if (drafts.has(draftKey(repositoryPath, file))) setOnDisk(next); else showFile(next);
      }).catch(() => undefined);
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  });

  const markerBlocks = useMemo(() => parseConflictBlocks(mergedText), [mergedText]);
  const backdropRef = useRef<HTMLPreElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLPreElement>(null);
  // Picking single lines of the conflict being worked on. Once it is resolved
  // the next one takes its place, so the picker moves on to it.
  const [picking, setPicking] = useState(false);
  useEffect(() => setPicking(false), [repositoryPath, selectedPath]);
  const [resultView, setResultView] = useState<"edit" | "preview">(() => (localStorage.getItem("chrono.merge.view") === "preview" ? "preview" : "edit"));
  const chooseResultView = (view: "edit" | "preview") => { setResultView(view); localStorage.setItem("chrono.merge.view", view); setJump((value) => value + 1); };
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
  const regions = useMemo(() => (sideBySide || resultView === "edit" ? markerRegions(resultLines) : []), [resultLines, resultView, sideBySide]);
  const origins = useMemo(() => (sides && !sideBySide && resultView === "preview" ? resultOrigins(sides.base, sides.current, sides.incoming, resultLines) : null), [sides, resultLines, resultView]);
  const originCounts = useMemo(() => {
    const counts = new Map<Origin, number>();
    for (const origin of origins ?? []) if (origin !== "marker") counts.set(origin, (counts.get(origin) ?? 0) + 1);
    return counts;
  }, [origins]);
  // Each conflict's lines in the result and in the three versions.
  const places = useMemo(() => (sides && markerBlocks.length ? conflictPlaces(sides.base, sides.current, sides.incoming, resultLines) : []), [sides, resultLines, markerBlocks.length]);
  const selectedSummary = conflicts.find((item) => item.path === selectedPath) ?? null;
  const textEditable = Boolean(detail)
    && !detail!.workingBinary
    && !detail!.workingTruncated
    && [detail!.base, detail!.current, detail!.incoming].filter(Boolean).every((stage) => stage!.kind === "blob" && !stage!.binary && !stage!.truncated);
  const selectedCanEdit = textEditable && detail !== null;
  const activeIndex = selectedCanEdit && markerBlocks.length ? Math.min(active, markerBlocks.length - 1) : -1;
  const place = activeIndex >= 0 ? places[activeIndex] ?? null : null;
  const pickIndex = picking && activeIndex >= 0 ? activeIndex : null;

  const changeText = (next: string, typing = false) => {
    if (next === mergedText) return;
    recordChange(history.current, mergedText, typing, Date.now());
    setMergedText(next);
  };
  const step = (direction: "undo" | "redo") => {
    const text = stepHistory(history.current, mergedText, direction);
    if (text === null) return;
    setMergedText(text);
    setJump((value) => value + 1);
  };
  const applyBlock = (index: number, choice: ConflictBlockChoice | { text: string }) => {
    changeText(replaceConflictBlock(mergedText, index, choice));
    setJump((value) => value + 1);
  };
  const applyRest = (choice: ConflictBlockChoice) => {
    let text = mergedText;
    for (let guard = parseConflictBlocks(text).length; guard > 0 && parseConflictBlocks(text).length; guard--) text = replaceConflictBlock(text, 0, choice);
    changeText(text);
  };
  const activeBlock = activeIndex >= 0 ? markerBlocks[activeIndex] : null;
  const suggestionKey = activeBlock && detail ? `${detail.path}\0${activeBlock.current}\0${activeBlock.incoming}` : null;
  const suggested = suggestionKey ? suggestions[suggestionKey] : undefined;
  const suggest = () => {
    if (!detail || !activeBlock || !suggestionKey || suggested?.state === "asking") return;
    const key = suggestionKey;
    const set = (value: (typeof suggestions)[string] | null) => setSuggestions((all) => { const next = { ...all }; if (value) next[key] = value; else delete next[key]; return next; });
    set({ state: "asking" });
    const lines = (from: number, to: number) => resultLines.slice(Math.max(0, from), Math.max(0, to)).join("\n");
    api.suggestConflict(repositoryPath, detail.path, {
      current: activeBlock.current,
      incoming: activeBlock.incoming,
      base: place && sides && detail.base ? sides.base.slice(place.base.from, place.base.to).map((line) => `${line}\n`).join("") : null,
      before: place ? lines(place.result.from - 12, place.result.from) : "",
      after: place ? lines(place.result.to, place.result.to + 12) : "",
      currentLabel: detail.labels.current,
      incomingLabel: detail.labels.incoming,
    }).then((suggestion) => set({ state: "ready", suggestion })).catch((reason) => set({ state: "error", message: String(reason).replace(/^Error: /, "") }));
  };
  const dismissSuggestion = () => { if (suggestionKey) setSuggestions((all) => { const next = { ...all }; delete next[suggestionKey]; return next; }); };
  const go = (offset: number) => {
    if (!markerBlocks.length) return;
    setActive((Math.max(activeIndex, 0) + offset + markerBlocks.length) % markerBlocks.length);
    setJump((value) => value + 1);
  };

  // The three versions scroll together, so the same code stays side by side.
  const panes = useRef<Record<Side, HTMLPreElement | null>>({ base: null, current: null, incoming: null });
  const scrolled = useRef(new WeakMap<HTMLElement, { top: number; left: number }>());
  const noteScroll = (pane: HTMLElement) => scrolled.current.set(pane, { top: pane.scrollTop, left: pane.scrollLeft });
  const paneScrolled = (side: Side) => {
    const source = panes.current[side];
    if (!source) return;
    const before = scrolled.current.get(source) ?? { top: 0, left: 0 };
    const down = source.scrollTop - before.top;
    const right = source.scrollLeft - before.left;
    noteScroll(source);
    if (!syncScroll || (!down && !right)) return;
    for (const other of Object.values(panes.current)) {
      if (!other || other === source) continue;
      other.scrollTop += down;
      other.scrollLeft += right;
      noteScroll(other);
    }
  };
  // Puts line `index` of a pane a few lines below its top edge.
  const showLine = (pane: HTMLElement | null, index: number) => {
    const line = pane?.children[Math.min(Math.max(index, 0), (pane?.children.length ?? 1) - 1)] as HTMLElement | undefined;
    if (!pane || !line) return;
    const box = line.getBoundingClientRect();
    pane.scrollTop = Math.max(0, pane.scrollTop + box.top - pane.getBoundingClientRect().top - 3 * (box.height || 16));
    noteScroll(pane);
  };
  useEffect(() => {
    if (!place) return;
    showLine(panes.current.base, place.base.from);
    showLine(panes.current.current, place.current.from);
    showLine(panes.current.incoming, place.incoming.from);
  }, [jump, activeIndex, showSides]);
  useEffect(() => {
    if (!place) return;
    const editor = textareaRef.current;
    if (editor && !sideBySide) { // side by side levels its own panes
      const height = Number.parseFloat(getComputedStyle(editor).lineHeight) || 15;
      editor.scrollTop = Math.max(0, (place.result.from - 3) * height);
    }
    showLine(previewRef.current, place.result.from);
  }, [jump]);
  // The conflict the caret is in becomes the one being worked on.
  const followCaret = () => {
    const at = textareaRef.current?.selectionStart;
    if (at === undefined) return;
    const index = markerBlocks.findIndex((block) => at >= block.start && at <= block.end);
    if (index >= 0 && index !== activeIndex) setActive(index);
  };

  const resolve = async (request: ConflictResolutionRequest, label: string, checkoutSubmodule = false) => {
    if (pending) return;
    setPending(label);
    setError(null);
    try {
      const result = await api.resolveConflict(repositoryPath, request);
      drafts.delete(draftKey(repositoryPath, request.file));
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
  const save = () => {
    if (!detail || !selectedCanEdit || markerBlocks.length || pending) return;
    void resolve({ file: detail.path, strategy: "merged", content: mergedText }, "merged");
  };

  /** Brings a conflict back with Git's markers: a resolved file, or this one from the start. */
  const reopen = async (file: string) => {
    if (pending) return;
    if (drafts.has(draftKey(repositoryPath, file)) && !(await askConfirm("Start over", `Your edits to ${file} that are not staged yet will be thrown away, and the file gets Git's conflict markers back.`, { confirm: "Start over", danger: true }))) return;
    setPending("reopen");
    setError(null);
    try {
      await api.reopenConflict(repositoryPath, file);
      drafts.delete(draftKey(repositoryPath, file));
      await loadConflicts(file);
      setReload((value) => value + 1);
      await onRepositoryChanged();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(null);
    }
  };
  /** One whole side for a file. It can be taken back from the Resolved list. */
  const takeSide = async (file: string, side: "current" | "incoming") => {
    if (pending) return;
    const word = side === "current" ? "yours" : "theirs";
    if (drafts.has(draftKey(repositoryPath, file)) && !(await askConfirm(`Use ${word} for the whole file`, `Your edits to ${file} that are not staged yet will be thrown away.`, { confirm: `Use ${word}`, danger: true }))) return;
    await resolve({ file, strategy: side }, side);
    pushToast(`${file}: ${word} staged for the whole file`, "success", 9000, { label: "Reopen", run: () => void reopen(file) });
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

  // Keys for the whole center: moving between conflicts and choosing a side
  // work wherever the focus is, except in another text field or a dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!selectedCanEdit || !detail || detail.submodule || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && target !== textareaRef.current && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
      if (document.querySelector("[aria-modal=true]")) return;
      const command = event.ctrlKey || event.metaKey;
      const done = () => { event.preventDefault(); event.stopPropagation(); };
      if (command && event.key === "Enter") { if (!picking) { done(); save(); } return; }
      if (command && !event.altKey && event.key.toLowerCase() === "z") { done(); step(event.shiftKey ? "redo" : "undo"); return; }
      if (command && !event.altKey && event.key.toLowerCase() === "y") { done(); step("redo"); return; }
      if (event.key === "F8") { done(); go(event.shiftKey ? -1 : 1); return; }
      if (!event.altKey || command) return;
      if (event.key === "ArrowDown") { done(); go(1); }
      else if (event.key === "ArrowUp") { done(); go(-1); }
      else if (activeIndex >= 0 && !picking && ["1", "2", "3"].includes(event.key)) { done(); applyBlock(activeIndex, event.key === "1" ? "current" : event.key === "2" ? "incoming" : "bothCurrent"); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const total = conflicts.length + resolved.length;
  const fileMenu = (event: ReactMouseEvent, file: string, isResolved: boolean) => {
    event.preventDefault();
    const summary = conflicts.find((item) => item.path === file);
    setMenu({ x: event.clientX, y: event.clientY, items: isResolved ? [
      { id: "reopen", label: "Reopen the conflict", icon: "refresh", onSelect: () => reopen(file) },
      { kind: "separator", id: "s1" },
      { id: "copy", label: "Copy path", onSelect: () => void navigator.clipboard?.writeText(file) },
    ] : [
      { id: "current", label: summary?.hasCurrent === false ? "Accept the deletion (yours)" : "Use yours for the whole file", onSelect: () => takeSide(file, "current") },
      { id: "incoming", label: summary?.hasIncoming === false ? "Accept the deletion (theirs)" : "Use theirs for the whole file", onSelect: () => takeSide(file, "incoming") },
      { kind: "separator", id: "s1" },
      { id: "restart", label: "Start over with Git's markers", icon: "refresh", onSelect: () => reopen(file) },
      { id: "copy", label: "Copy path", onSelect: () => void navigator.clipboard?.writeText(file) },
    ] });
  };
  const resolvedList = resolved.length > 0 && (
    <div className="ux-conflict-resolved" aria-label="Resolved files">
      <header>Resolved <b>{resolved.length}</b></header>
      {resolved.map((file) => (
        <div key={file} title={file} onContextMenu={(event) => fileMenu(event, file, true)}>
          <Icon name="check" />
          <span><strong>{file.split(/[\\/]/).pop()}</strong><small>{file}</small></span>
          <button type="button" disabled={pending !== null} title="Brings the conflict back with Git's markers, to resolve it again" onClick={() => void reopen(file)}>Reopen</button>
        </div>
      ))}
    </div>
  );
  const contextMenu = menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} ariaLabel="Conflict file" />;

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
    const word = operation ? OPERATION_WORD[operation] ?? "operation" : null;
    return (
      <div className="ux-conflict-center ux-conflicts-done">
        <Icon name="check" />
        <h2>All conflicts resolved</h2>
        <p>{word ? `Nothing is left in conflict. Look over the result in Changes if you like, then continue the ${word}.` : "The index no longer contains unmerged entries. You can return to Changes or History."}</p>
        {word && onContinue && <button type="button" className="ux-primary-button" disabled={pending !== null || canContinue === false} onClick={() => { setPending("continue"); void onContinue().finally(() => setPending(null)); }}>{pending === "continue" ? "Continuing…" : `Continue the ${word}`}</button>}
        {resolvedList}
        {contextMenu}
      </div>
    );
  }

  const sideSize = (text: string) => { const count = splitLines(text).length; return `${count} line${count === 1 ? "" : "s"}`; };
  const whyCount = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;
  const whyList = (side: "current" | "incoming", commits: ConflictHistory["current"], count: number) => (
    <section className={`side-${side}`}>
      <header><i className="ux-side-dot" />{side === "current" ? detail?.labels.current : detail?.labels.incoming} <em className="ux-side-word">{SIDE_WORD[side]}</em><b>{count}</b></header>
      {commits.length ? (
        <ol>
          {commits.map((commit) => <li key={commit.oid} title={`${commit.oid}\n${commit.subject}`}><code>{commit.oid.slice(0, 8)}</code><span>{commit.subject}</span><small>{commit.author} · {shortDate(commit.date)}</small></li>)}
          {count > commits.length && <li className="ux-sm-more">… and {count - commits.length} more</li>}
        </ol>
      ) : <p>No commit on this side changed the file.</p>}
    </section>
  );

  return (
    <div className="ux-conflict-center">
      <aside className="ux-conflict-files" aria-label="Conflicted files">
        <header>
          <div><span className="ux-eyebrow">Conflict Center</span><strong>{resolved.length ? `${resolved.length} of ${total} resolved` : `${conflicts.length} unresolved`}</strong></div>
          <button className="ux-icon-button" onClick={() => void loadConflicts(selectedPath)} title="Refresh conflicts" aria-label="Refresh conflicts"><Icon name="refresh" /></button>
          {total > 0 && <i className="ux-conflict-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={resolved.length} aria-label="Files resolved"><b style={{ width: `${(resolved.length / total) * 100}%` }} /></i>}
        </header>
        <div className="ux-conflict-file-scroll">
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
                onContextMenu={(event) => fileMenu(event, conflict.path, false)}
                title={`${conflict.path}\nRight-click for more`}
              >
                <Icon name={conflict.special ? "submodule" : conflict.binary ? "file" : "warning"} />
                <span><strong>{conflict.path.split(/[\\/]/).pop()}</strong><small>{conflict.path}</small></span>
                {(conflict.path === detail?.path ? dirty : drafts.has(draftKey(repositoryPath, conflict.path))) && <i className="ux-conflict-edited" title="Has edits that are not staged yet. They are kept while Chrono runs." />}
                <em>{conflict.special ? "Special" : conflict.binary ? "Binary" : kindLabels[conflict.kind]}</em>
              </button>
            ))}
          </div>
          {resolvedList}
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
            {detail && !detail.submodule && sides && (
              <>
                {selectedCanEdit && !narrow && (
                  <span className="gk-seg ux-merge-view-toggle" role="tablist" aria-label="Layout">
                    <button type="button" role="tab" aria-selected={sideBySide} className={sideBySide ? "is-active" : ""} title="Yours, the result and theirs next to each other, with every difference linked across" onClick={() => chooseLayout("sbs")}>Side by side</button>
                    <button type="button" role="tab" aria-selected={!sideBySide} className={!sideBySide ? "is-active" : ""} title="The base, yours and theirs above the result" onClick={() => chooseLayout("stacked")}>Stacked</button>
                  </span>
                )}
                {!(sideBySide && selectedCanEdit) && <button type="button" className="ux-button" aria-pressed={showSides} title="Show or hide the three versions above the result" onClick={() => remember("chrono.merge.sides", !showSides, setShowSides)}>{showSides ? "Hide versions" : "Show versions"}</button>}
                {(showSides || (sideBySide && selectedCanEdit)) && <button type="button" className="ux-button" aria-pressed={syncScroll} title="Scroll the three versions together" onClick={() => remember("chrono.merge.syncScroll", !syncScroll, setSyncScroll)}>Scroll together{syncScroll ? " ✓" : ""}</button>}
              </>
            )}
            <span className="ux-conflict-whole">Whole file</span>
            <button
              className="ux-button side-current"
              disabled={!detail || pending !== null}
              title={`${hasCurrent ? "Takes this side for the whole file and stages it" : "Stages the deletion"}${detail?.labels.currentRef ? `\n${detail.labels.currentRef}` : ""}\nIt can be taken back: Reopen in the Resolved list.`}
              onClick={() => void takeSide(detail!.path, "current")}
            >
              <i className="ux-side-dot" />{hasCurrent ? `Use ${detail?.labels.current || "current"}` : `Accept deletion (${detail?.labels.current || "current"})`}
            </button>
            <button
              className="ux-button side-incoming"
              disabled={!detail || pending !== null}
              title={`${hasIncoming ? "Takes this side for the whole file and stages it" : "Stages the deletion"}${detail?.labels.incomingRef ? `\n${detail.labels.incomingRef}` : ""}\nIt can be taken back: Reopen in the Resolved list.`}
              onClick={() => void takeSide(detail!.path, "incoming")}
            >
              <i className="ux-side-dot" />{hasIncoming ? `Use ${detail?.labels.incoming || "incoming"}` : `Accept deletion (${detail?.labels.incoming || "incoming"})`}
            </button>
          </div>
        </header>

        {error && <div className="ux-inline-error" role="alert"><Icon name="warning" /><span>{error}</span></div>}
        {onDisk && detail && onDisk.path === detail.path && (
          <div className="ux-conflict-notice" role="status">
            <Icon name="warning" /><span>{detail.path} was changed outside Chrono. Your edits here started from the older text.</span>
            <button type="button" className="ux-button" onClick={() => { drafts.delete(draftKey(repositoryPath, onDisk.path)); showFile(onDisk); }}>Load the file from disk</button>
            <button type="button" className="ux-button" onClick={() => setOnDisk(null)}>Keep my edits</button>
          </div>
        )}

        {detail ? (
          <>
            {why && !detail.submodule && (why.currentCount > 0 || why.incomingCount > 0) && (
              <div className={`ux-conflict-why${whyOpen ? " is-open" : ""}`}>
                <button type="button" aria-expanded={whyOpen} onClick={() => remember("chrono.merge.why", !whyOpen, setWhyOpen)} title="The commits of each side that changed this file">
                  <Icon name={whyOpen ? "chevronDown" : "chevronRight"} />
                  <span>Why it conflicts:</span>
                  <b className="side-current"><i className="ux-side-dot" />{whyCount(why.currentCount)} on yours</b>
                  <b className="side-incoming"><i className="ux-side-dot" />{whyCount(why.incomingCount)} on theirs</b>
                  {!whyOpen && <small>{[why.current[0], why.incoming[0]].filter(Boolean).map((commit) => commit.subject).join(" · ")}</small>}
                </button>
                {whyOpen && <div>{whyList("current", why.current, why.currentCount)}{whyList("incoming", why.incoming, why.incomingCount)}</div>}
              </div>
            )}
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
            ) : (!selectedCanEdit || (showSides && !sideBySide)) && (
              <div className="ux-conflict-stages">
                <StagePreview side="base" label={detail.labels.base} stage={detail.base} marks={sides?.baseMarks} focus={place?.base} paneRef={(element) => { panes.current.base = element; }} onScroll={() => paneScrolled("base")} />
                <StagePreview side="current" label={detail.labels.current} refName={detail.labels.currentRef} stage={detail.current} marks={sides?.currentMarks} changed={sides?.currentChanged} focus={place?.current} paneRef={(element) => { panes.current.current = element; }} onScroll={() => paneScrolled("current")} />
                <StagePreview side="incoming" label={detail.labels.incoming} refName={detail.labels.incomingRef} stage={detail.incoming} marks={sides?.incomingMarks} changed={sides?.incomingChanged} focus={place?.incoming} paneRef={(element) => { panes.current.incoming = element; }} onScroll={() => paneScrolled("incoming")} />
              </div>
            )}

            {!detail.submodule && <section className="ux-merge-result">
              <header>
                <div>
                  <strong>Merged result</strong>
                  <span>{selectedCanEdit ? markerBlocks.length ? `${markerBlocks.length} conflict${markerBlocks.length === 1 ? "" : "s"} left${dirty ? " · edited, not staged" : ""}` : "No conflict left: ready to stage" : "Side selection only for this conflict type"}</span>
                </div>
                <div>
                  {selectedCanEdit && (
                    <>
                      <button type="button" className="ux-icon-button" disabled={!history.current.past.length} title="Undo (Ctrl+Z)" aria-label="Undo" onClick={() => step("undo")}><Icon name="undo" /></button>
                      <button type="button" className="ux-icon-button" disabled={!history.current.future.length} title="Redo (Ctrl+Shift+Z)" aria-label="Redo" onClick={() => step("redo")}><Icon name="redo" /></button>
                    </>
                  )}
                  {selectedCanEdit && sides && !sideBySide && (
                    <span className="gk-seg ux-merge-view-toggle" role="tablist" aria-label="Merged result view">
                      <button type="button" role="tab" aria-selected={resultView === "edit"} className={resultView === "edit" ? "is-active" : ""} onClick={() => chooseResultView("edit")}>Edit</button>
                      <button type="button" role="tab" aria-selected={resultView === "preview"} className={resultView === "preview" ? "is-active" : ""} onClick={() => chooseResultView("preview")} title="Every line of the result, coloured by where it comes from">Preview</button>
                    </span>
                  )}
                  {selectedCanEdit && <button className="ux-button" disabled={pending !== null || !dirty} title="Back to the file as it is on disk. Undo brings the edits back." onClick={() => changeText(startText(detail))}>Discard edits</button>}
                  {selectedCanEdit && <button className="ux-button" disabled={pending !== null} title="Throws the resolution of this file away and gets Git's conflict markers back" onClick={() => void reopen(detail.path)}>Start over</button>}
                  {selectedCanEdit && (
                    <button
                      className="ux-primary-button compact"
                      disabled={pending !== null || markerBlocks.length > 0}
                      title={markerBlocks.length ? "Resolve every conflict before staging" : "Write this result and stage the file (Ctrl+Enter)"}
                      onClick={save}
                    >
                      {pending === "merged" ? "Saving…" : "Save, stage & next"}
                    </button>
                  )}
                </div>
              </header>

              {selectedCanEdit && activeIndex >= 0 && (
                <div className={`ux-conflict-bar${pickIndex !== null ? " is-picking" : ""}`} aria-label="The conflict being worked on">
                  <span className="ux-conflict-nav">
                    <button type="button" disabled={markerBlocks.length < 2} title="Previous conflict (Alt+↑ or Shift+F8)" aria-label="Previous conflict" className="is-up" onClick={() => go(-1)}><Icon name="chevronDown" /></button>
                    <strong aria-live="polite">Conflict {activeIndex + 1} of {markerBlocks.length}</strong>
                    <button type="button" disabled={markerBlocks.length < 2} title="Next conflict (Alt+↓ or F8)" aria-label="Next conflict" onClick={() => go(1)}><Icon name="chevronDown" /></button>
                  </span>
                  {place && <button type="button" className="ux-conflict-where" title="Show this conflict in all panes" onClick={() => setJump((value) => value + 1)}>line {place.result.from + 1}</button>}
                  <button className="side-current" title={`Keep ${sideSize(markerBlocks[activeIndex].current)} of yours here (Alt+1)`} onClick={() => applyBlock(activeIndex, "current")}><i className="ux-side-dot" />Use {detail.labels.current} <small>{sideSize(markerBlocks[activeIndex].current)}</small></button>
                  <button className="side-incoming" title={`Keep ${sideSize(markerBlocks[activeIndex].incoming)} of theirs here (Alt+2)`} onClick={() => applyBlock(activeIndex, "incoming")}><i className="ux-side-dot" />Use {detail.labels.incoming} <small>{sideSize(markerBlocks[activeIndex].incoming)}</small></button>
                  <button title="Keep both, yours first (Alt+3)" onClick={() => applyBlock(activeIndex, "bothCurrent")}>Both · yours first</button>
                  <button title="Keep both, theirs first" onClick={() => applyBlock(activeIndex, "bothIncoming")}>Both · theirs first</button>
                  <button aria-pressed={pickIndex !== null} title="Choose single lines from either side" onClick={() => setPicking(!picking)}>Pick lines…</button>
                  <button className="ux-conflict-ask" disabled={suggested?.state === "asking"} title="Ask the AI assistant for a resolution of this conflict. It only suggests: you decide whether to use it." onClick={suggest}>{suggested?.state === "asking" ? "Asking…" : "✨ Suggest"}</button>
                  {markerBlocks.length > 1 && (
                    <span className="ux-conflict-rest">
                      All {markerBlocks.length}:
                      <button className="side-current" title="Take yours in every conflict left in this file. Undo brings them back." onClick={() => applyRest("current")}><i className="ux-side-dot" />yours</button>
                      <button className="side-incoming" title="Take theirs in every conflict left in this file. Undo brings them back." onClick={() => applyRest("incoming")}><i className="ux-side-dot" />theirs</button>
                    </span>
                  )}
                  <small className="ux-conflict-keys" title="On the lines of yours and theirs: green + adds the line to the result, red − takes it out&#10;In the gaps between the panes: → or ← puts that side in, + keeps both&#10;Alt+↑ / Alt+↓ or F8: previous / next conflict&#10;Alt+1: yours · Alt+2: theirs · Alt+3: both&#10;Ctrl+Z: undo · Ctrl+Shift+Z: redo&#10;Ctrl+Enter: save, stage and go to the next file">Alt+↑↓ · Alt+1 2 3 · Ctrl+Z · Ctrl+Enter</small>
                </div>
              )}

              {selectedCanEdit && activeIndex >= 0 && pickIndex === null && suggested && suggested.state !== "asking" && (
                suggested.state === "error" ? (
                  <div className="ux-conflict-ai is-error" role="status">
                    <header><strong>No suggestion</strong><button type="button" className="ux-icon-button" aria-label="Dismiss" title="Dismiss" onClick={dismissSuggestion}>×</button></header>
                    <p>{suggested.message}</p>
                  </div>
                ) : (
                  <div className={`ux-conflict-ai is-${suggested.suggestion.confidence}`} role="status" aria-label="Suggested resolution">
                    <header>
                      <strong>✨ Suggested for conflict {activeIndex + 1}</strong>
                      <em title="How sure the assistant says it is. Read the lines before you use them.">{suggested.suggestion.confidence} confidence</em>
                      <small>{suggested.suggestion.model}</small>
                      <button type="button" className="ux-icon-button" aria-label="Dismiss" title="Dismiss" onClick={dismissSuggestion}>×</button>
                    </header>
                    {suggested.suggestion.explanation && <p>{suggested.suggestion.explanation}</p>}
                    <pre>{suggested.suggestion.resolution || "(nothing: both sides' lines are removed)"}</pre>
                    <footer>
                      <button type="button" className="ux-primary-button compact" title="Puts these lines in place of the conflict. Undo takes it back." onClick={() => { const text = suggested.suggestion.resolution; dismissSuggestion(); applyBlock(activeIndex, { text }); }}>Use this</button>
                      <button type="button" className="ux-button" onClick={suggest}>Ask again</button>
                    </footer>
                  </div>
                )
              )}
              {pickIndex !== null && (
                <ConflictLinePicker
                  key={JSON.stringify([detail.path, markerBlocks.length, pickIndex, markerBlocks[pickIndex].current, markerBlocks[pickIndex].incoming])}
                  title={`Conflict ${pickIndex + 1}`}
                  current={markerBlocks[pickIndex].current}
                  incoming={markerBlocks[pickIndex].incoming}
                  labels={detail.labels}
                  onApply={(text) => { applyBlock(pickIndex, { text }); setPicking(markerBlocks.length > 1); }}
                  onClose={() => setPicking(false)}
                />
              )}
              {pickIndex === null && selectedCanEdit && resultView === "preview" && origins && (
                <div className="ux-merge-preview" aria-label={`What ${detail.path} becomes`}>
                  <div className="ux-merge-legend">
                    {(["current", "incoming", "both", "base", "edited", "conflict"] as Origin[]).map((origin) => (
                      <span key={origin} className={`is-${origin}`}><i />{origin === "current" ? detail.labels.current || "yours" : origin === "incoming" ? detail.labels.incoming || "theirs" : ORIGIN_LABEL[origin]} <b>{originCounts.get(origin) ?? 0}</b></span>
                    ))}
                  </div>
                  <pre className="ux-merge-lines ux-merge-result-lines" ref={previewRef}>
                    {resultLines.map((line, index) => (
                      <div key={index} className={`ux-merge-line origin-${origins[index]}${place && index >= place.result.from && index < place.result.to ? " is-focus-in" : ""}`} title={ORIGIN_LABEL[origins[index]]}>
                        <span className="ux-merge-no">{index + 1}</span>{line || " "}
                      </div>
                    ))}
                  </pre>
                </div>
              )}
              {pickIndex !== null || (selectedCanEdit && resultView === "preview" && origins) ? null : selectedCanEdit && sideBySide && sides ? (
                <MergeSideBySide
                  labels={detail.labels}
                  current={sides.current}
                  incoming={sides.incoming}
                  text={mergedText}
                  resultLines={resultLines}
                  regions={regions}
                  active={activeIndex}
                  jump={jump}
                  sync={syncScroll}
                  textareaRef={textareaRef}
                  onActive={(index) => { setActive(index); setJump((value) => value + 1); }}
                  onChange={(next, edit) => { changeText(next, edit === "typing"); if (edit === "conflict") setJump((value) => value + 1); }}
                  onCaret={followCaret}
                />
              ) : selectedCanEdit ? (
                <div className="ux-merge-editor">
                <pre className="ux-merge-backdrop" aria-hidden="true" ref={backdropRef}>
                  {resultLines.map((line, index) => { const region = regions[index]; const focused = place && index >= place.result.from && index < place.result.to; return <div key={index} className={`${region ? (region === "marker" ? "is-marker" : `side-${region}`) : ""}${focused ? " is-focus" : ""}` || undefined}><i>{index + 1}</i>{line || " "}</div>; })}
                </pre>
                <textarea
                  ref={textareaRef}
                  onScroll={(event) => { if (backdropRef.current) { backdropRef.current.scrollTop = event.currentTarget.scrollTop; backdropRef.current.scrollLeft = event.currentTarget.scrollLeft; } }}
                  aria-label={`Merged result for ${detail.path}`}
                  value={mergedText}
                  spellCheck={false}
                  wrap="off"
                  onChange={(event: ChangeEvent<HTMLTextAreaElement>) => changeText(event.target.value, true)}
                  onSelect={followCaret}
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
        {contextMenu}
      </main>
    </div>
  );
}
