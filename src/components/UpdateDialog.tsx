import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { renderMarkdown } from "../cherry/markdown";
import { withLiveOutput } from "../liveOutput";
import { pushToast } from "../toastBus";
import type { UpdateCheck, UpdateDiff } from "../types";
import { askConfirm } from "./DialogHost";
import { Modal } from "./gk/HostingDialogs";

// "A new Chrono is out": both versions, what changed between them (release
// notes, commits, files) and the button that updates (server/src/updater.ts).

const AUTO_KEY = "chrono.update.auto";
const SKIP_KEY = "chrono.update.skip";
export const autoUpdateCheck = () => localStorage.getItem(AUTO_KEY) !== "0";
const errorText = (error: unknown) => String(error).replace(/^Error: /, "");

const KIND_LABEL: Record<UpdateCheck["installKind"], string> = {
  git: "git checkout",
  appimage: "AppImage",
  deb: "Debian/Ubuntu package",
  rpm: "RPM package",
  pacman: "Arch package",
  "linux-archive": "Linux .tar.gz",
  "windows-installer": "Windows installer",
  "windows-portable": "Windows portable",
  mac: "macOS app",
  server: "server",
};

/** Startup check: shows the dialog when a newer release exists that was not skipped. */
export async function checkOnStartup(show: (check: UpdateCheck) => void): Promise<void> {
  if (!autoUpdateCheck()) return;
  try {
    const check = await api.updateCheck();
    if (check.newer && check.latest && localStorage.getItem(SKIP_KEY) !== check.latest) show(check);
  } catch {
    // offline or rate-limited: try again next start
  }
}

/** From the command palette: always answers. */
export async function checkNow(show: (check: UpdateCheck) => void): Promise<void> {
  try {
    const check = await api.updateCheck(true);
    if (check.newer) show(check);
    else pushToast(`Chrono ${check.current} is the newest version`, "success", 4000);
  } catch (reason) {
    pushToast(errorText(reason), "error", 8000);
  }
}

