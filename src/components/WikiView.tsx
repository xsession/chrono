// The repository's wiki (GitHub, GitLab, Gitea: "<repository>.wiki.git").
// Read the pages, edit them with a preview, save (a commit in the wiki) and
// publish (push). The wiki is a Git repository of its own, kept inside this
// repository's Git directory; it can be opened in Chrono like any other.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { api } from "../api";
import type { WikiPage, WikiStatus } from "../types";
import { findPage, newPageFile, wikiLinks } from "../wikiText";
import { openUrl } from "../githubContext";
import { pushToast } from "../toastBus";
import { askConfirm, askText } from "./DialogHost";
import { renderHelp } from "./HelpDialog";
import { Icon } from "./Icon";

type Props = { repositoryPath: string; onOpenRepository: (path: string) => void };

const clean = (reason: unknown) => String(reason).replace(/^Error: /, "");

export function WikiView({ repositoryPath, onOpenRepository }: Props) {
  const [status, setStatus] = useState<WikiStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null); // the text being edited; null when reading
  const [message, setMessage] = useState("");
  const [filter, setFilter] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);

  const act = useCallback(async (label: string, action: () => Promise<WikiStatus>): Promise<WikiStatus | null> => {
    setPending(label);
    setError(null);
    try { const next = await action(); setStatus(next); return next; }
    catch (reason) { setError(clean(reason)); return null; }
    finally { setPending(null); }
  }, []);

  useEffect(() => {
    setStatus(null); setFile(null); setText(null); setDraft(null); setError(null);
    void act("load", () => api.wikiStatus(repositoryPath));
  }, [repositoryPath, act]);

  const pages = status?.pages ?? [];
  // Home opens first.
  useEffect(() => { if (status?.cloned && !file && pages.length) setFile(pages[0].file); }, [status, file, pages]);
  const page = pages.find((item) => item.file === file) ?? null;
  const isNew = Boolean(file) && !page;

  useEffect(() => {
    if (!file || !status?.cloned) { setText(null); return; }
    if (!pages.some((item) => item.file === file)) { setText(""); return; } // a page not saved yet
    let cancelled = false;
    setText(null);
    api.wikiPage(repositoryPath, file).then((next) => { if (!cancelled) setText(next.text); }).catch((reason) => { if (!cancelled) setError(clean(reason)); });
    return () => { cancelled = true; };
  }, [repositoryPath, file, status?.cloned, pages.length]);

  const editing = draft !== null;
  const changed = editing && draft !== (text ?? "");
  const leave = async (): Promise<boolean> => !changed || askConfirm("Leave the page", "Your edits to this page are not saved yet and would be lost.", { confirm: "Discard edits", danger: true });
  const open = async (next: string) => {
    if (next === file || !(await leave())) return;
    setDraft(null); setMessage(""); setFile(next);
    bodyRef.current?.scrollTo({ top: 0 });
  };

  const html = useMemo(() => {
    const source = editing ? draft! : text;
    if (source === null) return "";
    return page && !page.markdown ? "" : renderHelp(wikiLinks(source));
  }, [text, draft, editing, page]);

  const linkClicked = (event: ReactMouseEvent<HTMLDivElement>) => {
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-anchor]");
    if (!link) return;
    event.preventDefault();
    const anchor = link.dataset.anchor ?? "";
    if (!anchor.startsWith("wiki:")) { document.getElementById(`help-${anchor}`)?.scrollIntoView({ block: "start" }); return; }
    const name = anchor.slice(5);
    const target = findPage(pages, name);
    if (target) { void open(target.file); return; }
    void askConfirm("Page not written yet", `There is no page “${name.replace(/-/g, " ")}” in the wiki. Create it?`, { confirm: "Create the page" }).then((yes) => { if (yes) void create(name.replace(/-/g, " ")); });
  };

  const create = async (given?: string) => {
    if (!(await leave())) return;
    const title = given ?? (await askText("New wiki page", "Title", "", { confirm: "Create" }))?.trim();
    if (!title) return;
    const next = newPageFile(title);
    if (!next) { pushToast("That title has no usable characters for a file name.", "error"); return; }
    if (pages.some((item) => item.file.toLowerCase() === next.toLowerCase())) { setDraft(null); setFile(pages.find((item) => item.file.toLowerCase() === next.toLowerCase())!.file); return; }
    setFile(next); setText(""); setDraft(`# ${title}\n\n`); setMessage("");
  };

  const save = async (publish: boolean) => {
    if (!file || draft === null) return;
    const saved = await act("save", () => api.wikiSave(repositoryPath, file, draft, message.trim() || null));
    if (!saved) return;
    setText(draft.endsWith("\n") || !draft ? draft : `${draft}\n`); setDraft(null); setMessage("");
    if (publish) { if (await act("publish", () => api.wikiPush(repositoryPath))) pushToast("Wiki published", "success"); }
    else pushToast("Saved in the wiki. Publish to send it.", "success", 4000);
  };
  const remove = async () => {
    if (!page || !(await askConfirm("Delete the page", `Delete “${page.title}” from the wiki? It stays in the wiki's history, and is gone for readers once you publish.`, { confirm: "Delete", danger: true }))) return;
    setDraft(null);
    if (await act("delete", () => api.wikiDelete(repositoryPath, page.file))) setFile(null);
  };
  const update = async () => {
    if (!(await leave())) return;
    setDraft(null);
    const next = await act("update", () => api.wikiPull(repositoryPath));
    if (next && file && next.pages.some((item) => item.file === file)) api.wikiPage(repositoryPath, file).then((fresh) => setText(fresh.text)).catch(() => undefined);
  };

  const busy = pending !== null;
  if (!status) return <div className="ux-wiki is-empty"><div className="ux-empty-state large"><Icon name="info" /><strong>{error ?? "Looking for the wiki…"}</strong></div></div>;

  if (!status.cloned) {
    return (
      <div className="ux-wiki is-empty">
        <div className="ux-empty-state large">
          <Icon name="info" />
          <strong>{status.url ? "The wiki of this repository" : "This repository has no remote"}</strong>
          {status.url
            ? <span>The wiki is a Git repository of its own at <code>{status.url}</code>. Chrono keeps a copy inside this repository's Git directory, outside the working copy.</span>
            : <span>A wiki belongs to a repository on GitHub, GitLab or Gitea. Add a remote first.</span>}
          {error && <p className="ux-wiki-error" role="alert">{error}</p>}
          <div className="ux-wiki-setup">
            <button type="button" className="ux-primary-button" disabled={busy || !status.url} onClick={() => void act("setup", () => api.wikiSetup(repositoryPath))}>{pending === "setup" ? "Getting the wiki…" : "Get the wiki"}</button>
            {status.webUrl && <button type="button" className="ux-button" onClick={() => openUrl(status.webUrl!)}>Open it in the browser</button>}
          </div>
        </div>
      </div>
    );
  }

  const shown = pages.filter((item) => !filter.trim() || item.title.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <div className="ux-wiki">
      <aside className="ux-wiki-pages" aria-label="Wiki pages">
        <header>
          <div><span className="ux-eyebrow">Wiki</span><strong>{pages.length} page{pages.length === 1 ? "" : "s"}</strong></div>
          <button type="button" className="ux-icon-button" title="New page" aria-label="New page" disabled={busy} onClick={() => void create()}><Icon name="plus" /></button>
        </header>
        <input type="search" placeholder="Find a page" value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Find a page" />
        <nav>
          {isNew && file && <button type="button" className="is-active is-new">{file.replace(/\.md$/, "").replace(/-/g, " ")}<em>new</em></button>}
          {shown.map((item) => (
            <button key={item.file} type="button" className={`${item.file === file ? "is-active" : ""}${item.special ? " is-special" : ""}`} title={item.file} onClick={() => void open(item.file)}>{item.title}</button>
          ))}
          {!shown.length && <small>No page matches.</small>}
        </nav>
      </aside>

      <main className="ux-wiki-main">
        <header className="ux-wiki-toolbar">
          <div>
            <h2>{page?.title ?? (file ? file.replace(/\.md$/, "").replace(/-/g, " ") : "Wiki")}</h2>
            <small>{status.ahead ? `${status.ahead} change${status.ahead === 1 ? "" : "s"} saved here, not published yet` : "Everything here is published"}{status.behind ? ` · ${status.behind} newer change${status.behind === 1 ? "" : "s"} to get` : ""}{status.dirty ? ` · ${status.dirty} file${status.dirty === 1 ? "" : "s"} changed outside Chrono` : ""}</small>
          </div>
          <div className="ux-wiki-actions">
            {!editing && file && text !== null && (!page || page.markdown || true) && <button type="button" className="ux-button" disabled={busy} onClick={() => setDraft(text ?? "")}><Icon name="edit" />Edit</button>}
            {!editing && page && <button type="button" className="ux-button" disabled={busy} onClick={() => void remove()}>Delete</button>}
            <button type="button" className="ux-button" disabled={busy} title="Gets what others wrote; your saved changes stay on top" onClick={() => void update()}><Icon name="download" />{pending === "update" ? "Updating…" : "Update"}</button>
            <button type="button" className={status.ahead ? "ux-primary-button compact" : "ux-button"} disabled={busy || !status.ahead} title="Sends your saved changes to the wiki" onClick={() => void act("publish", () => api.wikiPush(repositoryPath)).then((done) => { if (done) pushToast("Wiki published", "success"); })}><Icon name="upload" />{pending === "publish" ? "Publishing…" : `Publish${status.ahead ? ` ${status.ahead}` : ""}`}</button>
            {status.webUrl && <button type="button" className="ux-button" title={status.webUrl} onClick={() => openUrl(status.webUrl!)}>Browser</button>}
            <button type="button" className="ux-button" title={`The wiki is a repository of its own: open it for its history, branches and conflicts\n${status.dir}`} onClick={() => onOpenRepository(status.dir)}>Open as repository</button>
          </div>
        </header>
        {error && <div className="ux-inline-error" role="alert"><Icon name="warning" /><span>{error}</span></div>}

        {editing ? (
          <div className="ux-wiki-edit">
            <div className="ux-wiki-edit-bar">
              <input type="text" value={message} onChange={(event) => setMessage(event.target.value)} placeholder={`What changed (optional): “${isNew ? "Create" : "Update"} ${page?.title ?? file?.replace(/\.md$/, "").replace(/-/g, " ")}”`} aria-label="What changed" />
              <button type="button" className="ux-button" disabled={busy} onClick={() => { setDraft(null); if (isNew) setFile(null); }}>Cancel</button>
              <button type="button" className="ux-button" disabled={busy || (!changed && !isNew)} title="A commit in the wiki; nothing is sent yet" onClick={() => void save(false)}>{pending === "save" ? "Saving…" : "Save"}</button>
              <button type="button" className="ux-primary-button compact" disabled={busy || (!changed && !isNew)} onClick={() => void save(true)}>Save &amp; publish</button>
            </div>
            <div className="ux-wiki-edit-panes">
              <textarea value={draft ?? ""} spellCheck onChange={(event) => setDraft(event.target.value)} aria-label="Page text" placeholder="Write the page in Markdown. [[Another Page]] links to it." />
              <div className="help-body ux-wiki-body" onClick={linkClicked} aria-label="Preview">{page && !page.markdown ? <pre>{draft}</pre> : <div dangerouslySetInnerHTML={{ __html: html }} />}</div>
            </div>
          </div>
        ) : (
          <div className="help-body ux-wiki-body" ref={bodyRef} onClick={linkClicked}>
            {text === null ? <p className="ux-wiki-loading">{file ? "Loading…" : "Choose a page."}</p>
              : page && !page.markdown ? <pre>{text}</pre>
              : text.trim() ? <div dangerouslySetInnerHTML={{ __html: html }} />
              : <p className="ux-wiki-loading">This page is empty. Edit it to write something.</p>}
          </div>
        )}
      </main>
    </div>
  );
}
