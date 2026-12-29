import { usePhone } from "../phone";
import { getApiConnection } from "../api";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Terminal } from "xterm";
import "xterm/css/xterm.css";
import { lineAfter, suggest, warning, type GitContext, type Suggestion } from "../gitComplete";

// v6 integrated terminal panel — GitKraken RE §TerminalPanel (create/close/select tabs).
// Each tab is a real PTY on the Chrono backend over WebSocket (/api/terminal/ws);
// xterm.js renders it. Closing the panel kills all sessions.

export interface TerminalPanelHandle {
  createTab: (cwd?: string, command?: string) => void;
  closeActiveTab: () => void;
  selectNextTab: () => void;
  selectPreviousTab: () => void;
  selectTabIndex: (index: number) => void;
}

interface TabInfo { id: string; title: string; }

function wsUrl(): string {
  // Remote (Android companion) connections authenticate with the API token,
  // passed as a query parameter because browsers can't set WebSocket headers.
  const connection = getApiConnection();
  const base = connection.url ? new URL(connection.url) : new URL(window.location.href);
  const proto = base.protocol === "https:" ? "wss" : "ws";
  const token = connection.token ? `?token=${encodeURIComponent(connection.token)}` : "";
  return `${proto}://${base.host}/api/terminal/ws${token}`;
}

