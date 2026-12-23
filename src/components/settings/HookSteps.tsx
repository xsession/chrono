import { useEffect, useState } from "react";
import { api } from "../../api";
import { pushToast } from "../../toastBus";
import type { HookStep, HookStepsState, HookSuggestion, StepHook } from "../../types";

type Props = {
  repositoryPath: string;
  busy: boolean;
  run: (label: string, action: () => Promise<unknown>) => Promise<unknown>;
  /** Changes when a hook was changed elsewhere on the page. */
  refresh: number;
  onChanged: () => void;
};

const WHEN: Record<StepHook, string> = { "pre-commit": "Before each commit", "commit-msg": "On the commit message", "pre-push": "Before each push" };
const HOOKS = Object.keys(WHEN) as StepHook[];
type Form = { hook: StepHook; name: string; command: string; files: string; onFiles: boolean; restage: boolean; git: boolean; index: number | null; from: StepHook };
const EMPTY: Form = { hook: "pre-commit", name: "", command: "", files: "", onFiles: false, restage: true, git: false, index: null, from: "pre-commit" };

/** Add formatting, tests and checks to the repository's hooks, ready-made for
 *  what the project uses or with a command of your own. */
export function HookSteps({ repositoryPath, busy, run, refresh, onChanged }: Props) {
  const [state, setState] = useState<HookStepsState | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  useEffect(() => { setForm(null); }, [repositoryPath]);
  useEffect(() => {
    let cancelled = false;
    api.hookSteps(repositoryPath).then((next) => { if (!cancelled) setState(next); }).catch((error) => pushToast(String(error).replace(/^Error: /, ""), "error"));
    return () => { cancelled = true; };
  }, [repositoryPath, refresh]);
  if (!state) return null;

  const stepsFor = (hook: StepHook) => state.hooks.find((entry) => entry.hook === hook)?.steps ?? [];
  const save = (label: string, changes: Array<[StepHook, HookStep[]]>) => run(label, async () => {
    for (const [hook, steps] of changes) setState(await api.saveHookSteps(repositoryPath, hook, steps));
    setForm(null);
    onChanged();
  });
  const add = ({ hook, name, command, files, restage, git }: HookSuggestion, where: StepHook = hook) => {
    const step: HookStep = { name, command, files, restage, git };
    // Formatting comes first, so that the checks see the formatted files.
    const now = stepsFor(where);
    const at = restage ? now.filter((entry) => entry.restage).length : now.length;
    void save(`Add ${name}`, [[where, [...now.slice(0, at), step, ...now.slice(at)]]]);
  };
  const submit = () => {
    if (!form) return;
    const onFiles = form.onFiles && form.hook === "pre-commit";
    const step: HookStep = { name: form.name, command: form.command, git: form.git, ...(onFiles ? { files: form.files.split(/[\s,]+/).filter(Boolean), restage: form.restage } : {}) };
    if (form.index === null) { void save(`Add ${form.name}`, [[form.hook, [...stepsFor(form.hook), step]]]); return; }
    const old = stepsFor(form.from);
    if (form.hook === form.from) void save(`Change ${form.name}`, [[form.hook, old.map((entry, index) => (index === form.index ? step : entry))]]);
    else void save(`Move ${form.name}`, [[form.hook, [...stepsFor(form.hook), step]], [form.from, old.filter((_, index) => index !== form.index)]]);
  };
  const edit = (hook: StepHook, index: number) => {
    const step = stepsFor(hook)[index];
    setForm({ hook, from: hook, index, name: step.name, command: step.command, files: (step.files ?? []).join(" "), onFiles: Boolean(step.files), restage: step.restage ?? false, git: step.git ?? false });
  };
  const blocked = busy || Boolean(state.problem);
  const active = state.hooks.filter((entry) => entry.steps.length);

  return (
    <section className="st-section st-hook-steps">
      <header><div><h3>Run on commit and push</h3><p>Format the staged files, run your tests or check the message automatically. A step that fails stops the commit or push. Works with every Git tool in this repository on this computer.</p></div></header>
      {state.problem && <p className="st-note is-warning">{state.problem}</p>}
      {active.map(({ hook, steps, enabled, own }) => (
        <div key={hook} className="st-hook-group">
          <h4>{WHEN[hook]} <small>{hook}{enabled ? "" : " · turned off below"}{own ? " · the hook that was here before still runs first" : ""}</small></h4>
          <ol>
            {steps.map((step, index) => (
              <li key={`${index}-${step.name}`}>
                <span><strong>{step.name}</strong><code title={step.command}>{step.command.split("\n")[0]}</code>{step.files && <small>{step.files.length ? step.files.join(" ") : "all staged files"}</small>}</span>
                <button type="button" className="ux-button compact" disabled={blocked} onClick={() => edit(hook, index)}>Edit</button>
                <button type="button" className="ux-button compact" disabled={blocked} onClick={() => void save(`Remove ${step.name}`, [[hook, steps.filter((_, other) => other !== index)]])}>Remove</button>
              </li>
            ))}
          </ol>
        </div>
      ))}
      {state.suggestions.length > 0 && (
        <div className="st-hook-group">
          <h4>Ready to add <small>found in this project, and general checks</small></h4>
          <ul>
            {state.suggestions.map((item) => (
              <li key={item.id}>
                <span><strong>{item.name}</strong><code title={item.command}>{item.command.split("\n")[0]}</code><small>{item.note}</small></span>
                <button type="button" className="ux-button compact" disabled={blocked} onClick={() => add(item)}>Add {WHEN[item.hook].replace(/^(Before|On)/, (word) => word.toLowerCase())}</button>
                {item.kind === "test" && <button type="button" className="ux-button compact" disabled={blocked} title="Runs on every commit: best for quick tests" onClick={() => add(item, "pre-commit")}>before each commit</button>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {form ? (
        <form className="st-hook-form" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <div className="st-grid">
            <label>Name<input required maxLength={100} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Run the regression tests" /></label>
            <label>When<select value={form.hook} onChange={(event) => setForm({ ...form, hook: event.target.value as StepHook })}>{HOOKS.map((hook) => <option key={hook} value={hook}>{WHEN[hook]} ({hook})</option>)}</select></label>
            <label className="st-wide">Command<textarea required rows={2} maxLength={4000} className="st-mono" spellCheck={false} value={form.command} onChange={(event) => setForm({ ...form, command: event.target.value })} placeholder={form.onFiles ? "clang-format -i" : "npm run test:regression"} /></label>
          </div>
          {form.hook === "pre-commit" && <label className="st-check"><input type="checkbox" checked={form.onFiles} onChange={(event) => setForm({ ...form, onFiles: event.target.checked })} />Give it the staged files (added to the end of the command)</label>}
          {form.hook === "pre-commit" && form.onFiles && (
            <>
              <label className="st-wide">Only files matching (empty: all)<input value={form.files} onChange={(event) => setForm({ ...form, files: event.target.value })} placeholder="*.ts *.css src/**/*.json" /></label>
              <label className="st-check"><input type="checkbox" checked={form.restage} onChange={(event) => setForm({ ...form, restage: event.target.checked })} />It changes the files: put the result in the commit (partly staged files are left alone)</label>
            </>
          )}
          <p className="st-note">Runs in a shell in the repository's main folder{form.hook === "commit-msg" ? "; \"$1\" is the file with the message" : ""}. On Windows this is the shell that comes with Git.</p>
          <div className="st-row-actions">
            <button type="submit" className="ux-primary-button" disabled={blocked}>{form.index === null ? "Add" : "Save"}</button>
            <button type="button" className="ux-button" onClick={() => setForm(null)}>Cancel</button>
          </div>
        </form>
      ) : <div className="st-row-actions"><button type="button" className="ux-button" disabled={blocked} onClick={() => setForm(EMPTY)}>Add your own command…</button></div>}
    </section>
  );
}
