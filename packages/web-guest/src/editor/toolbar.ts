// Formatting toolbar and selection bar for writers. One toolbar element: sticky under the bar with a fine pointer,
// pinned above the software keyboard with a coarse one (visualViewport). Buttons act on pointerdown and cancel the
// default, so the editor keeps focus and selection. Undo and redo go to the engine's UndoManager through the binding.
import type { StateCommand } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { cycleHeading, insertLink, toggleLinePrefix, toggleWrap } from "./commands";

export type Action = StateCommand | "undo" | "redo";
export interface Tool { id: string; label: string; keys?: string; glyph: string; action: Action }

const mod = "Ctrl/⌘+";
export const TOOLS: Tool[] = [
  { id: "bold", label: "Bold", keys: `${mod}B`, glyph: "B", action: toggleWrap("**") },
  { id: "italic", label: "Italic", keys: `${mod}I`, glyph: "I", action: toggleWrap("*") },
  { id: "strike", label: "Strikethrough", keys: `${mod}Shift+X`, glyph: "S", action: toggleWrap("~~") },
  { id: "heading", label: "Heading", glyph: "H", action: cycleHeading },
  { id: "list", label: "List", glyph: "list", action: toggleLinePrefix("- ") },
  { id: "numbered", label: "Numbered list", glyph: "numbered", action: toggleLinePrefix("1. ") },
  { id: "task", label: "Task", keys: `${mod}Enter`, glyph: "task", action: toggleLinePrefix("- [ ] ") },
  { id: "quote", label: "Quote", glyph: "quote", action: toggleLinePrefix("> ") },
  { id: "code", label: "Code", keys: `${mod}E`, glyph: "code", action: toggleWrap("`") },
  { id: "link", label: "Link", keys: `${mod}K`, glyph: "link", action: insertLink },
  { id: "undo", label: "Undo", keys: `${mod}Z`, glyph: "undo", action: "undo" },
  { id: "redo", label: "Redo", keys: `${mod}Shift+Z`, glyph: "redo", action: "redo" },
];

// 16 px line icons on a 16 grid, stroke only
const PATHS: Record<string, string> = {
  list: "M6 4h8M6 8h8M6 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01",
  numbered: "M7 4h7M7 8h7M7 12h7M2 3l1-.5V6M2 9.5c.5-.7 2-.7 2 .2 0 .8-2 1.3-2 2.3h2",
  task: "M2.5 3.5h4v4h-4zM3.5 5.5l1 1 1.5-2M9 5.5h5M2.5 10h4v4h-4zM9 12h5",
  quote: "M3 3v10M7 5h7M7 8h7M7 11h4",
  code: "M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5",
  link: "M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1",
  undo: "M5 3 2 6l3 3M2 6h7.5a3.5 3.5 0 0 1 0 7H7",
  redo: "M11 3l3 3-3 3M14 6H6.5a3.5 3.5 0 0 0 0 7H9",
};
function icon(glyph: string): Element {
  const path = PATHS[glyph];
  if (!path) return createSpan({ cls: `g-tool-glyph g-tool-${glyph.toLowerCase()}`, text: glyph });
  const ns = "http://www.w3.org/2000/svg";
  const svg = activeDocument.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "g-tool-icon");
  const p = activeDocument.createElementNS(ns, "path");
  p.setAttribute("d", path);
  svg.appendChild(p);
  return svg;
}

export function button(tool: Tool, run: (a: Action) => void): HTMLButtonElement {
  const b = createEl("button", { cls: "g-tool", attr: { type: "button", "aria-label": tool.label, title: tool.keys ? `${tool.label} (${tool.keys})` : tool.label, "data-tool": tool.id } });
  b.appendChild(icon(tool.glyph));
  // pointerdown, not click: the editor keeps focus and the selection the action needs
  b.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    run(tool.action);
  });
  // keyboard users: Enter or Space on a focused button
  b.addEventListener("click", (e) => { if (e.detail === 0) run(tool.action); });
  return b;
}

export function toolbar(run: (a: Action) => void): HTMLElement {
  const bar = createDiv({ cls: "g-toolbar", attr: { role: "toolbar", "aria-label": "Format" } });
  for (const t of TOOLS) {
    if (t.id === "undo") bar.appendChild(createSpan({ cls: "g-tool-sep" }));
    bar.appendChild(button(t, run));
  }
  // coarse pointer: ride above the keyboard. The layout viewport keeps its height on iOS, so the gap between it and
  // the visual viewport is the keyboard.
  const vv = window.visualViewport;
  if (vv) {
    const place = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      bar.style.setProperty("--g-kb", `${kb}px`);
    };
    vv.addEventListener("resize", place);
    vv.addEventListener("scroll", place);
    place();
  }
  return bar;
}

export function runAction(view: EditorView, a: Action, undo: () => void, redo: () => void): void {
  if (a === "undo") undo();
  else if (a === "redo") redo();
  else a(view);
  view.focus();
}
