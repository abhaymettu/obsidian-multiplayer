// Proposals gutter and inline review (UNIFIED-SPEC 4.5): a gutter glyph in the proposing agent's shape,
// click opens an inline panel with Accept and Reject. Accept re-authors under this person's peer (core 2.7).
import { editorInfoField, Notice } from "obsidian";
import { type Extension, RangeSet, StateEffect, StateField } from "@codemirror/state";
import { BlockType, Decoration, type DecorationSet, EditorView, GutterMarker, gutter, WidgetType } from "@codemirror/view";
import { type PendingProposal, pendingFor } from "./proposals-pending";
import { firstChangedLine, lineDiff } from "./proposals-diff";

export { firstChangedLine, lineDiff };
import type { Controller } from "./controller";
import { shapeSvg } from "./shared/presence";
import { spellBidi } from "./shared/shield";


const setPending = StateEffect.define<PendingProposal[]>();
/** open one proposal's review at `at`, the start of the line block its mark sits on; null closes it */
const setOpen = StateEffect.define<{ pid: string; at: number } | null>();

interface PState {
  list: PendingProposal[];
  open: string | null;
  /** where the open review sits: the mark's line block (a Live Preview widget may cover the changed line) */
  at: number | null;
}

const pField = StateField.define<PState>({
  create: () => ({ list: [], open: null, at: null }),
  update(v, tr) {
    let out = v.at != null && tr.docChanged ? { ...v, at: tr.changes.mapPos(v.at) } : v;
    for (const e of tr.effects) {
      if (e.is(setPending)) out = e.value.some((p) => p.pidHex === out.open) ? { ...out, list: e.value } : { list: e.value, open: null, at: null };
      else if (e.is(setOpen)) out = { ...out, open: e.value?.pid ?? null, at: e.value?.at ?? null };
    }
    return out;
  },
});

/**
 * Where a mark for the change at `pos` can show: the start of the line block that holds it (a gutter draws one row per
 * block and only markers at its start; Live Preview draws callouts and tables as widgets over several lines). A block
 * with no height and no text (Obsidian's frontmatter, drawn by the properties panel outside the editor) hands the
 * mark to the next block.
 */
export function markAt(view: EditorView, pos: number): number {
  const len = view.state.doc.length;
  let b = view.lineBlockAt(pos);
  const shows = (x: typeof b) => x.height > 0 || x.type === BlockType.Text || (Array.isArray(x.type) && x.type.some((t) => t.type === BlockType.Text));
  while (!shows(b) && b.to < len) b = view.lineBlockAt(b.to + 1);
  return shows(b) ? b.from : view.lineBlockAt(pos).from;
}

class ProposalMarker extends GutterMarker {
  constructor(
    readonly p: PendingProposal,
    readonly at: number,
  ) {
    super();
  }
  override eq(o: GutterMarker): boolean {
    return o instanceof ProposalMarker && o.p.pidHex === this.p.pidHex && o.at === this.at;
  }
  override toDOM(view: EditorView): Node {
    const b = document.createElement("button");
    b.className = `obmp-proposal-mark obmp-agent-glyph obmp-c${this.p.shape}`;
    b.setAttribute("aria-label", `Suggestion from ${this.p.name}`);
    b.dataset.pid = this.p.pidHex;
    if (!this.p.pidHex) b.setAttribute("aria-hidden", "true"); // width spacer
    b.appendChild(shapeSvg(document, this.p.shape, "obmp-shape"));
    b.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const open = view.state.field(pField).open;
      view.dispatch({ effects: setOpen.of(open === this.p.pidHex ? null : { pid: this.p.pidHex, at: this.at }) });
    });
    return b;
  }
}

