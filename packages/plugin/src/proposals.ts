// Proposals gutter and inline review (UNIFIED-SPEC 4.5): a gutter glyph in the proposing agent's shape,
// click opens an inline panel with Accept and Reject. Accept re-authors under this person's peer (core 2.7).
import { editorInfoField, Notice } from "obsidian";
import { type Extension, RangeSet, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, GutterMarker, gutter, WidgetType } from "@codemirror/view";
import type { ProposalInfo } from "@obsidian-mp/core";
import type { Controller } from "./controller";
import { presenceIndex, shapeSvg } from "./shared/presence";
import { spellBidi } from "./shared/shield";

export interface PendingProposal extends ProposalInfo {
  name: string;
  shape: number;
  /** proposed body, only when the core exposes it (handle.proposalText, a core ask) */
  text?: string;
}

const setPending = StateEffect.define<PendingProposal[]>();
const setOpen = StateEffect.define<string | null>();

interface PState {
  list: PendingProposal[];
  open: string | null;
}

const pField = StateField.define<PState>({
  create: () => ({ list: [], open: null }),
  update(v, tr) {
    let out = v;
    for (const e of tr.effects) {
      if (e.is(setPending)) out = { list: e.value, open: e.value.some((p) => p.pidHex === out.open) ? out.open : null };
      else if (e.is(setOpen)) out = { ...out, open: e.value };
    }
    return out;
  },
});

/** first changed line of `next` against `cur` (1-based), for anchoring the marker; 1 without text */
export function firstChangedLine(cur: string, next: string | undefined): number {
  if (next == null) return 1;
  const a = cur.split("\n");
  const b = next.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return Math.min(i + 1, Math.max(1, a.length));
}

/** line diff (LCS) for the inline review, capped so a huge proposal never stalls a frame (L7) */
export function lineDiff(cur: string, next: string): Array<{ op: " " | "-" | "+"; text: string }> {
  const a = cur.split("\n");
  const b = next.split("\n");
  if (a.length * b.length > 250_000) return [...a.map((t) => ({ op: "-" as const, text: t })), ...b.map((t) => ({ op: "+" as const, text: t }))];
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: Array<{ op: " " | "-" | "+"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: " ", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "-", text: a[i++]! });
    else out.push({ op: "+", text: b[j++]! });
  }
  while (i < n) out.push({ op: "-", text: a[i++]! });
  while (j < m) out.push({ op: "+", text: b[j++]! });
  return out;
}

class ProposalMarker extends GutterMarker {
  constructor(readonly p: PendingProposal) {
    super();
  }
  override eq(o: GutterMarker): boolean {
    return o instanceof ProposalMarker && o.p.pidHex === this.p.pidHex;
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
      view.dispatch({ effects: setOpen.of(open === this.p.pidHex ? null : this.p.pidHex) });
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

function pendingFor(ctrl: Controller, vaultPath: string): PendingProposal[] {
  const rec = ctrl.recordFor(vaultPath);
  if (!rec) return [];
  const room = rec.room_id_b64u;
  const h = ctrl.handle(room) as (ReturnType<Controller["handle"]> & { proposalText?: (p: string, pid: string) => string | undefined }) | undefined;
  if (!h || h.role < 3) return [];
  const rel = ctrl.relPath(rec, vaultPath);
  const agents = new Map(ctrl.policy(room).agents.map((a) => [a.capIdB64u, a.name]));
  return ctrl.proposalsFor(room, rel).map((p) => {
    let text: string | undefined;
    try {
      text = h.proposalText?.(rel, p.pidHex);
    } catch {
      text = undefined;
    }
    return { ...p, name: (p.fromCapB64u && agents.get(p.fromCapB64u)) || "Agent", shape: p.fromCapB64u ? presenceIndex(p.fromCapB64u) : 0, text };
  });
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
        if (seen.has(r.line)) continue; // one glyph per line; the panel lists the rest in order
        seen.add(r.line);
        out.push(new ProposalMarker(r.p).range(doc.line(r.line).from));
      }
      return RangeSet.of(out);
    },
    initialSpacer: () => new ProposalMarker({ pidHex: "", base: [], name: "", shape: 0 }),
  });

  const review = EditorView.decorations.compute([pField, "doc"], (state) => {
    const st = state.field(pField);
    const p = st.list.find((x) => x.pidHex === st.open);
    if (!p) return Decoration.none as DecorationSet;
    const cur = state.doc.toString();
    const path = state.field(editorInfoField, false)?.file?.path ?? "";
    const line = state.doc.line(Math.min(state.doc.lines, firstChangedLine(cur, p.text)));
    return Decoration.set([
      Decoration.widget({ widget: new ReviewWidget(p, cur, (q, accept) => decide(ctrl, path, q.pidHex, accept)), block: true, side: -1 }).range(line.from),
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
