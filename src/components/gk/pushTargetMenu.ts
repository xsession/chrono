// "Push <branch> to" choices for a repository (the toolbar's Push menu, and
// each submodule's menu): every remote, the one Push uses now checked. Picking
// one pushes there and remembers it for the branch (server: gkOps.pushTarget,
// push with remember).
import { api } from "../../api";
import type { PushTarget } from "../../types";
import type { MenuItem } from "../ContextMenu";

/** Where a remote's URL points, short: "owner/repo" for hosted ones, other hosts as host:path, folders as they are. */
export function shortRemoteUrl(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i.exec(url) ?? /^[^@/\s]+@([^:/]+):(.+)$/.exec(url);
  if (!match || /^file:/i.test(url)) return url;
  const where = match[2].replace(/\.git\/?$/, "");
  return /(^|\.)(github\.com|gitlab\.com|bitbucket\.org)$/i.test(match[1]) ? where : `${match[1]}:${where}`;
}

export function pushTargetItems(target: PushTarget, onPush: (remote: string) => void, minRemotes = 2): MenuItem[] {
  if (!target.branch || target.remotes.length < minRemotes) return [];
  return target.remotes.map((remote): MenuItem => ({
    id: `to-${remote.name}`,
    label: remote.name,
    icon: "upload",
    checked: remote.name === target.pushTo,
    hint: `${shortRemoteUrl(remote.url)}${target.upstream?.startsWith(`${remote.name}/`) ? " · pulls from here" : ""}`,
    onSelect: () => onPush(remote.name),
  }));
}

/** The "Push <branch> to ▸" submenu entry for the repository at `path`, or null. */
export async function pushToSubmenu(path: string, onPush: (remote: string) => void): Promise<MenuItem | null> {
  const target = await api.pushTarget(path).catch(() => null);
  if (!target) return null;
  const items = pushTargetItems(target, onPush, 1);
  return items.length ? { id: "push-to", label: `Push ${target.branch} to`, icon: "upload", submenu: items } : null;
}