class ReviewWidget extends WidgetType {
  constructor(
    readonly p: PendingProposal,
    readonly cur: string,
    readonly act: (p: PendingProposal, accept: boolean) => Promise<void>,
  ) {
    super();
  }
  override eq(o: WidgetType): boolean {
    return o instanceof ReviewWidget && o.p.pidHex === this.p.pidHex && o.p.text === this.p.text;
  }
  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "obmp-review";
    box.dataset.pid = this.p.pidHex;
    const head = box.createDiv({ cls: "obmp-review-head" });
    const g = head.createSpan({ cls: `obmp-agent-glyph obmp-c${this.p.shape}` });
    g.appendChild(shapeSvg(document, this.p.shape, "obmp-shape"));
    head.createSpan({ cls: "obmp-ai-tag", text: "AI" });
    head.createSpan({ cls: "obmp-review-name", text: spellBidi(this.p.name) });
    if (this.p.text != null) {
      const diff = box.createDiv({ cls: "obmp-review-diff" });
      const rows = lineDiff(this.cur, this.p.text);
      let shown = 0;
      for (let k = 0; k < rows.length && shown < 40; k++) {
        const r = rows[k]!;
        const near = rows.slice(Math.max(0, k - 1), k + 2).some((x) => x.op !== " ");
        if (r.op === " " && !near) continue;
        diff.createDiv({ cls: `obmp-diff-line obmp-diff-${r.op === "+" ? "add" : r.op === "-" ? "del" : "ctx"}`, text: `${r.op} ${spellBidi(r.text)}` });
        shown++;
      }
    }
    else {
      // no proposal text from core yet: one compact line, name then actions
      box.addClass("obmp-review-compact");
      head.createSpan({ cls: "obmp-review-sub", text: "Suggested edit" });
    }
    const actions = (this.p.text != null ? box : head).createDiv({ cls: "obmp-review-actions" });
    const acc = actions.createEl("button", { cls: "mod-cta", text: "Accept" });
    const rej = actions.createEl("button", { text: "Reject" });
    const go = (accept: boolean) => {
      acc.disabled = rej.disabled = true;
      void this.act(this.p, accept).finally(() => view.dom.isConnected && view.dispatch({ effects: setOpen.of(null) }));
    };
    acc.addEventListener("click", () => go(true));
    rej.addEventListener("click", () => go(false));
    return box;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** Accept or reject one proposal, with a short notice. */
export async function decide(ctrl: Controller, vaultPath: string, pid: string, accept: boolean): Promise<void> {
  const rec = ctrl.recordFor(vaultPath);
  const h = rec ? ctrl.handle(rec.room_id_b64u) : undefined;
  if (!rec || !h) return;
  const rel = ctrl.relPath(rec, vaultPath);
  try {
    if (accept) await h.acceptProposal(rel, pid);
    else await h.rejectProposal(rel, pid);
  } catch (e) {
    new Notice(`Could not ${accept ? "accept" : "reject"}: ${(e as Error).message}`);
  }
  ctrl.notifyProposals();
}

export function proposalsExtension(ctrl: Controller): { extension: Extension; dispose: () => void } {
  const refresh = (view: EditorView) => {
    const path = view.state.field(editorInfoField, false)?.file?.path;
    const list = path ? pendingFor(ctrl, path) : [];
    const cur = view.state.field(pField).list;
    if (list.length === cur.length && list.every((p, i) => p.pidHex === cur[i]!.pidHex && p.text === cur[i]!.text)) return;
    view.dispatch({ effects: setPending.of(list) });
  };
  const views = new Set<EditorView>();
  let timer = 0;
  const schedule = () => {
    if (timer) return;
    timer = window.setTimeout(() => {
      timer = 0;
      for (const v of views) if (v.dom.isConnected) refresh(v);
    }, 150); // coalesce op bursts: never per op (L7)
  };
  const unOp = ctrl.onOp(schedule);
  const unProps = ctrl.onProposals(schedule);
  const unChange = ctrl.onChange(schedule);
  // proposals reach the UI thread in the worker's snapshot, which fires no event: re-check once a second
  const tick = window.setInterval(() => views.size && schedule(), 1000);

  const markers = gutter({
    class: "obmp-proposal-gutter",
    markers: (view) => {
      const st = view.state.field(pField);
      if (!st.list.length) return RangeSet.empty;
      const doc = view.state.doc;
      const ranges = st.list
        .map((p) => ({ p, line: Math.min(doc.lines, firstChangedLine(doc.toString(), p.text)) }))
        .sort((x, y) => x.line - y.line);
      const seen = new Set<number>();
      const out = [];
      for (const r of ranges) {
        const at = markAt(view, doc.line(r.line).from);
        if (seen.has(at)) continue; // one glyph per row; the panel lists the rest in order
        seen.add(at);
        out.push(new ProposalMarker(r.p, at).range(at));
      }
      return RangeSet.of(out);
    },
    initialSpacer: () => new ProposalMarker({ pidHex: "", base: [], name: "", shape: 0 }, 0),
  });

  const review = EditorView.decorations.compute([pField, "doc"], (state) => {
    const st = state.field(pField);
    const p = st.list.find((x) => x.pidHex === st.open);
    if (!p) return Decoration.none as DecorationSet;
    const cur = state.doc.toString();
    const path = state.field(editorInfoField, false)?.file?.path ?? "";
    const at = st.at ?? state.doc.line(Math.min(state.doc.lines, firstChangedLine(cur, p.text))).from;
    return Decoration.set([
      Decoration.widget({ widget: new ReviewWidget(p, cur, (q, accept) => decide(ctrl, path, q.pidHex, accept)), block: true, side: -1 }).range(Math.min(at, state.doc.length)),
    ]);
  });

  const tracker = EditorView.updateListener.of((u) => {
    if (!views.has(u.view)) {
      views.add(u.view);
      schedule();
    }
  });
  const dispose = () => {
    unOp();
    unProps();
    unChange();
    window.clearInterval(tick);
    window.clearTimeout(timer);
    views.clear();
  };
  // calm (T6): the gutter takes no space until this note holds a suggestion
  const calm = EditorView.editorAttributes.compute([pField], (state): Record<string, string> => (state.field(pField).list.length ? { class: "obmp-has-proposals" } : {}));
  return { extension: [pField, markers, review, tracker, calm], dispose };
}
