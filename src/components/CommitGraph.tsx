import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import type { BranchRecord, CommitDetails, CommitRecord, HistoryChangeStat, StashRef, TagRecord, WorktreeSummary } from "../types";
import { api } from "../api";
import {
  authorHue, authorInitials, commitRefTags, describeRefTag, graphWidth,
  autoRefsWidth, firstParentChain, laneX, layoutGraph, refsFullWidth, refsThatFit, ROW_H, unionIds,
} from "../graph";
import type { GraphRowData, RefTag } from "../graph";
import { TAG_DRAG_TYPE } from "../tagMove";
import { Icon } from "./Icon";
import { SplitHandle } from "./SplitHandle";
import { ColumnGrip, useStoredColumns, useStoredWidth } from "./ColumnGrip";
import { CommitDiffView } from "./CommitDiffView";
import { CommitCompareDiff, CommitCompareInspector } from "./gk/CommitCompare";
import { CommitExtras, SignatureBadge, SIGNATURE_LABEL } from "./gk/CommitExtras";
import { Linkified, useAutolinks } from "../autolinks";
import { useContextMenu } from "./ContextMenu";
import type { SignatureInfo } from "../types";
import { reachableCommitIds, referenceKey, visibleRefCommitIds } from "../refVisibility";

// Typed search operators (Sublime Merge / GitLens style): author: path: …
const SEARCH_OPERATOR_RE = /(^|\s)-?(author|by|committer|message|msg|path|file|contents?|code|since|after|until|before|type|is|sha|commit|ref|branch|in):/i;
import { visibleHistoryRows } from "../historyWindow";
import { useBack, usePhone } from "../phone";
import { COLUMN_DROP_ORDER, COLUMN_LABELS, formatDate, formatDateLong, hiddenHistoryColumns, relativeDate, type OptionalColumn } from "../historyColumns";

/** GitKraken "// WIP" node shown above the newest commit. */
export type GraphWip = { count: number; conflicts: number; branch: string | null; selected: boolean; onSelect: () => void };
export type GraphExtraAction = { id: string; label: string; danger?: boolean; disabled?: boolean; onSelect: (commit: CommitRecord) => void | Promise<void> };

type Props = {
  repositoryPath: string;
  commits: CommitRecord[];
  branches: BranchRecord[];
  headSha?: string;
  selected: CommitRecord | null;
  onSelect: (commit: CommitRecord) => void;
  onCopyCommit?: (commit: string) => void | Promise<void>;
  onCommitAction?: (action: "cherry-pick" | "revert", commit: CommitRecord) => void | Promise<void>;
  onCreateBranchAt?: (commit: CommitRecord) => void | Promise<void>;
  onCreateTagAt?: (commit: CommitRecord) => void | Promise<void>;
  /** a tag (by name) was dragged onto a commit */
  onMoveTag?: (tag: string, commit: CommitRecord) => void | Promise<void>;
  /** "Move a tag here…": the host asks which tag */
  onMoveTagHere?: (commit: CommitRecord) => void | Promise<void>;
  /** changes when the repository's refs may have changed, to load tags again */
  refreshKey?: number;
  onResetTo?: (commit: CommitRecord, mode: "soft" | "mixed" | "hard") => void | Promise<void>;
  actionBusy?: boolean;
  onOpenWorktree?: (path: string) => void | Promise<void>;
  historyHasNewer?: boolean;
  historyHasMore?: boolean;
  historyLoading?: boolean;
  historyLoadingDirection?: "older" | "newer" | null;
  onLoadNewer?: () => void | Promise<void>;
  onLoadMore?: () => void | Promise<void>;
  /** GitKraken WIP row (uncommitted changes) rendered above the graph */
  wipNode?: GraphWip | null;
  /** replaces the commit inspector (e.g. the WIP commit panel) */
  inspector?: ReactNode;
  /** scroll the graph to this commit when the nonce changes */
  scrollTo?: { id: string; nonce: number } | null;
  /** additional commit context-menu actions */
  extraActions?: GraphExtraAction[];
  /** overlay rendered over the history rows (e.g. a working-tree diff) */
  overlay?: ReactNode;
  /** False where the page of the commit is not shown (phone): closes its file diff. */
  showDiff?: boolean;
  /** restore a file from a commit (or its parent) into the working tree */
  onRestoreFile?: (revision: string, file: string) => void | Promise<void>;
  /** double-click on a branch or tag pill in the Branch / Tag column */
  onCheckoutRef?: (tag: RefTag) => void | Promise<void>;
  /** double-click on a commit row; `refs` are the labels on that commit */
  onCheckoutCommit?: (commit: CommitRecord, refs: RefTag[]) => void | Promise<void>;
};

type HighlightMode = "all" | "current" | "selected" | "fork";
type FilterMode = "message" | "author" | "path";
type GraphScope = "all" | "current" | `branch:${string}`;

const HIGHLIGHT_STORAGE = "chrono.history.highlight";
const FILTER_HISTORY_STORAGE = "chrono.history.filterHistory";
const GRAPH_SCOPE_STORAGE = "chrono.history.scope";
const HIDDEN_REFS_STORAGE = "chrono.history.hiddenRefs";
const FILTER_HISTORY_MAX = 10;
// History columns the user can resize (Graph has its own stored width and
// Commit takes whatever is left, but never less than COMMIT_MIN).
// v2: the stored width may now be narrower than the graph (v1 never was).
const GRAPH_WIDTH_STORAGE = "chrono.history.graphWidth.v2";
const GRAPH_MIN_WIDTH = 48;
const HISTORY_COLUMNS = { refs: 160, author: 140, date: 104, changes: 116, sha: 84 };
const COMMIT_MIN = 160;
/** What the commit text keeps when the Branch / Tag column widens by itself. */
const COMMIT_COMFORT = 380;
const REFS_AUTO_STORAGE = "chrono.history.refsAuto";


/** Radius of a commit node, which carries its author's initials. */
const NODE_R = 10;

/** A ref name whose folder part (dependabot/npm_and_yarn/) gives way first,
 *  so the part that tells branches apart stays readable in a narrow column. */
function RefName({ name }: { name: string }) {
  const cut = name.lastIndexOf("/") + 1;
  return (
    <span className="ux-ref-pill-name">
      {cut > 0 && <span className="ux-ref-pill-folder">{name.slice(0, cut)}</span>}
      <span className="ux-ref-pill-leaf">{name.slice(cut)}</span>
    </span>
  );
}

/** Branch / Tag cell: the refs pointing at this row's commit (the top of
 *  their branch chain) as pills in the lane's colour, as many as the column
 *  has room for and the rest as "+n", with a line running on to the node in
 *  the graph column. */
function RefTagCell({ tags, color, width, onCheckout, canDragTags = false }: { tags: RefTag[]; color: string; /** of the column */ width: number; onCheckout?: (tag: RefTag) => void; /** tags can be dragged onto another commit */ canDragTags?: boolean }) {
  if (!tags.length) return <span className="ux-ref-cell" />;
  const shown = tags.slice(0, refsThatFit(tags, width));
  const rest = tags.slice(shown.length);
  // Double-click checks out the branch (the local one, or a tracking branch
  // for a remote-only one) or the tag; the checked-out branch, stashes and
  // worktrees have nothing to check out.
  const canCheckOut = (tag: RefTag) => Boolean(onCheckout) && !tag.current && (tag.kind === "branch" || tag.kind === "tag");
  return (
    <span className="ux-ref-cell has-refs" style={{ ["--lane" as string]: color }} title={rest.length ? `Also here:\n${rest.map(describeRefTag).join("\n")}` : undefined}>
      {shown.map((tag) => {
        const checkable = canCheckOut(tag);
        const icon = tag.kind === "tag" ? "tag" : tag.kind === "stash" ? "stash" : tag.kind === "worktree" ? "worktree" : tag.current ? "check" : "branch";
        return (
          <span key={`${tag.kind}:${tag.name}`} className={`ux-ref-pill ux-ref-pill--${tag.kind}${tag.current ? " is-current" : ""}${checkable ? " is-checkable" : ""}`}
            title={`${describeRefTag(tag)}${checkable ? `\n\nDouble-click to check out ${tag.name}` : ""}${canDragTags && tag.kind === "tag" ? "\nDrag onto another commit to move the tag" : ""}`}
            draggable={canDragTags && tag.kind === "tag" ? true : undefined}
            onDragStart={canDragTags && tag.kind === "tag" ? (event) => { event.stopPropagation(); event.dataTransfer.setData(TAG_DRAG_TYPE, tag.name); event.dataTransfer.effectAllowed = "move"; } : undefined}
            onDoubleClick={checkable ? (event) => { event.stopPropagation(); onCheckout!(tag); } : undefined}>
            <Icon name={icon} />
            <RefName name={tag.name} />
            {tag.kind === "branch" && tag.local && <span className="ux-ref-where" aria-label="local">●</span>}
            {tag.remotes.length > 0 && <Icon name="cloud" className="ux-ref-where" />}
          </span>
        );
      })}
      {rest.length > 0 && <span className="ux-ref-more">+{rest.length}</span>}
    </span>
  );
}

