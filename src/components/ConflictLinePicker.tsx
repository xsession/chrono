import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { pickRows, pickedText, type PickRow } from "../mergeView";

type Props = {
  title: string;
  current: string;
  incoming: string;
  labels: { current: string; incoming: string };
  onApply: (text: string) => void;
  onClose: () => void;
};

const WORD: Record<PickRow["from"], string> = { both: "both", current: "yours", incoming: "theirs" };

/** One conflict with both sides lined up: take or leave every line on its own.
 *  Click a line, drag over several, or shift-click for a range; the picked
 *  lines, top to bottom, are exactly what replaces the conflict. */
export function ConflictLinePicker({ title, current, incoming, labels, onApply, onClose }: Props) {
  const [incomingFirst, setIncomingFirst] = useState(false);
  // Both orders hold the same row objects, so the choice survives a swap.
  // Made once: another conflict gets another picker (see its key).
  const [orders] = useState(() => {
    const normal = pickRows(current, incoming);
    const rest = { both: normal.filter((row) => row.from === "both"), current: normal.filter((row) => row.from === "current"), incoming: normal.filter((row) => row.from === "incoming") };
    const next = { both: 0, current: 0, incoming: 0 };
    return { normal, swapped: pickRows(current, incoming, true).map((row) => rest[row.from][next[row.from]++]) };
  });
  const rows = incomingFirst ? orders.swapped : orders.normal;
  // Lines both sides have are in unless you take them out.
  const [picked, setPicked] = useState<ReadonlySet<PickRow>>(() => new Set(orders.normal.filter((row) => row.from === "both")));
  const anchor = useRef<PickRow | null>(null);
  const painting = useRef<boolean | null>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const stop = () => { painting.current = null; };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => { window.removeEventListener("pointerup", stop); window.removeEventListener("pointercancel", stop); };
  }, []);

  const set = (targets: PickRow[], on: boolean) => setPicked((before) => {
    const after = new Set(before);
    for (const row of targets) if (on) after.add(row); else after.delete(row);
    return after;
  });
  const press = (row: PickRow, shift: boolean) => {
    const from = anchor.current ? rows.indexOf(anchor.current) : -1;
    if (shift && from >= 0) {
      const to = rows.indexOf(row);
      set(rows.slice(Math.min(from, to), Math.max(from, to) + 1), picked.has(anchor.current!));
      return;
    }
    anchor.current = row;
    set([row], !picked.has(row));
  };
  const down = (event: PointerEvent, row: PickRow) => {
    if (event.button !== 0) return;
    if (!event.shiftKey) painting.current = !picked.has(row);
    // Touch keeps sending events to the first row otherwise.
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    press(row, event.shiftKey);
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>, row: PickRow, index: number) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); onApply(pickedText(rows, picked)); return; }
    if (event.key === " " || event.key === "Enter") { event.preventDefault(); press(row, event.shiftKey); return; }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    list.current?.querySelectorAll<HTMLElement>("[role=checkbox]")[index + step]?.focus();
  };
  const sideButton = (side: "current" | "incoming") => {
    const mine = rows.filter((row) => row.from === side);
    const all = mine.length > 0 && mine.every((row) => picked.has(row));
    return <button type="button" className={`ux-button side-${side}`} disabled={!mine.length} title={labels[side]} onClick={() => set(mine, !all)}><i className="ux-side-dot" />{all ? "None of" : "All"} {WORD[side]}</button>;
  };
  const count = rows.filter((row) => picked.has(row)).length;

  return (
    <div className="ux-line-picker">
      <header>
        <strong>{title}</strong>
        {sideButton("current")}
        {sideButton("incoming")}
        <button type="button" className="ux-button" title="Which side comes first where the two differ" onClick={() => setIncomingFirst((value) => !value)}>{incomingFirst ? "Theirs" : "Yours"} first ⇅</button>
        <small>Click, drag or shift-click lines</small>
        <button type="button" className="ux-primary-button compact" title="Replaces this conflict with the picked lines (Ctrl+Enter)" onClick={() => onApply(pickedText(rows, picked))}>{count ? `Use ${count} line${count === 1 ? "" : "s"}` : "Leave all lines out"}</button>
        <button type="button" className="ux-button" onClick={onClose}>Cancel</button>
      </header>
      <div className="ux-line-picker-rows" ref={list} role="group" aria-label={`${title}: lines to keep`}>
        <div className="ux-line-picker-inner">
          {rows.map((row, index) => (
            <div
              key={index}
              role="checkbox"
              aria-checked={picked.has(row)}
              aria-label={`${WORD[row.from]}: ${row.text.trim() || "empty line"}`}
              tabIndex={0}
              className={`ux-pick-row${row.from === "both" ? "" : ` side-${row.from}`}${picked.has(row) ? " is-picked" : ""}`}
              onPointerDown={(event) => down(event, row)}
              onPointerEnter={() => { if (painting.current !== null) set([row], painting.current); }}
              onKeyDown={(event) => keyDown(event, row, index)}
            >
              <i /><em>{WORD[row.from]}</em><span>{row.text.replace(/\r?\n$/, "") || " "}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
