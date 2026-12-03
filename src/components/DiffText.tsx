import type { Span } from "../mergeView";

/** A diff line's text with its changed characters marked (hunkSpans). */
export function DiffText({ text, span }: { text: string; span: Span | null | undefined }) {
  if (!span) return <code>{text}</code>;
  return <code>{text.slice(0, span.from)}<mark className="ux-diff-word">{text.slice(span.from, span.to)}</mark>{text.slice(span.to)}</code>;
}