/** Keys that an on-screen keyboard does not have. */
const TERMINAL_KEYS: Array<[string, string]> = [["Esc", "\x1b"], ["Tab", "\t"], ["Ctrl+C", "\x03"], ["Ctrl+D", "\x04"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"]];

/** The open repository, for the Git help above the terminal. */
export type TerminalGit = GitContext & { ahead: number; behind: number; changed: number };

type PanelProps = {
  open: boolean;
  /** Out of sight, with its shells running. */
  hidden?: boolean;
  repositoryPath?: string;
  git?: TerminalGit | null;
  /** a commit id in the output was clicked */
  onOpenCommit?: (sha: string) => void;
  /** a Git command was run: what Chrono shows may be out of date */
  onGitCommand?: () => void;
};

export const TerminalPanel = forwardRef<TerminalPanelHandle, PanelProps>(function TerminalPanel({ open, hidden = false, repositoryPath, git = null, onOpenCommit, onGitCommand }, ref) {
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const termsRef = useRef<Map<string, Terminal>>(new Map());
  const createdRef = useRef<Set<string>>(new Set());
  const cwdByTab = useRef<Map<string, string>>(new Map());
  const pendingCommand = useRef(new Map<string, string>());
  const activeRef = useRef<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const tabSeq = useRef(0);

  // The line being typed in each tab, as far as it can be followed (null: not known).
  const lines = useRef(new Map<string, string | null>());
  const [typed, setTyped] = useState<string | null>("");
  const callbacks = useRef({ onOpenCommit, onGitCommand });
  callbacks.current = { onOpenCommit, onGitCommand };
  const acceptFirst = useRef<() => void>(() => undefined);

  useEffect(() => { activeRef.current = activeId; setTyped(activeId && lines.current.has(activeId) ? lines.current.get(activeId)! : ""); }, [activeId]);

  // Frames sent while the socket is still connecting are queued and flushed
  // on open (previously the first tab's "create" could be dropped).
  const outbox = useRef<string[]>([]);
  const send = useCallback((frame: Record<string, unknown>) => {
    const ws = wsRef.current;
    const data = JSON.stringify(frame);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    else if (ws && ws.readyState === WebSocket.CONNECTING) outbox.current.push(data);
  }, []);

  // --- xterm lifecycle ------------------------------------------------------
  const ensureTerm = useCallback((id: string): Terminal | null => {
    let term = termsRef.current.get(id);
    if (term) return term;
    const host = bodyRef.current?.querySelector(`[data-term="${id}"]`);
    if (!host) return null;
    term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", scrollback: 5000 });
    term.open(host as HTMLElement);
    termsRef.current.set(id, term);
    // Keys go to the shell; the line is followed for the Git help above.
    term.onData((data) => {
      send({ type: "input", id, data });
      const before = lines.current.has(id) ? lines.current.get(id)! : "";
      if (/[\r\n]/.test(data) && before !== null && /^\s*git\s/.test(before)) callbacks.current.onGitCommand?.();
      const next = lineAfter(before, data);
      lines.current.set(id, next);
      if (id === activeRef.current) setTyped(next);
    });
    // Ctrl+Space takes the first suggestion.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && event.ctrlKey && event.code === "Space") { acceptFirst.current(); return false; }
      return true;
    });
    // Commit ids in the output open in the graph.
    term.registerLinkProvider({
      provideLinks: (row, done) => {
        const text = term!.buffer.active.getLine(row - 1)?.translateToString(true) ?? "";
        const links = [...text.matchAll(/(?<![0-9a-zA-Z])[0-9a-f]{7,40}(?![0-9a-zA-Z])/g)].filter((match) => /[a-f]/.test(match[0]) && /[0-9]/.test(match[0])).map((match) => ({
          range: { start: { x: match.index! + 1, y: row }, end: { x: match.index! + match[0].length, y: row } },
          text: match[0],
          activate: () => callbacks.current.onOpenCommit?.(match[0]),
        }));
        done(callbacks.current.onOpenCommit && links.length ? links : undefined);
      },
    });
    return term;
  }, [send]);

  const phone = usePhone();
  const fitActive = useCallback(() => {
    const id = activeRef.current;
    if (!id || !bodyRef.current?.clientWidth) return;
    const term = termsRef.current.get(id);
    if (!term) return;
    const cols = Math.max(20, Math.floor(bodyRef.current.clientWidth / 8));
    const rows = Math.max(5, Math.floor((bodyRef.current.clientHeight - 4) / 19));
    term.resize(cols, rows);
    send({ type: "resize", id, cols, rows });
  }, [send]);

  // --- WebSocket (one per panel; PTY sessions are keyed by tab id) ----------
  useEffect(() => {
    if (!open) return;
    const ws = new WebSocket(wsUrl());
    wsRef.current = ws;
    ws.onopen = () => { for (const data of outbox.current.splice(0)) ws.send(data); };
    ws.onmessage = (event: MessageEvent) => {
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(String(event.data)); } catch { return; }
      if (frame.type === "ready") {
        const id = String(frame.id);
        const command = pendingCommand.current.get(id);
        if (command) { pendingCommand.current.delete(id); setTimeout(() => send({ type: "input", id, data: `${command}\r` }), 150); }
        ensureTerm(id)?.focus();
        fitActive();
      } else if (frame.type === "output") {
        termsRef.current.get(String(frame.id))?.write(String(frame.data ?? ""));
      } else if (frame.type === "exit") {
        const id = String(frame.id);
        termsRef.current.get(id)?.write(`\r\n\x1b[90m[process exited with code ${String(frame.code)}]\x1b[0m\r\n`);
      } else if (frame.type === "error" && activeRef.current) {
        termsRef.current.get(activeRef.current)?.write(`\r\n\x1b[31m${String(frame.message ?? "terminal error")}\x1b[0m\r\n`);
      }
    };
    return () => {
      for (const id of Array.from(termsRef.current.keys())) {
        send({ type: "close", id });
        termsRef.current.get(id)?.dispose();
      }
      termsRef.current.clear();
      createdRef.current.clear();
      try { ws.close(); } catch { /* already closed */ }
      wsRef.current = null;
    };
  }, [open, ensureTerm, fitActive, send]);

  // --- tab management --------------------------------------------------------
  const createTab = useCallback((cwd?: string, command?: string) => {
    tabSeq.current += 1;
    const id = `t${Date.now().toString(36)}-${tabSeq.current}`;
    if (cwd) cwdByTab.current.set(id, cwd);
    if (command) pendingCommand.current.set(id, command);
    setTabs((current) => [...current, { id, title: `${cwd ? (cwd.split("/").pop() ?? "shell") : "shell"} #${tabSeq.current}` }]);
    setActiveId(id);
  }, []);

  // Spawn the PTY for every new tab once its host div is rendered.
  useEffect(() => {
    if (!open) return;
    for (const tab of tabs) {
      if (createdRef.current.has(tab.id)) continue;
      createdRef.current.add(tab.id);
      ensureTerm(tab.id);
      send({ type: "create", id: tab.id, cwd: cwdByTab.current.get(tab.id), cols: 100, rows: 30 });
    }
  }, [tabs, open, ensureTerm, send]);

  useEffect(() => { if (activeId) requestAnimationFrame(fitActive); }, [activeId, fitActive]);

  const closeTab = useCallback((id: string) => {
    termsRef.current.get(id)?.dispose();
    termsRef.current.delete(id);
    createdRef.current.delete(id);
    cwdByTab.current.delete(id);
    lines.current.delete(id);
    send({ type: "close", id });
    setTabs((current) => {
      const next = current.filter((tab) => tab.id !== id);
      setActiveId((active) => (active === id ? next[next.length - 1]?.id ?? null : active));
      return next;
    });
  }, [send]);

  // Auto-open a first shell when the panel appears empty.
  useEffect(() => {
    if (open && tabs.length === 0) createTab(repositoryPath || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tabs.length]);

  useImperativeHandle(ref, () => ({
    createTab: (cwd?: string, command?: string) => { createTab(cwd, command); },
    closeActiveTab: () => { const id = activeRef.current; if (id) closeTab(id); },
    selectNextTab: () => setTabs((current) => {
      setActiveId((active) => current[(Math.max(0, current.findIndex((t) => t.id === active)) + 1) % Math.max(1, current.length)].id);
      return current;
    }),
    selectPreviousTab: () => setTabs((current) => {
      setActiveId((active) => current[(Math.max(0, current.findIndex((t) => t.id === active)) - 1 + current.length) % Math.max(1, current.length)].id);
      return current;
    }),
    selectTabIndex: (index: number) => setTabs((current) => { const tab = current[index]; if (tab) setActiveId(tab.id); return current; }),
  }), [open, createTab, closeTab]);

  // The screen turns, and a phone's keyboard takes half of the height.
  useEffect(() => {
    if (!open || !bodyRef.current) return;
    const observer = new ResizeObserver(() => fitActive());
    observer.observe(bodyRef.current);
    return () => observer.disconnect();
  }, [open, fitActive]);

  const suggestions = git && typed !== null ? suggest(typed, git) : [];
  const risk = typed ? warning(typed) : null;
  const take = (suggestion: Suggestion) => {
    const id = activeRef.current;
    if (!id) return;
    send({ type: "input", id, data: suggestion.insert });
    const next = lineAfter(lines.current.has(id) ? lines.current.get(id)! : "", suggestion.insert);
    lines.current.set(id, next);
    setTyped(next);
    termsRef.current.get(id)?.focus();
  };
  acceptFirst.current = () => { if (suggestions[0]) take(suggestions[0]); };

  if (!open) return null;
  const activeIndex = Math.max(0, tabs.findIndex((tab) => tab.id === activeId));

  return (
    <section className="ux-terminal-panel" hidden={hidden} aria-label="Integrated terminal">
      <header className="ux-terminal-tabs">
        {tabs.map((tab, index) => (
          <button key={tab.id} type="button" className={`ux-terminal-tab ${index === activeIndex ? "is-active" : ""}`} onClick={() => setActiveId(tab.id)}>
            <span>{tab.title}</span>
            <i aria-hidden="true" onClick={(event) => { event.stopPropagation(); closeTab(tab.id); }}>×</i>
          </button>
        ))}
        <div className="ux-terminal-actions">
          <button type="button" className="ux-button compact" onClick={() => createTab(repositoryPath || undefined)}>+ New</button>
        </div>
      </header>
      {git && (
        <div className="ux-terminal-git" aria-label="Git help">
          <span className="ux-terminal-git-state" title="The repository open in Chrono">
            <b>{git.current ?? "detached"}</b>
            {git.ahead > 0 && <i title="Commits to push">↑{git.ahead}</i>}
            {git.behind > 0 && <i title="Commits to pull">↓{git.behind}</i>}
            <i className={git.changed ? "is-dirty" : ""}>{git.changed ? `${git.changed} changed` : "clean"}</i>
          </span>
          {risk ? <span className="ux-terminal-git-risk" role="status">⚠ {risk}</span>
            : typed === null ? <span className="ux-terminal-git-note">Suggestions come back on the next line (the line cannot be followed after Tab or the arrow keys).</span>
            : (
              <span className="ux-terminal-git-list">
                {suggestions.map((suggestion, index) => (
                  <button key={suggestion.label} type="button" title={`${suggestion.hint ?? ""}${index === 0 ? "\nCtrl+Space" : ""}`.trim()}
                    onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => take(suggestion)}>
                    <code>{suggestion.label}</code>{suggestion.hint && <small>{suggestion.hint}</small>}
                  </button>
                ))}
              </span>
            )}
          {!risk && suggestions.length > 0 && <kbd className="ux-terminal-git-key" title="Takes the first suggestion">Ctrl+Space</kbd>}
        </div>
      )}
      <div ref={bodyRef} className="ux-terminal-body">
        {tabs.map((tab) => (
          <div key={tab.id} data-term={tab.id} style={{ display: tab.id === activeId ? "block" : "none", width: "100%", height: "100%" }} />
        ))}
      </div>
      {phone && (
        <div className="phone-terminal-keys" role="toolbar" aria-label="Terminal keys">
          {TERMINAL_KEYS.map(([label, data]) => (
            // Keeps the focus, and with it the on-screen keyboard, in the terminal.
            <button key={label} type="button" onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}
              onClick={() => { if (activeId) send({ type: "input", id: activeId, data }); }}>{label}</button>
          ))}
        </div>
      )}
    </section>
  );
});
