// Reading mode and link clicks. Reading is the same EditorView, not editable, with live preview on every line: no
// HTML rendering of note text, so no script surface, and offsets stay 1:1 for remote carets. A rendered link (outside
// the line being edited, or anywhere in Reading mode) opens on a plain click; Mod-click opens a link anywhere.
// Every open goes through the URI allowlist (http, https, mailto); javascript:, data: and obsidian:// never open.
import { type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { uriVerdict } from "../../../plugin/src/shared/shield";

export function readingMode(on: boolean): Extension {
  return on ? [EditorView.editable.of(false), EditorView.editorAttributes.of({ class: "g-reading" })] : [];
}

/** Mod-click on raw Markdown: find the link under the pointer in the line's text. */
const LINK_RE = /\]\(\s*<?([^\s)>]+)>?[^)\n]*\)|<((?:https?|mailto):[^\s>]+)>|((?:https?:\/\/|mailto:)[^\s<>()[\]"']+)/g;
export function linkAt(text: string, offset: number): string | null {
  for (const m of text.matchAll(LINK_RE)) {
    const from = m.index ?? 0;
    if (offset < from || offset > from + m[0].length) continue;
    return m[1] ?? m[2] ?? m[3] ?? null;
  }
  return null;
}

export function openExternal(href: string): boolean {
  if (uriVerdict(href) !== "external") return false;
  createEl("a", { attr: { href, target: "_blank", rel: "noreferrer noopener", referrerpolicy: "no-referrer" } }).click();
  return true;
}

export interface LinkOptions {
  /** a [[wikilink]] target; opens that file when it is in the share */
  openWiki: (target: string) => void;
  /** a task box was clicked at this position */
  toggleTask: (pos: number) => void;
}

export function linkClicks(o: LinkOptions): Extension {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      const t = e.target as HTMLElement;
      if (e.button !== 0) return false;
      const task = t.closest<HTMLInputElement>("input.g-lp-task");
      if (task) {
        e.preventDefault();
        o.toggleTask(Number(task.dataset.task));
        return true;
      }
      const rendered = t.closest<HTMLElement>("[data-href],[data-wiki]");
      if (rendered && view.dom.contains(rendered)) {
        e.preventDefault();
        if (rendered.dataset.wiki) o.openWiki(rendered.dataset.wiki);
        else if (rendered.dataset.href) openExternal(rendered.dataset.href);
        return true;
      }
      if (!(e.metaKey || e.ctrlKey)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null) return false;
      const line = view.state.doc.lineAt(pos);
      const href = linkAt(line.text, pos - line.from);
      if (!href) return false;
      e.preventDefault();
      openExternal(href);
      return true;
    },
  });
}
