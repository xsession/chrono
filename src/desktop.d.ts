interface Window {
  chronoDesktop?: {
    pickDirectory(): Promise<string | null>;
    platform: string;
    /** GitKraken RE §11.2 — invoke a registered saga from the desktop shell. */
    invokeSaga?(name: string, payload?: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }>;
    /** Subscribe to chrono:// deep links forwarded by the main process. Returns an unsubscribe fn. */
    onDeepLink?(callback: (uri: string) => void): () => void;
    /** Spell check as you type in these languages (none: the system's and English). */
    spellLanguages?(languages: string[]): Promise<{ available: string[]; active: string[] }>;
    /** Restart Chrono (after an update). */
    relaunch?(): Promise<void>;
    /** Quit Chrono (a Windows installer or macOS disk image takes over). */
    quit?(): Promise<void>;
  };
}
