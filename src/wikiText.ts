// Wiki pages: turning the wiki's own link forms into ones the Markdown
// renderer knows, and finding the page a link means.
import type { WikiPage } from "./types";

const dashed = (name: string) => name.trim().replace(/\s+/g, "-");

/** [[Page]], [[Text|Page]] and links to other pages by name become links
 *  "#wiki:Page-Name"; links to the web and to headings stay as they are. */
export function wikiLinks(text: string): string {
  return text
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, (_, label: string, page: string) => `[${label.trim()}](#wiki:${dashed(page)})`)
    .replace(/\[\[([^\]\n]+)\]\]/g, (_, page: string) => `[${page.trim()}](#wiki:${dashed(page)})`)
    .replace(/(?<!!)\[([^\]\n]+)\]\((?![a-z][a-z0-9+.-]*:|#|\/\/)([^)\s#]+)(#[^)\s]*)?\)/gi, (_, label: string, page: string) => `[${label}](#wiki:${dashed(decodeURIComponent(page).replace(/^\.?\//, "").replace(/\.(md|markdown)$/i, ""))})`);
}

/** The page a "#wiki:Name" link means: by file name, then by title, case ignored. */
export function findPage(pages: WikiPage[], name: string): WikiPage | null {
  const wanted = dashed(name).toLowerCase();
  const stem = (page: WikiPage) => (page.file.split("/").pop() ?? page.file).replace(/\.[^.]+$/, "").toLowerCase();
  return pages.find((page) => stem(page) === wanted) ?? pages.find((page) => dashed(page.title).toLowerCase() === wanted) ?? null;
}

/** The file of a new page with this title; null when the title has nothing usable in it. */
export function newPageFile(title: string): string | null {
  const name = title.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, "-").replace(/^[.-]+/, "");
  return name ? `${name}.md` : null;
}
