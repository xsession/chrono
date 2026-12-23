import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { aiSourceLabel } from "../../aiSource";
import { applyCorrections, corrections, type Correction } from "../../proofread";
import { languageName, useWritingLanguages } from "../../writingLanguages";

type Props = { text: string; onText: (text: string) => void; disabled?: boolean };
type Checked = { text: string; corrected: string; by: string };

const keyOf = (item: Correction) => `${item.before}\u0000${item.after}`;

/** Spelling and grammar check of a commit message, in any language the AI
 *  model knows: every correction is accepted or ignored on its own. */
export function ProofreadBar({ text, onText, disabled }: Props) {
  const { chosen, choose, available } = useWritingLanguages();
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(new Set());
  const [handled, setHandled] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(text);
  latest.current = text;

  // The result belongs to the text that was checked, with the corrections taken so far.
  useEffect(() => { setChecked((value) => (value && value.text !== text ? null : value)); setNotice(null); }, [text]);

  const check = async () => {
    setChecking(true); setNotice(null); setChecked(null); setIgnored(new Set()); setHandled(false);
    const asked = text;
    try {
      const result = await api.proofread(asked, chosen);
      if (latest.current !== asked) setNotice("The message changed while it was being checked: check it again.");
      else if (result.corrected === null) setNotice(result.notice ?? "The text was not checked.");
      else if (corrections(asked, result.corrected) === null) setNotice("The AI model answered with a different text instead of a corrected one; nothing was changed. A larger model may do better.");
      else setChecked({ text: asked, corrected: result.corrected, by: aiSourceLabel(result.source ?? "", result.model) });
    } catch (error) {
      setNotice(String(error).replace(/^Error: /, ""));
    } finally {
      setChecking(false);
    }
  };
  const found = checked && checked.text === text ? (corrections(text, checked.corrected) ?? []).filter((item) => !ignored.has(keyOf(item))) : null;
  const accept = (list: Correction[]) => {
    if (!checked) return;
    const next = applyCorrections(text, list);
    setHandled(true);
    setChecked({ ...checked, text: next });
    onText(next);
  };

  return (
    <div className="gk-proofread">
      <div className="gk-proofread-bar">
        <button type="button" className="gk-link-button" disabled={disabled || checking || !text.trim()} title="Checks spelling and grammar with the AI provider from Settings → AI assistant" onClick={() => void check()}>{checking ? "Checking…" : "Check text"}</button>
        <button type="button" className="gk-link-button" aria-expanded={open} title="The languages you write in" onClick={() => setOpen(!open)}>{chosen.length ? chosen.map(languageName).join(", ") : "Any language"} ▾</button>
        {found && <small role="status">{found.length ? `${found.length} correction${found.length === 1 ? "" : "s"}` : handled ? "Nothing left to review" : "No mistakes found"} · {checked!.by}</small>}
        {found && found.length > 1 && <button type="button" className="gk-link-button" onClick={() => accept(found)}>Fix all</button>}
      </div>
      {open && (
        <div className="gk-proofread-languages" role="group" aria-label="Languages you write in">
          <p>{window.chronoDesktop ? "Misspelled words are underlined as you type in the chosen languages (right-click for suggestions). None chosen: your system's languages and English." : "Tells the check which languages to expect. None chosen: it finds out by itself."}</p>
          <div>
            {available.map((code) => (
              <label key={code}><input type="checkbox" checked={chosen.includes(code)} onChange={(event) => choose(event.target.checked ? [...chosen, code] : chosen.filter((value) => value !== code))} />{languageName(code)}</label>
            ))}
          </div>
        </div>
      )}
      {notice && <p className="gk-proofread-notice" role="status">{notice}</p>}
      {found && found.length > 0 && (
        <ul>
          {found.map((item) => (
            <li key={`${item.start}-${keyOf(item)}`}>
              <span className="gk-proofread-change" title={`${item.before} → ${item.after}`}><del>{item.before}</del> → <ins>{item.after || "(remove)"}</ins></span>
              <small>{item.kind}</small>
              <button type="button" className="gk-link-button" onClick={() => accept([item])}>Fix</button>
              <button type="button" className="gk-link-button" onClick={() => { setHandled(true); setIgnored(new Set([...ignored, keyOf(item)])); }}>Ignore</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
