// The languages the user writes in: the desktop app's spell checker underlines
// by them, and the text check tells the model. Empty: worked out automatically.
import { useEffect, useState } from "react";

const KEY = "chrono.writingLanguages";
// Where the browser cannot say which dictionaries it has.
const COMMON = ["bg", "cs", "da", "de", "el", "en-GB", "en-US", "es", "et", "fi", "fr", "he", "hr", "hu", "id", "it", "ja", "ko", "lt", "lv", "nb", "nl", "pl", "pt-BR", "pt-PT", "ro", "ru", "sk", "sl", "sr", "sv", "tr", "uk", "vi", "zh"];

function stored(): string[] {
  try { const value = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown; return Array.isArray(value) ? value.filter((code): code is string => typeof code === "string") : []; } catch { return []; }
}

export function languageName(code: string): string {
  try { return new Intl.DisplayNames([navigator.language, "en"], { type: "language" }).of(code) ?? code; } catch { return code; }
}

export function useWritingLanguages() {
  const [chosen, setChosen] = useState<string[]>(stored);
  const [available, setAvailable] = useState<string[]>(COMMON);
  useEffect(() => {
    void window.chronoDesktop?.spellLanguages?.(chosen).then((state) => { if (state.available.length) setAvailable(state.available); }).catch(() => undefined);
  }, [chosen]);
  const choose = (next: string[]) => { localStorage.setItem(KEY, JSON.stringify(next)); setChosen(next); };
  return { chosen, choose, available: [...available].sort((a, b) => languageName(a).localeCompare(languageName(b))) };
}
