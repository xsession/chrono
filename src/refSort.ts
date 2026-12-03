import { useCallback, useEffect, useState } from "react";
import type { MenuItem } from "./components/ContextMenu";

// Sort orders for branch and tag lists (issue #15): the side panel, the
// References view and the Branches view share them, one choice per kind
// of list, remembered across views and sessions.

export type SortMode = "name" | "name-desc" | "newest" | "oldest";
export type SortSection = "local" | "remote" | "tags";
const KEY = "chrono.refs.sort";
const EVENT = "chrono:refs-sort";
export const SORT_LABEL: Record<SortMode, string> = { name: "Name A → Z", "name-desc": "Name Z → A", newest: "Newest first", oldest: "Oldest first" };
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function loadSorts(): Record<SortSection, SortMode> {
  try { return { local: "name", remote: "name", tags: "name", ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Record<SortSection, SortMode>>) }; }
  catch { return { local: "name", remote: "name", tags: "name" }; }
}

export const time = (iso: string | undefined | null) => (iso ? Date.parse(iso) || 0 : 0);

export function compareBy(mode: SortMode, a: { name: string; time: number }, b: { name: string; time: number }): number {
  switch (mode) {
    case "name-desc": return collator.compare(b.name, a.name);
    case "newest": return b.time - a.time || collator.compare(a.name, b.name);
    case "oldest": return a.time - b.time || collator.compare(a.name, b.name);
    default: return collator.compare(a.name, b.name);
  }
}

/** A sorted copy of refs that have a name and an ISO date. */
export function sortRefs<T extends { name: string; date?: string | null }>(mode: SortMode, refs: T[], name: (ref: T) => string = (ref) => ref.name): T[] {
  return [...refs].sort((a, b) => compareBy(mode, { name: name(a), time: time(a.date) }, { name: name(b), time: time(b.date) }));
}

/** The shared sort choices; every view follows a change made in any of them. */
export function useRefSorts() {
  const [sorts, setSorts] = useState(loadSorts);
  useEffect(() => {
    const update = () => setSorts(loadSorts());
    window.addEventListener(EVENT, update);
    return () => window.removeEventListener(EVENT, update);
  }, []);
  const setSort = useCallback((section: SortSection, mode: SortMode) => {
    const next = { ...loadSorts(), [section]: mode };
    localStorage.setItem(KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(EVENT));
  }, []);
  const sortMenu = useCallback((section: SortSection): MenuItem[] => (Object.keys(SORT_LABEL) as SortMode[]).map((mode) => ({ id: `sort-${mode}`, label: SORT_LABEL[mode], checked: sorts[section] === mode, onSelect: () => setSort(section, mode) })), [sorts, setSort]);
  return { sorts, setSort, sortMenu };
}