export function UpdateDialog({ check, onClose }: { check: UpdateCheck; onClose: () => void }) {
  const [tab, setTab] = useState<"notes" | "commits" | "files">("notes");
  const [diff, setDiff] = useState<UpdateDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [auto, setAuto] = useState(autoUpdateCheck);
  const [updating, setUpdating] = useState(false);
  const latest = check.latest ?? "";

  useEffect(() => {
    api.updateDiff(check.current, latest).then(setDiff).catch((reason) => setDiffError(errorText(reason)));
  }, [check.current, latest]);

  // Bare links (GitHub's "Full Changelog: https://…") become markdown links first.
  const linkify = (text: string) => text.replace(/(^|[\s(])(https?:\/\/[^\s)<]+)/g, (_match, before: string, url: string) => `${before}[${url.replace(/^https?:\/\/(www\.)?github\.com\//, "")}](${url})`);
  const notes = useMemo(() => check.releases.map((release) => ({ release, html: renderMarkdown(linkify(release.notes || "No release notes.")) })), [check.releases]);
  const date = check.release ? new Date(check.release.publishedAt).toLocaleDateString() : "";

  const update = async () => {
    setUpdating(true);
    try {
      const result = await withLiveOutput(`Update to Chrono ${latest}`, (streamId) => api.updateInstall(streamId));
      const desktop = window.chronoDesktop;
      if (result.next === "restart") {
        if (desktop?.relaunch) {
          if (await askConfirm("Restart Chrono", `${result.message}. Restart now to use it?`, { confirm: "Restart now" })) await desktop.relaunch();
          else pushToast(`${result.message}; it starts with the next launch`, "success", 8000);
        } else pushToast(`${result.message}. Restart the Chrono server to use it.`, "success", 10000);
      } else if (result.next === "quit") {
        pushToast(result.message, "success", 6000);
        window.setTimeout(() => void desktop?.quit?.(), 1500);
      } else pushToast(result.message, "success", 10000);
      onClose();
    } catch (reason) {
      pushToast(errorText(reason), "error", 12000);
    } finally {
      setUpdating(false);
    }
  };

  return (
    <Modal title="A new version of Chrono is available" icon="download" wide onClose={updating ? () => undefined : onClose} footer={<>
      <label className="up-auto"><input type="checkbox" checked={auto} onChange={(event) => { setAuto(event.target.checked); localStorage.setItem(AUTO_KEY, event.target.checked ? "1" : "0"); }} />Check for updates when Chrono starts</label>
      <span className="tg-spacer" />
      <button type="button" className="ux-button" disabled={updating} onClick={() => { localStorage.setItem(SKIP_KEY, latest); onClose(); }}>Skip this version</button>
      <button type="button" className="ux-button" disabled={updating} onClick={onClose}>Later</button>
      {check.canInstall
        ? <button type="button" className="ux-primary-button" disabled={updating} onClick={() => void update()}>{updating ? "Updating…" : `Update to ${latest}`}</button>
        : check.release && <a className="ux-primary-button" href={check.release.url} target="_blank" rel="noreferrer">Open the release</a>}
    </>}>
      <div className="up-dialog">
        <div className="up-versions">
          <div><small>Installed</small><strong>{check.current}</strong></div>
          <span aria-hidden="true">→</span>
          <div className="is-new"><small>New{date ? ` · ${date}` : ""}</small><strong>{latest}</strong></div>
          <div className="up-summary">
            {check.releases.length > 1 && <span>{check.releases.length} releases</span>}
            {diff && <span>{diff.totalCommits} commit{diff.totalCommits === 1 ? "" : "s"} · {diff.files.length} file{diff.files.length === 1 ? "" : "s"} · <b>+{diff.additions}</b> <i>−{diff.deletions}</i></span>}
          </div>
        </div>
        <p className="up-method"><strong>{KIND_LABEL[check.installKind]}:</strong> {check.method}{check.asset ? ` (${check.asset.name}, ${(check.asset.size / 1024 / 1024).toFixed(0)} MB)` : ""}</p>

        <div className="up-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "notes"} onClick={() => setTab("notes")}>What's new</button>
          <button type="button" role="tab" aria-selected={tab === "commits"} onClick={() => setTab("commits")}>Commits{diff ? ` (${diff.totalCommits})` : ""}</button>
          <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>Files{diff ? ` (${diff.files.length})` : ""}</button>
          {diff && <a className="gk-link-button up-full" href={diff.url} target="_blank" rel="noreferrer">Full diff on GitHub</a>}
        </div>

        <div className="up-body">
          {tab === "notes" && notes.map(({ release, html }) => (
            <section key={release.tag} className="up-release">
              <h3><a href={release.url} target="_blank" rel="noreferrer">{release.name}</a> <small>{new Date(release.publishedAt).toLocaleDateString()}</small></h3>
              <article className="up-notes" dangerouslySetInnerHTML={{ __html: html }} />
            </section>
          ))}
          {tab !== "notes" && !diff && !diffError && <div className="ux-empty-state compact"><i className="ux-spinner" />Comparing {check.current} with {latest}…</div>}
          {tab !== "notes" && diffError && <p className="fk-note">The changes could not be loaded: {diffError}</p>}
          {tab === "commits" && diff && (
            <ol className="up-commits">
              {diff.commits.map((commit) => (
                <li key={commit.sha}>
                  <a href={commit.url} target="_blank" rel="noreferrer"><code>{commit.sha.slice(0, 7)}</code></a>
                  <span>{commit.subject}</span>
                  <small>{commit.author} · {commit.date ? new Date(commit.date).toLocaleDateString() : ""}</small>
                </li>
              ))}
              {diff.totalCommits > diff.commits.length && <li className="fk-note">{diff.totalCommits - diff.commits.length} older commits are on GitHub.</li>}
            </ol>
          )}
          {tab === "files" && diff && (
            <div className="up-files">
              {diff.files.map((file) => {
                const total = file.additions + file.deletions;
                return (
                  <div key={file.path} className="up-file">
                    <span className={`up-file-status is-${file.status}`}>{file.status[0].toUpperCase()}</span>
                    <span className="up-file-path" title={file.path}>{file.path}</span>
                    <span className="up-file-count"><b>+{file.additions}</b> <i>−{file.deletions}</i></span>
                    <span className="up-file-bar" aria-hidden="true">
                      <span className="is-add" style={{ width: `${total ? (file.additions / total) * 100 : 0}%` }} />
                      <span className="is-del" style={{ width: `${total ? (file.deletions / total) * 100 : 0}%` }} />
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
