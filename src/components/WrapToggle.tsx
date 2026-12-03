import { useEffect, useState } from "react";
import { getDisplayPrefs, setDisplayPrefs } from "../displayPrefs";

// Wrap long lines in diffs, or scroll sideways (issue #19). One switch for
// every diff view, the same as Settings → Display → wrap diffs; Alt+Z flips it.

const EVENT = "chrono:wrap-diffs";

export function toggleWrapDiffs(): void {
  const prefs = getDisplayPrefs();
  setDisplayPrefs({ ...prefs, wrapDiffs: !prefs.wrapDiffs });
  window.dispatchEvent(new Event(EVENT));
}

if (typeof window !== "undefined") {
  window.addEventListener("keydown", (event) => {
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "z" || event.key === "Z")) {
      event.preventDefault();
      toggleWrapDiffs();
    }
  });
}

export function WrapToggle({ compact = true }: { compact?: boolean }) {
  const [wrap, setWrap] = useState(() => getDisplayPrefs().wrapDiffs);
  useEffect(() => {
    const update = () => setWrap(getDisplayPrefs().wrapDiffs);
    window.addEventListener(EVENT, update);
    return () => window.removeEventListener(EVENT, update);
  }, []);
  return (
    <button type="button" className={`ux-button${compact ? " compact" : ""} wrap-toggle${wrap ? " is-active" : ""}`} aria-pressed={wrap} title={wrap ? "Long lines wrap; click to scroll sideways instead (Alt+Z)" : "Long lines scroll sideways; click to wrap them (Alt+Z)"} onClick={toggleWrapDiffs}>
      ↩ Wrap
    </button>
  );
}
