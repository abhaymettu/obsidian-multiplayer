// Bidi controls as visible pills inside a CodeMirror editor (AINV-08). Shared by the plugin and the Web Guest.
import { type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, MatchDecorator, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { BIDI_RE, bidiPill } from "./shield";

export class BidiWidget extends WidgetType {
  readonly ch: string;
  constructor(ch: string) {
    super();
    this.ch = ch;
  }
  override eq(o: BidiWidget): boolean {
    return o.ch === this.ch;
  }
  toDOM(view: EditorView): HTMLElement {
    return bidiPill(view.dom.ownerDocument, this.ch);
  }
}

export function bidiPills(): Extension {
  const deco = new MatchDecorator({ regexp: BIDI_RE, decoration: (m) => Decoration.replace({ widget: new BidiWidget(m[0]) }) });
  return ViewPlugin.fromClass(
    class {
      d: DecorationSet;
      constructor(view: EditorView) {
        this.d = deco.createDeco(view);
      }
      update(u: ViewUpdate): void {
        this.d = deco.updateDeco(u, this.d);
      }
    },
    { decorations: (v) => v.d, provide: (pl) => EditorView.atomicRanges.of((v) => v.plugin(pl)?.d ?? Decoration.none) },
  );
}