function loadStoredHistory(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FILTER_HISTORY_STORAGE) ?? "[]");
    return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string").slice(0, FILTER_HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

function loadHiddenRefs(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HIDDEN_REFS_STORAGE) ?? "[]");
    return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

type DisplayItem =
  | { kind: "commit"; item: GraphRowData }
  | { kind: "elided"; key: number; count: number; throughLanes: number[] };

type CommitContextMenu = {
  commit: CommitRecord;
  x: number;
  y: number;
};

/** Corner radius where a lane turns into or out of a node row. */
const ELBOW_R = 8;

/** A line arriving from the top of the row at x `fx`: down its lane, then a
 *  rounded turn along the node's centre line into the node at `tx`. */
function elbowIn(fx: number, tx: number, y: number): string {
  if (fx === tx) return `M ${fx} 0 L ${tx} ${y}`;
  const s = Math.sign(tx - fx);
  const r = Math.min(ELBOW_R, Math.abs(tx - fx), y);
  return `M ${fx} 0 L ${fx} ${y - r} Q ${fx} ${y} ${fx + s * r} ${y} L ${tx} ${y}`;
}

/** A line leaving the node at `fx` toward a parent's lane at `tx`: along the
 *  centre line, then a rounded turn down that lane to the row's bottom. */
function elbowOut(fx: number, tx: number, y: number, rowH: number): string {
  if (fx === tx) return `M ${fx} ${y} L ${tx} ${rowH}`;
  const s = Math.sign(tx - fx);
  const r = Math.min(ELBOW_R, Math.abs(tx - fx), rowH - y);
  return `M ${fx} ${y} L ${tx - s * r} ${y} Q ${tx} ${y} ${tx} ${y + r} L ${tx} ${rowH}`;
}

/** SVG of one commit row: arriving lines (top), pass-through lines, lines
 *  leaving toward parents (bottom), the node with its author's initials, and
 *  (when refs point here) the line from the Branch / Tag column to the node.
 *  When `highlight` is a set, every piece of geometry not feeding from / to
 *  a highlighted commit is dimmed (SourceGit highlight modes). */
function RowGraph({
  item, isHead, highlight, hasRefs, svgWidth, rowH, bandWidth,
}: {
  item: GraphRowData;
  isHead: boolean;
  /** null = no dimming; otherwise the highlighted commit id set */
  highlight: Set<string> | null;
  hasRefs: boolean;
  svgWidth: number;
  rowH: number;
  /** Where the graph column ends: the band behind a node runs up to there. */
  bandWidth: number;
}) {
  const y = rowH / 2;
  const x = laneX(item.lane);
  const dimOf = (ids: string[] | undefined): boolean =>
    highlight !== null && !(ids ?? []).some((id) => highlight.has(id));
  const nodeDim = highlight !== null && !highlight.has(item.commit.id);
  const { authorName, authorEmail } = item.commit;
  return (
    <svg className="ux-graph-svg" width={svgWidth} height={rowH} viewBox={`0 0 ${svgWidth} ${rowH}`} aria-hidden="true">
      <rect className={`ux-graph-band${nodeDim ? " is-dim" : ""}`} x={x} y={y - NODE_R - 1} width={Math.max(0, bandWidth - x)} height={NODE_R * 2 + 2} style={{ fill: item.color }} />
      {hasRefs && <line className={`ux-graph-line ux-graph-ref-link${nodeDim ? " is-dim" : ""}`} style={{ stroke: item.color }} x1={0} y1={y} x2={x} y2={y} />}
      {item.through.map((seg, index) => (
        <line key={`t${index}`} className={`ux-graph-line${dimOf(seg.childIds) ? " is-dim" : ""}`} style={{ stroke: seg.color }} x1={laneX(seg.lane)} y1={0} x2={laneX(seg.lane)} y2={rowH} />
      ))}
      {item.top.map((seg, index) => (
        <path key={`top${index}`} className={`ux-graph-line${dimOf(seg.sourceIds) ? " is-dim" : ""}`} style={{ stroke: seg.color }} d={elbowIn(laneX(seg.from), laneX(seg.to), y)} />
      ))}
      {item.bottom.map((seg, index) => (
        <path key={`b${index}`} className={`ux-graph-line${dimOf(seg.targetId ? [seg.targetId] : undefined) ? " is-dim" : ""}`} style={{ stroke: seg.color }} d={elbowOut(laneX(seg.from), laneX(seg.to), y, rowH)} />
      ))}
      {item.isMerge
        // Merges stay small dots, so the people's commits stand out.
        ? <circle cx={x} cy={y} r={5} className={`ux-graph-node ux-graph-node--merge${nodeDim ? " is-dim" : ""}`} style={{ stroke: item.color, fill: item.color }} />
        : <g className={`ux-graph-author${nodeDim ? " is-dim" : ""}`}>
            <title>{`${authorName} <${authorEmail}>`}</title>
            <circle cx={x} cy={y} r={NODE_R} className="ux-graph-node" style={{ stroke: item.color, fill: `hsl(${authorHue(authorName, authorEmail)} 45% 38%)` }} />
            <text x={x} y={y} className="ux-graph-initials" textAnchor="middle" dominantBaseline="central">{authorInitials(authorName)}</text>
          </g>}
      {isHead && <circle cx={x} cy={y} r={item.isMerge ? 8.5 : NODE_R + 3.5} className="ux-graph-head-ring" />}
    </svg>
  );
}

/** Two lines and a thumb's height. */
const PHONE_ROW_H = 56;

