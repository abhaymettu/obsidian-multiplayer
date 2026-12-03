// E1: one static extension for every Markdown editor, a ViewPlugin plus a Compartment. The plugin reads
// editorInfoField on each update and swaps the binding through a compartment effect when the file
// changes; Workspace.updateOptions is never called per document.
import { editorInfoField } from "obsidian";
import { Compartment, type Extension } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type Controller, rebindEffect } from "./controller";

export function multiplayerEditorExtension(ctrl: Controller): Extension {
  const compartment = new Compartment();
  const plugin = ViewPlugin.fromClass(
    class {
      path: string | null = null;
      constructor(readonly view: EditorView) {
        this.check(view.state.field(editorInfoField, false)?.file?.path ?? null, false);
      }
      update(u: ViewUpdate) {
        const path = u.state.field(editorInfoField, false)?.file?.path ?? null;
        const force = u.transactions.some((tr) => tr.effects.some((e) => e.is(rebindEffect)));
        this.check(path, force);
      }
      check(path: string | null, force: boolean) {
        if (path === this.path && !force) return;
        this.path = path;
        // never dispatch inside an update (y-codemirror.next#39): defer to a task
        window.setTimeout(() => {
          if (this.path === path) void ctrl.onViewFile(this.view, path, compartment);
        }, 0);
      }
      destroy() {
        ctrl.onViewGone(this.view);
      }
    },
  );
  return [compartment.of([]), plugin];
}
