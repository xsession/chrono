// Phone layout: which screens get it, and the back button. The rules are in
// phone.css and hang on <html class="is-phone">, so that this file is the only
// place that decides what a phone is.
import { useEffect, useRef, useSyncExternalStore } from "react";

// Narrow screens; used by touch also unfolded foldables, upright tablets, and
// phones held sideways. That last one asks for the height of the screen: the
// on-screen keyboard makes the window low, and must not turn a tablet into a phone.
const query = window.matchMedia("(max-width: 720px), (max-width: 1100px) and (pointer: coarse), (max-device-height: 500px) and (pointer: coarse)");

// Room for two pages side by side. Asks for the height of the device, because the
// on-screen keyboard makes the window low and must not change the layout.
const wideQuery = window.matchMedia("(min-width: 600px) and (min-device-height: 500px)");

export function applyPhoneClass(): void {
  // Runs again when the phone is turned, folded or unfolded.
  const apply = () => {
    document.documentElement.classList.toggle("is-phone", query.matches);
    document.documentElement.classList.toggle("is-two-pane", query.matches && wideQuery.matches);
  };
  apply();
  query.addEventListener("change", apply);
  wideQuery.addEventListener("change", apply);
}

const useQuery = (list: MediaQueryList): boolean => useSyncExternalStore(
  (changed) => { list.addEventListener("change", changed); return () => list.removeEventListener("change", changed); },
  () => list.matches,
);
export const usePhone = (): boolean => useQuery(query);
/** A phone layout with two panes: an unfolded foldable or an upright tablet. */
export function useTwoPane(): boolean {
  const phone = usePhone();
  return useQuery(wideQuery) && phone;
}

const handlers: Array<() => void> = [];

/** While `active`, the back button runs `handler`; what was opened last goes first. */
export function useBack(active: boolean, handler: () => void): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!active) return;
    const entry = () => latest.current();
    handlers.push(entry);
    return () => { handlers.splice(handlers.indexOf(entry), 1); };
  }, [active]);
}

const LAYERS = ".gk-menu-backdrop, .ux-context-backdrop, .ux-modal-backdrop, .ux-confirm-backdrop";

/** One step back: closes the topmost menu or dialog, else the page that was
 *  opened last. False when there is nothing left to close. */
export function goBack(): boolean {
  const layers = document.querySelectorAll<HTMLElement>(LAYERS);
  const top = layers[layers.length - 1];
  if (top) {
    // Escape closes most of them; a press beside the dialog the rest.
    const inside = top.contains(document.activeElement) ? document.activeElement! : top.querySelector("button, input, [tabindex]") ?? top;
    inside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    window.setTimeout(() => {
      if (!top.isConnected) return;
      top.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      if (top instanceof HTMLButtonElement) top.click();
    }, 60);
    return true;
  }
  const handler = handlers[handlers.length - 1];
  handler?.();
  return Boolean(handler);
}

// Called by the Android app (MainActivity.java) for its back button or gesture.
declare global { interface Window { chronoBack?: () => boolean } }
window.chronoBack = goBack;
