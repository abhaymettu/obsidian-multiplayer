// Floating format bar over a non-empty selection, fine pointer only, placed in a CodeMirror measure pass and
// dismissed on Escape or when the selection collapses.
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type Action, TOOLS, button } from "./toolbar";

const SELECTION_TOOLS = ["bold", "italic", "strike", "code", "link"];

export function selectionBar(run: (a: Action) => void, enabled: () => boolean): ViewPlugin<{ update(u: ViewUpdate): void; destroy(): void }> {
  return ViewPlugin.fromClass(class {
    dom: HTMLElement;
    constructor(readonly view: EditorView) {
      this.dom = createDiv({ cls: "g-selbar", attr: { role: "toolbar", "aria-label": "Format selection" } });
      for (const t of TOOLS.filter((x) => SELECTION_TOOLS.includes(x.id))) this.dom.appendChild(button(t, run));
      this.dom.hidden = true;
      view.dom.appendChild(this.dom);
      view.dom.addEventListener("keydown", this.esc);
    }
    esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !this.dom.hidden) this.dom.hidden = true; };
    update(u: ViewUpdate) {
      if (!u.selectionSet && !u.docChanged && !u.focusChanged && !u.geometryChanged) return;
      const sel = u.state.selection.main;
      const fine = matchMedia("(pointer: fine)").matches;
      if (sel.empty || !fine || !enabled() || !u.view.hasFocus) { this.dom.hidden = true; return; }
      u.view.requestMeasure({
        read: (v) => ({ a: v.coordsAtPos(sel.from), b: v.coordsAtPos(sel.to), box: v.dom.getBoundingClientRect() }),
        write: ({ a, b, box }) => {
          if (!a || !b) { this.dom.hidden = true; return; }
          this.dom.hidden = false;
          const top = Math.min(a.top, b.top) - box.top - this.dom.offsetHeight - 8;
          const left = Math.min(Math.max(8, (Math.min(a.left, b.left) + Math.max(a.right, b.right)) / 2 - box.left - this.dom.offsetWidth / 2), box.width - this.dom.offsetWidth - 8);
          this.dom.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.max(4, top))}px)`;
        },
      });
    }
    destroy() { this.view.dom.removeEventListener("keydown", this.esc); this.dom.remove(); }
  });
}

