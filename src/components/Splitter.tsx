import { useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";

// A drag bar between two panes. `vertical` bars sit between side-by-side
// panes and drag left/right; horizontal ones sit between stacked panes and
// drag up/down. The parent owns the size: the bar reports how far it moved
// since the drag started. Arrow keys move it by 16px (64px with Shift);
// double-click resets.

type Props = {
  vertical?: boolean;
  /** Current size of the pane the bar resizes, for screen readers and the drag start. */
  value: number;
  min: number;
  max: number;
  onChange: (size: number) => void;
  onReset?: () => void;
  label: string;
  className?: string;
  /** The pane is after the bar (to its right or below): moving the bar
   *  towards it makes it smaller. */
  invert?: boolean;
};

export function Splitter({ vertical = false, value, min, max, onChange, onReset, label, className = "", invert = false }: Props) {
  const start = useRef<{ pointer: number; size: number } | null>(null);
  const clamp = (size: number) => Math.round(Math.max(min, Math.min(max, size)));

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { pointer: vertical ? event.clientX : event.clientY, size: value };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const delta = (vertical ? event.clientX : event.clientY) - start.current.pointer;
    onChange(clamp(start.current.size + (invert ? -delta : delta)));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    start.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 64 : 16;
    const back = vertical ? "ArrowLeft" : "ArrowUp";
    const forward = vertical ? "ArrowRight" : "ArrowDown";
    const less = invert ? forward : back;
    const more = invert ? back : forward;
    if (event.key === less) { event.preventDefault(); onChange(clamp(value - step)); }
    else if (event.key === more) { event.preventDefault(); onChange(clamp(value + step)); }
    else if (event.key === "Home") { event.preventDefault(); onChange(min); }
    else if (event.key === "End") { event.preventDefault(); onChange(max); }
  };

  return (
    <div
      className={`ux-splitter ${vertical ? "is-vertical" : "is-horizontal"} ${className}`.trim()}
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={`${label} — drag, or use the arrow keys; double-click to reset`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