export function CommitGraph({ repositoryPath, commits, branches, headSha, selected, onSelect, onCopyCommit, onCommitAction, onCreateBranchAt, onCreateTagAt, onMoveTag, onMoveTagHere, refreshKey = 0, onResetTo, actionBusy = false, onOpenWorktree, historyHasNewer = false, historyHasMore = false, historyLoading = false, historyLoadingDirection = null, onLoadNewer, onLoadMore, wipNode = null, inspector, scrollTo = null, extraActions = [], overlay, showDiff = true, onRestoreFile, onCheckoutRef, onCheckoutCommit }: Props) {
  const phone = usePhone();
  const rowH = phone ? PHONE_ROW_H : ROW_H;
  const autolinkRules = useAutolinks(repositoryPath);
  const fileMenu = useContextMenu();
  const [signatures, setSignatures] = useState<Map<string, SignatureInfo>>(new Map());
  const signatureRequested = useRef(new Set<string>());
  const [forkInfo, setForkInfo] = useState<{ forkPoint: string | null; base: string | null } | null>(null);
  const [searchDescription, setSearchDescription] = useState<string | null>(null);
  useEffect(() => { setSignatures(new Map()); signatureRequested.current = new Set(); }, [repositoryPath]);
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<FilterMode>("message");
  const [filterBusy, setFilterBusy] = useState(false);
  const [filteredCommits, setFilteredCommits] = useState<CommitRecord[] | null>(null);
  const [filterHistory, setFilterHistory] = useState<string[]>(loadStoredHistory);
  const [filterHistoryIndex, setFilterHistoryIndex] = useState<number | null>(null);
  const [highlightMode, setHighlightMode] = useState<HighlightMode>(() => {
    const stored = localStorage.getItem(HIGHLIGHT_STORAGE);
    return stored === "current" || stored === "selected" || stored === "fork" ? stored : "all";
  });
  const [graphScope, setGraphScope] = useState<GraphScope>(() => {
    const stored = localStorage.getItem(GRAPH_SCOPE_STORAGE);
    return stored === "all" || stored === "current" || stored?.startsWith("branch:") ? stored as GraphScope : "all";
  });
  const [hiddenRefs, setHiddenRefs] = useState<string[]>(loadHiddenRefs);
  const [refMenuOpen, setRefMenuOpen] = useState(false);
  const [inspectorWidth, resizeInspector] = useStoredWidth("chrono.history.inspectorWidth", 380, 260, 900);
  const [columns, resizeColumn, resetColumn] = useStoredColumns("chrono.history.columns", HISTORY_COLUMNS, 48);
  const [stats, setStats] = useState<Map<string, HistoryChangeStat>>(new Map());
  const [details, setDetails] = useState<CommitDetails | null>(null);
  const [diffFile, setDiffFile] = useState<string | null>(null);
  // GitKraken Ctrl+click comparison: `compareWith` is the second commit.
  const [compareWith, setCompareWith] = useState<CommitRecord | null>(null);
  const [compareFile, setCompareFile] = useState<string | null>(null);
  const [compareSwapped, setCompareSwapped] = useState(false);
  useEffect(() => { setCompareWith(null); setCompareFile(null); }, [repositoryPath]);
  const [worktrees, setWorktrees] = useState<WorktreeSummary[]>([]);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const viewCustomized = highlightMode !== "all" || graphScope !== "all" || hiddenRefs.length > 0 || filterMode !== "message";
  const [showChanges, setShowChanges] = useState(() => localStorage.getItem("chrono.history.changes") !== "off");
  const [graphColWidthOverride, setGraphColWidthOverride] = useState<number>(() => Number.parseInt(localStorage.getItem(GRAPH_WIDTH_STORAGE) ?? "0", 10) || 0);
  const [tags, setTags] = useState<TagRecord[]>([]);
  const canMoveTags = Boolean(onMoveTag) && !actionBusy;
  /** the commit a dragged tag is over */
  const [tagDropRow, setTagDropRow] = useState<string | null>(null);
  const [stashes, setStashes] = useState<StashRef[]>([]);
  // The widest set of labels on one commit, for the column that sizes itself.
  const refsNeeded = useMemo(() => {
    const pointedAt = new Set<string>([...branches.map((branch) => branch.target), ...tags.map((tag) => tag.target), ...stashes.map((stash) => stash.target), ...worktrees.map((worktree) => worktree.head), ...(headSha ? [headSha] : [])]);
    let widest = 0;
    for (const commit of commits) if (pointedAt.has(commit.id)) widest = Math.max(widest, refsFullWidth(commitRefTags(commit.id, branches, headSha, tags, stashes, worktrees)));
    return widest;
  }, [commits, branches, headSha, tags, stashes, worktrees]);
  const [openingWorktree, setOpeningWorktree] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<CommitContextMenu | null>(null);
  const [historyViewport, setHistoryViewport] = useState({ scrollTop: 0, height: 720 });
  const historyGridRef = useRef<HTMLDivElement | null>(null);
  const [relativeDates, setRelativeDates] = useState(() => localStorage.getItem("chrono.history.relativeDates") !== "off");
  const [gridWidth, setGridWidth] = useState(0);
  const [refsAuto, setRefsAuto] = useState(() => localStorage.getItem(REFS_AUTO_STORAGE) !== "0");
  const refsAutoRef = useRef(refsAuto);
  // Relative dates ("3 min ago") move on by themselves.
  const [, setClock] = useState(0);
  useEffect(() => {
    if (!relativeDates) return;
    const timer = setInterval(() => setClock((tick) => tick + 1), 60000);
    return () => clearInterval(timer);
  }, [relativeDates]);
  const graphDrag = useRef<number | null>(null);
  const currentBranch = branches.find((branch) => branch.current);
  const refBranches = useMemo(() => branches.filter((branch) => branch.name.length > 0), [branches]);

  const setHighlight = (mode: HighlightMode) => {
    setHighlightMode(mode);
    localStorage.setItem(HIGHLIGHT_STORAGE, mode);
  };

  useEffect(() => {
    if (highlightMode !== "fork") return;
    let cancelled = false;
    api.forkPoint(repositoryPath).then((value) => { if (!cancelled) setForkInfo({ forkPoint: value.forkPoint, base: value.base }); }).catch(() => { if (!cancelled) setForkInfo(null); });
    return () => { cancelled = true; };
  }, [highlightMode, repositoryPath, headSha]);

  const setScope = (scope: GraphScope) => {
    setGraphScope(scope);
    localStorage.setItem(GRAPH_SCOPE_STORAGE, scope);
    const branch = scope === "current" ? currentBranch : scope.startsWith("branch:")
      ? branches.find((candidate) => !candidate.remote && `branch:${candidate.name}` === scope)
      : null;
    if (branch) {
      setHiddenRefs((previous) => {
        const next = previous.filter((value) => value !== referenceKey(branch));
        localStorage.setItem(HIDDEN_REFS_STORAGE, JSON.stringify(next));
        return next;
      });
    }
  };

  const focusedBranch = graphScope === "current"
    ? currentBranch
    : graphScope.startsWith("branch:")
      ? branches.find((branch) => !branch.remote && `branch:${branch.name}` === graphScope)
      : undefined;

  useEffect(() => {
    const valid = new Set(refBranches.map(referenceKey));
    setHiddenRefs((previous) => {
      const next = previous.filter((value) => valid.has(value));
      if (next.length !== previous.length) localStorage.setItem(HIDDEN_REFS_STORAGE, JSON.stringify(next));
      return next;
    });
  }, [refBranches]);

  const persistHiddenRefs = (next: string[]) => {
    setHiddenRefs(next);
    localStorage.setItem(HIDDEN_REFS_STORAGE, JSON.stringify(next));
  };
  const toggleRef = (branch: BranchRecord) => {
    const key = referenceKey(branch);
    persistHiddenRefs(hiddenRefs.includes(key) ? hiddenRefs.filter((value) => value !== key) : [...hiddenRefs, key]);
  };
  const soloRef = (branch: BranchRecord) => {
    const key = referenceKey(branch);
    persistHiddenRefs(refBranches.filter((candidate) => referenceKey(candidate) !== key).map(referenceKey));
  };

  useEffect(() => {
    if (!contextMenu) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [contextMenu]);

  const runContextAction = (action: () => void | Promise<void>) => {
    setContextMenu(null);
    void action();
  };

  // Server-side filter (SourceGit QueryCommits): message = per-word --grep
  // AND, author = --author, path = literal pathspec; scans --all. `null`
  // means "no active filter" → show the loaded HEAD history.
  const filterKey = `${filterMode}\u0000${query.trim()}`;
  useEffect(() => {
    const needle = query.trim();
    if (!needle) {
      setSearchDescription(null);
      setFilteredCommits(null);
      setFilterBusy(false);
      return;
    }
    let cancelled = false;
    setFilterBusy(true);
    setFilterHistoryIndex(null);
    const timer = setTimeout(() => {
      const request = SEARCH_OPERATOR_RE.test(needle)
        ? api.searchAdvanced(repositoryPath, needle, 500).then((result) => { if (!cancelled) setSearchDescription(result.description); return result.commits; })
        : api.historyQuery(repositoryPath, { query: needle, mode: filterMode, limit: 300 }).then((rows) => { if (!cancelled) setSearchDescription(null); return rows; });
      request
        .then((rows) => { if (!cancelled) setFilteredCommits(rows); })
        .catch(() => { if (!cancelled) setFilteredCommits([]); })
        .finally(() => { if (!cancelled) setFilterBusy(false); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [filterKey, repositoryPath]); // eslint-disable-line react-hooks/exhaustive-deps

  // Filter-history completion (gitg entry history): ↑/↓ cycle previous
  // filters, Enter commits the current one to the persisted list.
  const commitFilterHistory = (value: string) => {
    const needle = value.trim();
    if (!needle) return;
    setFilterHistory((previous) => {
      const next = [needle, ...previous.filter((entry) => entry !== needle)].slice(0, FILTER_HISTORY_MAX);
      localStorage.setItem(FILTER_HISTORY_STORAGE, JSON.stringify(next));
      return next;
    });
    setFilterHistoryIndex(null);
  };
  const onFilterKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      commitFilterHistory(query);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      if (filterHistory.length === 0) return;
      const direction = event.key === "ArrowUp" ? 1 : -1;
      const nextIndex = filterHistoryIndex === null
        ? (direction === 1 ? 0 : filterHistory.length - 1)
        : (filterHistoryIndex + direction + filterHistory.length) % filterHistory.length;
      setFilterHistoryIndex(nextIndex);
      setQuery(filterHistory[nextIndex]);
    }
  };

  const onFilterChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setQuery(value);
    if (filterHistoryIndex !== null && value !== filterHistory[filterHistoryIndex]) {
      setFilterHistoryIndex(null);
    }
  };

  // Keep loaded history as the graph backbone, but merge in search results
  // that predate the loaded window so filtering never silently hides a match.
  // Missing parents still render as explicit graph gaps.
  const graphCandidates = useMemo(() => {
    if (!filteredCommits) return commits;
    const seen = new Set(commits.map((commit) => commit.id));
    return [...commits, ...filteredCommits.filter((commit) => !seen.has(commit.id))];
  }, [commits, filteredCommits]);
  const scopeIds = useMemo(() => {
    const visibleIds = visibleRefCommitIds(graphCandidates, branches, hiddenRefs);
    if (!focusedBranch) return visibleIds;
    const focusedIds = reachableCommitIds(graphCandidates, focusedBranch.target);
    return new Set([...focusedIds].filter((id) => visibleIds.has(id)));
  }, [branches, focusedBranch, graphCandidates, hiddenRefs]);
  const activeCommits = (filteredCommits ?? commits).filter((commit) => scopeIds.has(commit.id));
  const filtered = activeCommits;
  const graphCommits = graphCandidates.filter((commit) => scopeIds.has(commit.id));
  const layout = useMemo(() => layoutGraph(graphCommits), [graphCommits]);
  const laneCount = layout.laneCount;
  const graphWidthPx = graphWidth(laneCount);

  // Highlight set for the active mode (SourceGit): the current branch's
  // first-parent chain, or the selected commit's first-parent chain.
  const highlight: Set<string> | null =
    highlightMode === "current" && currentBranch
      ? firstParentChain(graphCommits, currentBranch.target)
      : highlightMode === "selected" && selected
        ? firstParentChain(graphCommits, selected.id)
        : highlightMode === "fork" && headSha && forkInfo?.forkPoint
          ? (() => {
              const base = reachableCommitIds(graphCommits, forkInfo.forkPoint!);
              const mine = new Set([...reachableCommitIds(graphCommits, headSha)].filter((id) => !base.has(id)));
              mine.add(forkInfo.forkPoint!);
              return mine;
            })()
          : null;

  // The graph column fits the whole graph until the user drags it. Then it
  // keeps their width: wider leaves room, narrower clips the outer lanes
  // (GitKraken) so a many-branch graph cannot push the commit text away.
  // Resetting (double-click the grip) goes back to fitting the graph.
  const graphColWidth = graphColWidthOverride > 0 ? graphColWidthOverride : graphWidthPx;
  const phoneGraphWidth = Math.min(graphWidthPx, 64);
  const graphClipped = (phone ? phoneGraphWidth : graphColWidth) < graphWidthPx;

  const applyGraphWidth = (width: number) => {
    const clamped = width <= 0 ? 0 : Math.min(600, Math.max(GRAPH_MIN_WIDTH, Math.round(width)));
    setGraphColWidthOverride(clamped);
    if (clamped) localStorage.setItem(GRAPH_WIDTH_STORAGE, String(clamped));
    else localStorage.removeItem(GRAPH_WIDTH_STORAGE);
  };
  const startGraphResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
    event.stopPropagation();
    graphDrag.current = event.clientX;
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveGraphResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (graphDrag.current === null) return;
    applyGraphWidth(graphColWidth + (event.clientX - graphDrag.current));
    graphDrag.current = event.clientX;
  };
  const stopGraphResize = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (graphDrag.current !== null && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    graphDrag.current = null;
  };
  const keyGraphResize = (event: ReactKeyboardEvent<HTMLSpanElement>) => {
    if (event.key === "ArrowLeft") { event.preventDefault(); applyGraphWidth(graphColWidth - 12); }
    else if (event.key === "ArrowRight") { event.preventDefault(); applyGraphWidth(graphColWidth + 12); }
  };

  const display = useMemo(() => {
    const visible = new Set(filtered.map((commit) => commit.id));
    const items: DisplayItem[] = [];
    let previousVis = -1;
    for (const item of layout.items) {
      if (!visible.has(item.commit.id)) continue;
      if (previousVis >= 0 && item.visRow > previousVis + 1) {
        // Union of lanes still carrying lines through the hidden rows.
        const lanes = new Set<number>();
        for (let hidden = previousVis + 1; hidden < item.visRow; hidden += 1) {
          for (const lane of layout.visThrough[hidden] ?? []) lanes.add(lane);
        }
        items.push({ kind: "elided", key: previousVis, count: item.visRow - previousVis - 1, throughLanes: [...lanes] });
      }
      items.push({ kind: "commit", item });
      previousVis = item.visRow;
    }
    return items;
  }, [layout, filtered]);

  const historyRowViewport = useMemo(() => {
    // The grid header is 26px tall and the optional top loader is 58px tall;
    // both sit before the virtualized rows in the same scroll container.
    const headerHeight = phone ? 0 : 26;
    const topLoaderHeight = historyHasNewer && !filteredCommits ? 58 : 0;
    return visibleHistoryRows(
      display.length,
      Math.max(0, historyViewport.scrollTop - headerHeight - topLoaderHeight),
      historyViewport.height,
      undefined,
      rowH,
    );
  }, [display.length, filteredCommits, historyHasNewer, historyViewport, phone, rowH]);

  useEffect(() => {
    if (!scrollTo) return;
    const element = historyGridRef.current;
    const index = display.findIndex((entry) => entry.kind === "commit" && entry.item.commit.id === scrollTo.id);
    if (!element || index < 0) return;
    const target = Math.max(0, index * rowH - element.clientHeight / 2 + rowH);
    element.scrollTo({ top: target, behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollTo?.nonce]);

  // Signature badges: verify only the rows on screen (each signed commit
  // spawns gpg / ssh-keygen on the server), debounced while scrolling.
  useEffect(() => {
    const ids = display.slice(historyRowViewport.start, historyRowViewport.end)
      .flatMap((entry) => (entry.kind === "commit" ? [entry.item.commit.id] : []))
      .filter((id) => !signatureRequested.current.has(id));
    if (selected && !signatureRequested.current.has(selected.id)) ids.push(selected.id);
    if (!ids.length) return;
    const timer = setTimeout(() => {
      for (const id of ids) signatureRequested.current.add(id);
      api.signatures(repositoryPath, ids).then((list) => {
        setSignatures((current) => { const next = new Map(current); for (const info of list) next.set(info.commit, info); return next; });
      }).catch(() => undefined);
    }, 180);
    return () => clearTimeout(timer);
  }, [display, historyRowViewport.start, historyRowViewport.end, repositoryPath, selected]);

  const updateHistoryViewport = () => {
    const element = historyGridRef.current;
    if (!element) return;
    setHistoryViewport((previous) => {
      const next = { scrollTop: element.scrollTop, height: element.clientHeight || previous.height };
      setGridWidth((width) => (element.clientWidth && element.clientWidth !== width ? element.clientWidth : width));
      return previous.scrollTop === next.scrollTop && previous.height === next.height ? previous : next;
    });
  };

  useEffect(() => {
    const element = historyGridRef.current;
    if (!element) return;
    updateHistoryViewport();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateHistoryViewport);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!repositoryPath || !showChanges) { setStats(new Map()); return; }
    api.historyStats(repositoryPath, commits.length || 300).then((rows) => {
      if (!cancelled) setStats(new Map(rows.map((row) => [row.commit, row])));
    }).catch(() => { if (!cancelled) setStats(new Map()); });
    return () => { cancelled = true; };
  }, [commits.length, repositoryPath, showChanges]);

  useEffect(() => {
    let cancelled = false;
    if (!repositoryPath || !selected) { setDetails(null); return; }
    setDetails(null);
    setDiffFile(null);
    api.commitDetails(repositoryPath, selected.id).then((value) => { if (!cancelled) setDetails(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [repositoryPath, selected]);

  useEffect(() => {
    let cancelled = false;
    if (!repositoryPath) return;
    api.worktreeSummaries(repositoryPath).then((value) => { if (!cancelled) setWorktrees(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [repositoryPath, commits]);

  const loadedRefsFor = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!repositoryPath) { setTags([]); setStashes([]); return; }
    // Tags and stashes only: the quick form scans no working tree.
    api.refGroups(repositoryPath, true).then((value) => {
      if (!cancelled) {
        setTags(value.tags);
        setStashes(value.stashes);
      }
    }).catch(() => {
      if (!cancelled && loadedRefsFor.current !== repositoryPath) { setTags([]); setStashes([]); }
    });
    loadedRefsFor.current = repositoryPath;
    return () => { cancelled = true; };
  }, [repositoryPath, refreshKey]);

  useBack(phone && Boolean(diffFile), () => setDiffFile(null));
  useEffect(() => { if (!showDiff) setDiffFile(null); }, [showDiff]);
  const compareSides = (() => {
    if (!compareWith || !selected) return null;
    const a = commits.findIndex((commit) => commit.id === selected.id);
    const b = commits.findIndex((commit) => commit.id === compareWith.id);
    const [older, newer] = a > b ? [selected, compareWith] : [compareWith, selected];
    return compareSwapped ? { from: newer, to: older } : { from: older, to: newer };
  })();
  const wip = worktrees.filter((worktree) => !worktree.isMain && (worktree.dirtyCount > 0 || worktree.conflictCount > 0));
  // Commit takes the free space; every other column has a stored width. When
  // the list is narrow, SHA, Changes, Author and Date give way (in that
  // order) so the commit message stays readable instead of the row scrolling.
  const { hidden, squeezed } = hiddenHistoryColumns(columns, columns.refs + graphColWidth, gridWidth, showChanges);
  // The Branch / Tag column widens by itself for the row with the most labels,
  // using only room the commit text can spare; no other column gives way for it.
  // Dragging its edge sets a fixed width, a double-click on the edge brings this back.
  const refsSpare = gridWidth - (columns.refs + graphColWidth + COMMIT_COMFORT + COLUMN_DROP_ORDER.reduce((sum, column) => sum + (!hidden.has(column) ? columns[column] : 0), 0));
  const refsWidth = refsAuto && !phone && gridWidth > 0 ? autoRefsWidth(columns.refs, refsNeeded, refsSpare) : columns.refs;
  const resizeRefs = (delta: number) => {
    if (refsAutoRef.current) { refsAutoRef.current = false; setRefsAuto(false); localStorage.setItem(REFS_AUTO_STORAGE, "0"); resizeColumn("refs", refsWidth - columns.refs + delta); }
    else resizeColumn("refs", delta);
  };
  const resetRefs = () => { refsAutoRef.current = true; setRefsAuto(true); localStorage.removeItem(REFS_AUTO_STORAGE); resetColumn("refs"); };
  const shown = (column: OptionalColumn) => (phone ? column === "author" || column === "date" : !hidden.has(column));
  const gridTemplate = `${refsWidth}px ${graphColWidth}px minmax(${COMMIT_MIN}px, 1fr)${shown("author") ? ` ${columns.author}px` : ""}${shown("date") ? ` ${columns.date}px` : ""}${shown("changes") ? ` ${columns.changes}px` : ""}${shown("sha") ? ` ${columns.sha}px` : ""}`;
  const gridMinWidth = refsWidth + graphColWidth + COMMIT_MIN + COLUMN_DROP_ORDER.reduce((sum, column) => sum + (shown(column) ? columns[column] : 0), 0);
  // On a phone a row has two lines (phone.css): graph | refs, author, date under the subject.
  const rowStyle = phone ? { gridTemplateColumns: `${phoneGraphWidth}px auto minmax(0, 1fr) auto` } : { gridTemplateColumns: gridTemplate, minWidth: gridMinWidth };
  const contextMenuStyle = contextMenu ? {
    left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 244)),
    top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 330)),
  } : undefined;

  return (
    <div className="ux-history-view" style={{ gridTemplateColumns: `minmax(380px, 1fr) 6px minmax(260px, ${inspectorWidth}px)` }}>
      <section className="ux-history-list" aria-label="Commit history">
        <header className="ux-view-toolbar">
          <div><h2>History</h2><span>{commits.length} commits in window{historyHasNewer || historyHasMore ? " · paged" : ""}{filteredCommits !== null ? ` · ${activeCommits.length} match${searchDescription ? ` (${searchDescription})` : ""}` : ""}</span></div>
          <div className="ux-history-toolbar-actions">
            <label className={`ux-search-field${filterBusy ? " is-busy" : ""}`}>
              <Icon name="search" />
              <input
                value={query}
                onChange={onFilterChange}
                onKeyDown={onFilterKeyDown}
                placeholder={filterMode === "path" ? "Filter by path · all refs" : filterMode === "author" ? "Filter by author · all refs" : "Search · author: path: contents: since: type:merge -message:"}
                title="Operators: author: committer: message: -message: path: contents: since: until: type:merge|nomerge sha: ref:"
                aria-label="Filter commits"
              />
            </label>
            <div className="ux-view-menu">
              <button type="button" className={`ux-button${viewCustomized ? " is-active" : ""}`} aria-expanded={viewMenuOpen} onClick={() => setViewMenuOpen((value) => !value)} title="Highlight, scope, branch visibility and columns">
                <Icon name="eye" />View{viewCustomized ? " •" : ""}<Icon name="chevronDown" />
              </button>
              {viewMenuOpen && <>
                <button type="button" className="ux-context-backdrop" aria-label="Close view options" onClick={() => { setViewMenuOpen(false); setRefMenuOpen(false); }} />
                <div className="ux-view-popover" role="dialog" aria-label="View options">
                  <div className="ux-view-field"><span>Highlight</span>
                    <div className="ux-highlight-modes" role="group" aria-label="Graph highlight mode">
                      <button type="button" className={highlightMode === "all" ? " is-active" : ""} onClick={() => setHighlight("all")} title="Show all lanes in full color">All</button>
                      <button type="button" className={highlightMode === "current" ? " is-active" : ""} disabled={!currentBranch} onClick={() => setHighlight("current")} title={`Highlight ${currentBranch?.name ?? "the current branch"}'s first-parent chain`}>Branch</button>
                      <button type="button" className={highlightMode === "selected" ? " is-active" : ""} disabled={!selected} onClick={() => setHighlight("selected")} title="Highlight the selected commit's first-parent chain">Selected</button>
                      <button type="button" className={highlightMode === "fork" ? " is-active" : ""} disabled={!headSha} onClick={() => setHighlight("fork")} title={forkInfo?.base ? `Commits on ${currentBranch?.name ?? "HEAD"} since it forked from ${forkInfo.base}; older history is dimmed` : "Dim history before the current branch's fork point"}>Fork</button>
                    </div>
                  </div>
                  <div className="ux-view-field"><span>Show</span>
                    <select className="ux-filter-mode" value={graphScope} onChange={(event) => setScope(event.target.value as GraphScope)} aria-label="Graph scope" title="Show the complete graph or focus one branch">
                      <option value="all">All branches</option>
                      <option value="current" disabled={!currentBranch}>Current branch</option>
                      {branches.filter((branch) => !branch.remote).map((branch) => <option key={branch.name} value={`branch:${branch.name}`}>{branch.name}</option>)}
                    </select>
                  </div>
                  <div className="ux-view-field"><span>Plain search matches</span>
                    <select className="ux-filter-mode" value={filterMode} onChange={(event) => setFilterMode(event.target.value as FilterMode)} aria-label="Filter mode" title="Which field to search">
                      <option value="message">message</option>
                      <option value="author">author</option>
                      <option value="path">path</option>
                    </select>
                  </div>
                  <div className="ux-view-field"><span>Columns</span>
                    <label className="ux-check-row"><input type="checkbox" checked={showChanges} onChange={(event) => { setShowChanges(event.target.checked); localStorage.setItem("chrono.history.changes", event.target.checked ? "on" : "off"); }} />Changes</label>
                    <label className="ux-check-row"><input type="checkbox" checked={relativeDates} onChange={(event) => { setRelativeDates(event.target.checked); localStorage.setItem("chrono.history.relativeDates", event.target.checked ? "on" : "off"); }} />Relative dates</label>
                    {squeezed.length > 0 && <small className="ux-view-note">Widen the list to see {squeezed.map((column) => COLUMN_LABELS[column]).join(", ")}.</small>}
                  </div>
                  <div className="ux-view-field"><span>Branches</span>
                    <div className="ux-ref-visibility">
                      <button type="button" className={`ux-button${hiddenRefs.length ? " is-active" : ""}`} aria-label="Reference visibility" aria-expanded={refMenuOpen} onClick={() => setRefMenuOpen((open) => !open)} title="Hide or solo local and remote branches">
                        Refs{hiddenRefs.length ? ` · ${hiddenRefs.length} hidden` : ""}
                      </button>
                      {refMenuOpen && <div className="ux-ref-menu" role="dialog" aria-label="Reference visibility">
                        <header><strong>Reference visibility</strong><span>{hiddenRefs.length ? `${hiddenRefs.length} hidden` : "All visible"}</span></header>
                        <div className="ux-ref-menu-actions">
                          <button type="button" className="ux-button" onClick={() => persistHiddenRefs([])}>Show all</button>
                          <button type="button" className="ux-button" disabled={!currentBranch} onClick={() => { if (currentBranch) soloRef(currentBranch); }}>Solo current</button>
                        </div>
                        <div className="ux-ref-list">
                          {refBranches.map((branch) => {
                            const key = referenceKey(branch);
                            return <label key={key} title={`${branch.remote ? "Remote" : "Local"} ref ${branch.name}`}>
                              <input type="checkbox" checked={!hiddenRefs.includes(key)} onChange={() => toggleRef(branch)} />
                              <span>{branch.remote ? "↗" : "●"} {branch.name}</span>
                              <code>{branch.target.slice(0, 8)}</code>
                            </label>;
                          })}
                          {!refBranches.length && <span className="ux-help-text">No branch refs were found.</span>}
                        </div>
                      </div>}
                    </div>
                  </div>
                </div>
              </>}
            </div>
          </div>
        </header>

        {contextMenu && <>
          <button type="button" className="ux-context-backdrop" aria-label="Close commit menu" onClick={() => setContextMenu(null)} />
          <div className="ux-commit-context-menu" role="menu" aria-label={`Actions for ${contextMenu.commit.subject}`} style={contextMenuStyle}>
            <header><strong>{contextMenu.commit.subject}</strong><code>{contextMenu.commit.id.slice(0, 8)}</code></header>
            <button type="button" role="menuitem" disabled={actionBusy || !onCopyCommit} onClick={() => runContextAction(() => onCopyCommit?.(contextMenu.commit.id))}>Copy SHA</button>
            <button type="button" role="menuitem" disabled={actionBusy || !onCommitAction} onClick={() => runContextAction(() => onCommitAction?.("cherry-pick", contextMenu.commit))}>Cherry-pick</button>
            <button type="button" role="menuitem" disabled={actionBusy || !onCommitAction} onClick={() => runContextAction(() => onCommitAction?.("revert", contextMenu.commit))}>Revert</button>
            <button type="button" role="menuitem" disabled={actionBusy || !onCreateBranchAt} onClick={() => runContextAction(() => onCreateBranchAt?.(contextMenu.commit))}>Create branch here</button>
            <button type="button" role="menuitem" disabled={actionBusy || !onCreateTagAt} onClick={() => runContextAction(() => onCreateTagAt?.(contextMenu.commit))}>Create tag here</button>
            <button type="button" role="menuitem" disabled={actionBusy || !onMoveTagHere || !tags.some((tag) => tag.target !== contextMenu.commit.id)} title="Also: drag a tag from the Branch / Tag column onto a commit" onClick={() => runContextAction(() => onMoveTagHere?.(contextMenu.commit))}>Move a tag here…</button>
            {extraActions.length > 0 && <div className="ux-context-divider" />}
            {extraActions.map((action) => (
              <button key={action.id} type="button" role="menuitem" className={action.danger ? "is-danger" : undefined} disabled={actionBusy || action.disabled} onClick={() => runContextAction(() => action.onSelect(contextMenu.commit))}>{action.label}</button>
            ))}
            <div className="ux-context-divider" />
            <span className="ux-context-label">Reset current branch to this commit</span>
            <button type="button" role="menuitem" disabled={actionBusy || !onResetTo} onClick={() => runContextAction(() => onResetTo?.(contextMenu.commit, "soft"))}>Reset soft</button>
            <button type="button" role="menuitem" disabled={actionBusy || !onResetTo} onClick={() => runContextAction(() => onResetTo?.(contextMenu.commit, "mixed"))}>Reset mixed</button>
            <button type="button" role="menuitem" className="is-danger" disabled={actionBusy || !onResetTo} onClick={() => runContextAction(() => onResetTo?.(contextMenu.commit, "hard"))}>Reset hard</button>
          </div>
        </>}

        {wip.length > 0 && <div className="ux-wip-strip" aria-label="Working changes across worktrees">
          <span className="ux-wip-label">WIP</span>
          {wip.map((worktree) => (
            <button
              type="button"
              className={`ux-wip-item${worktree.conflictCount ? " has-conflicts" : ""}`}
              key={worktree.path}
              title={onOpenWorktree ? `Open worktree ${worktree.path}` : worktree.path}
              disabled={!onOpenWorktree || openingWorktree !== null}
              onClick={async () => {
                if (!onOpenWorktree || openingWorktree !== null) return;
                setOpeningWorktree(worktree.path);
                try { await onOpenWorktree(worktree.path); }
                finally { setOpeningWorktree(null); }
              }}
            >
              <Icon name="worktree" />
              <span><strong>{worktree.branch || "Detached HEAD"}{worktree.isMain ? " · current" : ""}</strong><small>{openingWorktree === worktree.path ? "opening…" : `${worktree.conflictCount ? `${worktree.conflictCount} conflicts · ` : ""}${worktree.dirtyCount} changed`}</small></span>
            </button>
          ))}
        </div>}

        {wipNode && wipNode.count > 0 && (
          <button type="button" className={`gk-wip-row${wipNode.selected ? " is-selected" : ""}${wipNode.conflicts ? " has-conflicts" : ""}`} onClick={wipNode.onSelect} aria-pressed={wipNode.selected} title="Uncommitted changes — click to stage and commit">
            <span className="gk-wip-node" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 28 28"><circle cx="14" cy="14" r="8" /></svg></span>
            <span className="gk-wip-label">// WIP</span>
            <span className="gk-wip-meta">{wipNode.branch ? <>on <b>{wipNode.branch}</b> · </> : null}{wipNode.count} file{wipNode.count === 1 ? "" : "s"} changed{wipNode.conflicts ? ` · ${wipNode.conflicts} conflicted` : ""}</span>
            <span className="gk-wip-hint">Click to review &amp; commit</span>
          </button>
        )}

        {overlay}
        {!inspector && compareSides && compareFile && (
          <CommitCompareDiff repositoryPath={repositoryPath} from={compareSides.from.id} to={compareSides.to.id} file={compareFile} onClose={() => setCompareFile(null)} />
        )}

        {diffFile && details && details.files.some((file) => file.path === diffFile) && (() => {
          const file = details.files.find((candidate) => candidate.path === diffFile)!;
          return <section className="ux-history-diff-dock" aria-label={`Diff for ${file.path}`}>
            <div className="ux-history-diff-title"><strong>Diff above History</strong><span title={file.path}>{file.path}</span><button type="button" className="ux-icon-button" onClick={() => setDiffFile(null)} title="Close diff" aria-label="Close diff">✕</button></div>
            <CommitDiffView repositoryPath={repositoryPath} commit={selected?.id ?? ""} file={file.path} additions={file.additions} deletions={file.deletions} binary={file.binary} onClose={() => setDiffFile(null)} />
          </section>;
        })()}

        <div ref={historyGridRef} className={`ux-commit-grid${showChanges ? " show-changes" : ""}`} aria-label="Commit history list" onScroll={updateHistoryViewport}>
          <div className="ux-commit-grid-header" style={rowStyle}>
            <span>Branch / Tag<ColumnGrip label="Resize branch and tag column" onDelta={resizeRefs} onReset={resetRefs} /></span>
            <span>Graph<ColumnGrip label="Resize graph column" onDelta={(delta) => applyGraphWidth(graphColWidth + delta)} onReset={() => applyGraphWidth(0)} /></span>
            {/* Commit fills the free space, so its edge moves the Author column's left side. */}
            <span>Commit<ColumnGrip label="Resize commit column" onDelta={(delta) => resizeColumn("author", -delta)} onReset={() => resetColumn("author")} /></span>
            {shown("author") && <span>Author<ColumnGrip label="Resize author column" onDelta={(delta) => resizeColumn("author", delta)} onReset={() => resetColumn("author")} /></span>}
            {shown("date") && <span>Date<ColumnGrip label="Resize date column" onDelta={(delta) => resizeColumn("date", delta)} onReset={() => resetColumn("date")} /></span>}
            {shown("changes") && <span>Changes<ColumnGrip label="Resize changes column" onDelta={(delta) => resizeColumn("changes", delta)} onReset={() => resetColumn("changes")} /></span>}
            {shown("sha") && <span>SHA<ColumnGrip label="Resize SHA column" onDelta={(delta) => resizeColumn("sha", delta)} onReset={() => resetColumn("sha")} /></span>}
          </div>
          <div className="ux-commit-rows" style={rowStyle}>
            {historyHasNewer && !filteredCommits && (
              <div className="ux-history-load-more ux-history-load-more--top">
                <button type="button" className="ux-button" disabled={historyLoading || !onLoadNewer} onClick={() => { if (onLoadNewer) void onLoadNewer(); }}>
                  {historyLoadingDirection === "newer" ? "Loading newer commits…" : "Load newer commits"}
                </button>
                <small>Newer graph pages are outside the bounded history window.</small>
              </div>
            )}
            {historyRowViewport.topSpacer > 0 && <div className="ux-history-virtual-spacer" style={{ height: historyRowViewport.topSpacer }} aria-hidden="true" />}
            {display.slice(historyRowViewport.start, historyRowViewport.end).map((entry, relativeIndex) => {
              const displayIndex = historyRowViewport.start + relativeIndex;
              if (entry.kind === "elided") {
                return (
                  <div key={`elided-${displayIndex}`} className="ux-commit-row ux-elided-row" style={rowStyle} aria-hidden="true">
                    <span className="ux-ref-cell" />
                    <span className={`ux-graph-cell${graphClipped ? " is-clipped" : ""}`} style={{ width: phone ? phoneGraphWidth : graphColWidth }}>
                      <svg className="ux-graph-svg" width={graphWidthPx} height={rowH} viewBox={`0 0 ${graphWidthPx} ${rowH}`}>
                        {entry.throughLanes.map((lane) => (
                          <line key={lane} className="ux-graph-line ux-graph-line--dashed" x1={laneX(lane)} y1={0} x2={laneX(lane)} y2={rowH} style={{ stroke: "var(--ux-text-3)" }} />
                        ))}
                        {entry.throughLanes.length === 0 && <line className="ux-graph-line ux-graph-line--dashed" x1={0} y1={rowH / 2} x2={graphWidthPx} y2={rowH / 2} style={{ stroke: "var(--ux-text-3)" }} />}
                      </svg>
                    </span>
                    <span className="ux-elided-label">{entry.count} more commit{entry.count === 1 ? "" : "s"} hidden by filter</span>
                    {shown("author") && <span />}
                    {shown("date") && <span />}
                    {shown("changes") && <span />}
                    {shown("sha") && <code />}
                  </div>
                );
              }
              const { item } = entry;
              const commit = item.commit;
              const isSelected = selected?.id === commit.id;
              const isHead = headSha === commit.id;
              const isDimmed = highlight !== null && !highlight.has(commit.id);
              const stat = stats.get(commit.id);
              const refTags = commitRefTags(commit.id, branches, headSha, tags, stashes, worktrees);
              return (
                <div
                  key={commit.id}
                  className={`ux-commit-row${item.isMerge ? " is-merge" : ""}${isSelected ? " is-selected" : ""}${compareWith?.id === commit.id ? " is-compared" : ""}${isDimmed ? " is-dimmed" : ""}${tagDropRow === commit.id ? " is-tag-drop" : ""}`}
                  style={{ ...rowStyle, ["--lane" as string]: item.color }}
                  onDragOver={canMoveTags ? (event) => {
                    if (!event.dataTransfer.types.includes(TAG_DRAG_TYPE)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    if (tagDropRow !== commit.id) setTagDropRow(commit.id);
                  } : undefined}
                  onDragLeave={canMoveTags ? (event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTagDropRow((current) => (current === commit.id ? null : current)); } : undefined}
                  onDrop={canMoveTags ? (event) => {
                    const name = event.dataTransfer.getData(TAG_DRAG_TYPE);
                    setTagDropRow(null);
                    if (!name) return;
                    event.preventDefault();
                    if (tags.some((tag) => tag.name === name && tag.target === commit.id)) return; // dropped where it already is
                    void onMoveTag!(name, commit);
                  } : undefined}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  aria-label={`${item.isMerge ? "Merge commit" : "Commit"} ${commit.subject}, by ${commit.authorName}, ${formatDate(commit.authoredAt)}${refTags.length ? `, refs ${refTags.map((tag) => tag.name).join(", ")}` : ""}${isHead ? ", HEAD" : ""}${signatures.get(commit.id) && signatures.get(commit.id)!.status !== "N" ? `, ${SIGNATURE_LABEL[signatures.get(commit.id)!.status]?.text ?? "signed"}` : ""}`}
                  onClick={(event) => {
                    if ((event.ctrlKey || event.metaKey) && selected && selected.id !== commit.id && !inspector) {
                      setCompareWith(commit);
                      setCompareFile(null);
                      return;
                    }
                    setCompareWith(null);
                    setCompareFile(null);
                    onSelect(commit);
                  }}
                  onDoubleClick={onCheckoutCommit && !phone ? (event) => {
                    if (actionBusy || (event.target as HTMLElement).closest("button, a, input, .ux-graph-resize")) return;
                    window.getSelection()?.removeAllRanges();
                    void onCheckoutCommit(commit, refTags);
                  } : undefined}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    if (!phone) onSelect(commit); // there it would open the commit's page
                    setContextMenu({ commit, x: event.clientX, y: event.clientY });
                  }}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(commit);
                    }
                  }}
                >
                  <RefTagCell tags={refTags} color={item.color} width={phone ? Math.round(window.innerWidth * 0.46) : refsWidth} onCheckout={onCheckoutRef && !actionBusy ? (tag) => void onCheckoutRef(tag) : undefined} canDragTags={canMoveTags} />
                  <span className={`ux-graph-cell${graphClipped ? " is-clipped" : ""}`} style={{ width: phone ? phoneGraphWidth : graphColWidth }} aria-label={item.isMerge ? `${commit.parents.length} parents` : "Commit"}>
                    <RowGraph item={item} isHead={isHead} highlight={highlight} hasRefs={refTags.length > 0} svgWidth={graphWidthPx} rowH={rowH} bandWidth={phone ? phoneGraphWidth : graphColWidth} />
                    <span
                      className="ux-graph-resize"
                      title="Drag to resize the graph column (or use ←/→)"
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="Resize graph column"
                      tabIndex={0}
                      onClick={(event) => event.stopPropagation()}
                      onPointerDown={startGraphResize}
                      onPointerMove={moveGraphResize}
                      onPointerUp={stopGraphResize}
                      onPointerCancel={stopGraphResize}
                      onKeyDown={keyGraphResize}
                    />
                  </span>
                  <span className="ux-commit-subject">
                    <span className="ux-commit-subject-text"><Linkified text={commit.subject} rules={autolinkRules} /></span>
                    <SignatureBadge info={signatures.get(commit.id)} compact />
                  </span>
                  {/* The node in the graph already carries the author's initials. */}
                  {shown("author") && <span className="gk-author-cell" title={`${commit.authorName} <${commit.authorEmail}>`}><span>{commit.authorName}</span></span>}
                  {shown("date") && <span className="ux-date-cell" title={formatDateLong(commit.authoredAt)}>{relativeDates ? relativeDate(commit.authoredAt) : formatDate(commit.authoredAt)}</span>}
                  {shown("changes") && <span className="ux-change-cell" title={stat ? `${stat.filesChanged} file${stat.filesChanged === 1 ? "" : "s"}, +${stat.additions}, -${stat.deletions}` : "Loading changes…"}>{stat ? <><b>+{stat.additions}</b><i>−{stat.deletions}</i><small>{stat.filesChanged}</small></> : <small>…</small>}</span>}
                  {shown("sha") && <code>{commit.id.slice(0, 8)}</code>}
                </div>
              );
            })}
            {historyRowViewport.bottomSpacer > 0 && <div className="ux-history-virtual-spacer" style={{ height: historyRowViewport.bottomSpacer }} aria-hidden="true" />}
            {!display.length && (
              <div className="ux-empty-state">
                {hiddenRefs.length >= refBranches.length && refBranches.length > 0
                  ? "All branch refs are hidden. Open Refs to show one or more branches."
                  : filterBusy
                  ? "Filtering…"
                  : `No commits match ${filterMode === "path" ? "path" : filterMode === "author" ? "author" : "message"} “${query.trim()}” (searched all refs).`}
              </div>
            )}
            {historyHasMore && !filteredCommits && (
              <div className="ux-history-load-more">
                <button type="button" className="ux-button" disabled={historyLoading || !onLoadMore} onClick={() => { if (onLoadMore) void onLoadMore(); }}>
                  {historyLoadingDirection === "older" ? "Loading older commits…" : "Load older commits"}
                </button>
                <small>Older graph pages replace the oldest page when the window is full.</small>
              </div>
            )}
          </div>
        </div>
      </section>

      <SplitHandle label="Resize commit inspector" onDelta={(delta) => resizeInspector(-delta)} />

      <aside className={`ux-inspector${inspector ? " gk-inspector-override" : ""}`} aria-label="Commit details">
        {inspector ? inspector : compareSides ? (
          <CommitCompareInspector repositoryPath={repositoryPath} from={compareSides.from} to={compareSides.to} openFile={compareFile} onOpenFile={setCompareFile} onSwap={() => setCompareSwapped((value) => !value)} onClose={() => { setCompareWith(null); setCompareFile(null); }} />
        ) : selected ? <>
          <header className="ux-inspector-header"><span className="ux-eyebrow">Selected commit</span><h2>{selected.subject}</h2></header>
          <dl className="ux-metadata-list"><dt>Commit</dt><dd><code>{selected.id}</code></dd><dt>Author</dt><dd>{selected.authorName}<small>{selected.authorEmail}</small></dd><dt>Date</dt><dd>{formatDate(selected.authoredAt)}</dd><dt>Parents</dt><dd>{selected.parents.length ? selected.parents.map((parent) => <code key={parent}>{parent.slice(0, 10)}</code>) : "Root commit"}</dd>{signatures.get(selected.id)?.status && signatures.get(selected.id)!.status !== "N" ? <><dt>Signed</dt><dd><SignatureBadge info={signatures.get(selected.id)} /></dd></> : null}</dl>
          <div className="ux-inspector-quick" role="toolbar" aria-label="Commit actions">
            <button type="button" className="ux-button compact" disabled={actionBusy || !onCommitAction} onClick={() => { if (onCommitAction) void onCommitAction("cherry-pick", selected); }}>Cherry-pick</button>
            <button type="button" className="ux-button compact" disabled={actionBusy || !onCommitAction} onClick={() => { if (onCommitAction) void onCommitAction("revert", selected); }}>Revert</button>
            <button type="button" className="ux-button compact" disabled={actionBusy || !onCreateBranchAt} onClick={() => { if (onCreateBranchAt) void onCreateBranchAt(selected); }}>Branch here</button>
            <button type="button" className="ux-button compact" aria-label="More commit actions" title="More commit actions (also on right-click in the graph)" onClick={(event) => fileMenu.open(event, [
              { id: "copy", label: "Copy SHA", icon: "copy", disabled: !onCopyCommit, onSelect: () => { if (onCopyCommit) void onCopyCommit(selected.id); } },
              { id: "tag", label: "Create tag here…", icon: "tag", disabled: actionBusy || !onCreateTagAt, onSelect: () => { if (onCreateTagAt) void onCreateTagAt(selected); } },
              { id: "move-tag", label: "Move a tag here…", icon: "tag", disabled: actionBusy || !onMoveTagHere || !tags.some((tag) => tag.target !== selected.id), onSelect: () => { if (onMoveTagHere) void onMoveTagHere(selected); } },
              { kind: "separator", id: "s" },
              { id: "soft", label: "Reset soft to here — keep changes staged", disabled: actionBusy || !onResetTo, onSelect: () => { if (onResetTo) void onResetTo(selected, "soft"); } },
              { id: "mixed", label: "Reset mixed to here — keep working copy", disabled: actionBusy || !onResetTo, onSelect: () => { if (onResetTo) void onResetTo(selected, "mixed"); } },
              { id: "hard", label: "Reset hard to here — discard changes", danger: true, disabled: actionBusy || !onResetTo, onSelect: () => { if (onResetTo) void onResetTo(selected, "hard"); } },
            ], selected.id.slice(0, 8))}>More<Icon name="chevronDown" /></button>
          </div>
          <section className="ux-inspector-section">
            <div className="ux-section-title"><strong>Changes</strong><span>{details ? `${details.files.length} file${details.files.length === 1 ? "" : "s"} · +${details.additions} −${details.deletions}` : "Loading…"}</span></div>
            {details ? (
              <>
                <div className="ux-commit-file-list">{details.files.map((file, index) => {
                  const isDiffOpen = diffFile === file.path;
                  return (
                    <button key={`${file.path}-${index}`} type="button" className={`ux-commit-file-row${isDiffOpen ? " is-open" : ""}`} title={`${file.path} — click to ${isDiffOpen ? "close" : "view"} diff · right-click for more`} onClick={() => setDiffFile(isDiffOpen ? null : file.path)} aria-expanded={isDiffOpen}
                      onContextMenu={(event) => fileMenu.open(event, [
                        { id: "diff", label: isDiffOpen ? "Close diff" : "View diff", icon: "diff", onSelect: () => setDiffFile(isDiffOpen ? null : file.path) },
                        { id: "restore", label: "Restore this version to the working tree", icon: "history", disabled: !onRestoreFile, onSelect: () => onRestoreFile?.(selected.id, file.path) },
                        { id: "restore-parent", label: "Restore the version before this commit", icon: "undo", disabled: !onRestoreFile || !selected.parents.length, onSelect: () => onRestoreFile?.(`${selected.id}^`, file.path) },
                        { id: "copy", label: "Copy path", icon: "copy", onSelect: () => { void navigator.clipboard?.writeText(file.path); } },
                      ], file.path)}>
                      <span title={file.path}>{file.path}</span>
                      {file.binary ? <small>binary</small> : <small><b>+{file.additions ?? 0}</b><i>−{file.deletions ?? 0}</i></small>}
                    </button>
                  );
                })}</div>
                {diffFile && <div className="ux-diff-docked-hint">The selected diff is pinned above History.</div>}
              </>
            ) : <div className="ux-empty-state compact">Loading commit details…</div>}
          </section>
          {details?.body && details.body.trim() !== details.subject.trim() && <section className="ux-inspector-section"><div className="ux-section-title"><strong>Message</strong></div><pre className="ux-commit-body"><Linkified text={details.body} rules={autolinkRules} /></pre></section>}
          <CommitExtras repositoryPath={repositoryPath} sha={selected.id} signature={signatures.get(selected.id)} />
          {fileMenu.element}
        </> : <div className="ux-empty-state">Select a commit to inspect it.</div>}
      </aside>
    </div>
  );
}
