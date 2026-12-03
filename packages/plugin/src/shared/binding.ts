// CM6 binding between one EditorView and one engine BoundDoc (SPEC 8, paper 01 rules E1, C1 to C5, U1, U2).
// No obsidian imports: the Web Guest uses the same binding.
//
// Consistency model. `pending` is a ChangeSet of remote changes the engine has applied but the editor
// has not shown yet; it maps the editor doc to the engine doc. A local change L (editor coordinates)
// reaches the engine as L.map(pending) and pending becomes pending.map(L, true), so
// pending'(L(doc)) == L'(pending(doc)) and both sides stay byte-identical.
import { Annotation, ChangeSet, EditorState, Prec, StateEffect, Text, Transaction, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType, keymap } from "@codemirror/view";
import type { BoundDoc, DocId, EditorPort, TextDelta } from "@obsidian-mp/core";
import { DASHES, PALETTE_DARK, PALETTE_LIGHT, type PeerView, ariaLabel, badgeEl, peerIndex } from "./presence";

/** Marks transactions the binding dispatched itself (never echoed to the engine). */
export const mpRemote = Annotation.define<boolean>();

export const HUMAN_FLUSH = "raf";
/** L7: agent carets redraw at 5 Hz (UNIFIED-SPEC 5.5) */
export const AGENT_CARET_HZ = 5;
/** L7: remote agent ops render coalesced at 10 Hz per doc, stretched so agent flushes take at most 4 ms per 16.7 ms frame */
export const AGENT_FLUSH_MS = 100;
const AGENT_FRAME_SHARE = 4 / 16.7;
/** an applyRemote counts as agent work while an agent op (author cert, engine op stream) is this recent and no person's is */
const AGENT_OP_WINDOW_MS = 1000;
const HUMAN_OP_WINDOW_MS = 300;
export const FLOOD_FLUSH_MS = 100; // 10 Hz coalescing under an agent swarm (04 FM-14 defence 4)
// Under a flood the interval stretches with what a flush costs, so flush frames stay under 5% of frames (KILL-12
// p95 <= 16.7 ms): each flush makes Obsidian re-tokenize every edited line, which no coalescing makes cheaper.
export const FLOOD_FLUSH_MAX_MS = 1000;
const FLOOD_COST_FACTOR = 20;
const FLOOD_CALLS_PER_S = 30;
export const FENCE_HOLD_MAX_MS = 4000; // 04 FM-14 defence 3 grace window
export const IME_HOLD_MAX_MS = 5000;
const PRESENCE_THROTTLE_MS = 50;

export interface BindingOptions {
  docId: DocId;
  /** E2: Live Preview on for this view (Obsidian editorLivePreviewField). */
  livePreview?: (state: EditorState) => boolean;
  /** Hold a remote unbalanced fence opener (Live Preview shield). Default true. */
  fenceGuard?: boolean;
  dark?: () => boolean;
  now?: () => number;
  /** The shared file this view shows (Obsidian: room and vault path). Panes of one file forward a change once. */
  key?: string;
}

/** Split view (live 2026-12-02): Obsidian mirrors an edit in one pane into every other source pane of that file. Its
 *  MarkdownView debounces onInternalDataChange by 10 ms, then each other pane's editor set() diffs its text to the edited
 *  pane's and dispatches one userEvent "set" transaction, so a mirror can come late and batch several keystrokes. Each
 *  pane's binding forwarded it, and the share got duplicates the host never showed. A "set" that leaves a pane equal
 *  to another live pane of the same file is that mirror: the change is already in the share. Live bindings per file key. */
const panesOf = new Map<string, Set<RemoteBinding>>();

export interface FlushStat {
  t: number;
  changes: number;
  held: boolean;
  anchored: boolean;
  ms?: number;
}

type Mode = "idle" | "raf" | "timer" | "agent" | "micro";

export class RemoteBinding {
  readonly port: EditorPort;
  view: EditorView | null = null;
  bound: BoundDoc | null = null;
  pending: ChangeSet | null = null;
  peers: PeerView[] = [];
  following: string | null = null;
  /** the editor has had focus: from then on its selection is a caret others see */
  private placed = false;
  readonly stats: FlushStat[] = [];
  private calls: number[] = [];
  private scheduled: Mode = "idle";
  private handle: unknown = null;
  private heldSince: number | null = null;
  private releasedOpener: string | null = null;
  private anchorHint = false;
  private selfUntil = 0;
  private presenceTimer: unknown = null;
  /** flood interval, from the last flushes' cost */
  floodMs = FLOOD_FLUSH_MS;
  /** agent flush interval (L7), from the last agent flushes' cost */
  agentMs = AGENT_FLUSH_MS;
  private agentOpAt = -Infinity;
  /** a person's op is in the pending batch (it keeps the batch on the next frame) */
  private humanInBatch = false;
  /** agent-hinted changes applyRemote left off the flood count, so noteOp(agent) does not take them off twice */
  private uncounted = 0;
  private humanOpAt = -Infinity;
  private flushingAgent = false;
  private peersDirty = false;
  private imeHeld = false;
  private imeTimer: unknown = null;
  private readonly now: () => number;
  ghost: { pos: number; text: string } | null = null;

  readonly opts: BindingOptions;
  constructor(opts: BindingOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => performance.now());
    this.port = {
      docId: opts.docId,
      applyRemote: (changes, scrollAnchor) => this.applyRemote(changes, scrollAnchor),
      text: () => this.engineText(),
    };
  }

  attach(view: EditorView): void {
    this.view = view;
    const key = this.opts.key;
    if (key) panesOf.set(key, (panesOf.get(key) ?? new Set()).add(this));
  }

  /** A "set" that makes this pane match another pane of the same file: Obsidian's mirror of that pane's edit. */
  private isMirror(tr: Transaction): boolean {
    const key = this.opts.key;
    if (!key || !tr.isUserEvent("set")) return false;
    for (const b of panesOf.get(key) ?? []) if (b !== this && b.view && b.view.state.doc.eq(tr.state.doc)) return true;
    return false;
  }

  setBound(b: BoundDoc): void {
    this.bound = b;
    this.sendPresence();
  }

  private static hitLine(from: number, to: number, lf: number, lt: number): boolean {
    return from === to ? from >= lf && from <= lt : from <= lt && to >= lf;
  }

  /** While IME composition owns a line, hold only remote work touching it; apply the rest in editor coordinates. */
  private applyRemoteComposing(view: EditorView, specs: Array<{ from: number; to: number; insert: string }>, cs: ChangeSet, scrollAnchor: boolean): void {
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    const map = (p: number) => this.pending ? this.pending.mapPos(p, 1) : p;
    const lf = map(line.from), lt = map(line.to);
    // remote positions are engine coordinates (pending applied); a delta touching text still pending cannot be
    // mapped back into the editor without losing it, so it waits with the pending text
    const touched: Array<[number, number]> = [];
    this.pending?.iterChangedRanges((_fa, _ta, fb, tb) => touched.push([fb, tb]));
    const hit = specs.some((c) => RemoteBinding.hitLine(c.from, c.to, lf, lt) || touched.some(([f, t]) => RemoteBinding.hitLine(c.from, c.to, f, t)));
    if (hit) {
      this.pending = this.pending ? this.pending.compose(cs) : cs;
      this.anchorHint ||= scrollAnchor;
      if (!this.imeHeld) {
        this.imeHeld = true;
        this.imeTimer = window.setTimeout(() => this.endComposition(), IME_HOLD_MAX_MS);
      }
      return;
    }
    let out = specs;
    if (this.pending && !this.pending.empty) {
      const inv = this.pending.invertedDesc;
      out = specs.map((c) => ({ from: inv.mapPos(c.from, -1), to: inv.mapPos(c.to, 1), insert: c.insert }));
    }
    const apply = ChangeSet.of(out, view.state.doc.length);
    view.dispatch({ changes: apply, annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true), mpRemote.of(true)], filter: false });
    if (this.pending) this.pending = this.pending.map(apply, true);
  }

  /** Release composition-held remote text. Called by compositionend and by the five-second guard. */
  endComposition(): void {
    if (this.imeTimer) window.clearTimeout(this.imeTimer as number);
    this.imeTimer = null;
    if (!this.imeHeld) return;
    this.imeHeld = false;
    this.flush(true);
  }

  engineText(): string {
    const doc = this.view?.state.doc ?? Text.empty;
    return (this.pending ? this.pending.apply(doc) : doc).toString();
  }

  /** EditorPort.applyRemote: TextDelta[] are relative to the engine doc (pending applied). */
  applyRemote(changes: TextDelta[], scrollAnchor: boolean): void {
    const view = this.view;
    if (!view) return;
    const base = this.pending ? this.pending.newLength : view.state.doc.length;
    const specs = changes.map((c) => {
      const from = Math.max(0, Math.min(base, c.from));
      const to = Math.max(from, Math.min(base, c.to));
      return { from, to, insert: c.insert };
    });
    const cs = ChangeSet.of(specs, base);
    if ((view as EditorView & { composing?: boolean }).composing) return this.applyRemoteComposing(view, specs, cs, scrollAnchor);
    this.pending = this.pending ? this.pending.compose(cs) : cs;
    this.anchorHint ||= scrollAnchor;
    const t = this.now();
    const agent = this.agentWork(t);
    // one entry per change, not per call: the engine Worker hands over several ops in one call. Agent work has its
    // own 10 Hz lane (L7) and never counts toward the flood rate that would hold people's ops back
    if (!agent) for (let i = 0; i < Math.max(1, changes.length); i++) this.calls.push(t);
    else this.uncounted += Math.max(1, changes.length);
    while (this.calls.length && this.calls[0] < t - 1000) this.calls.shift();
    if (t < this.selfUntil) this.schedule("micro");
    else if (agent) this.schedule("agent");
    else this.schedule(this.flooding() ? "timer" : "raf");
  }

  /**
   * Authorship of a remote op on this doc, from the engine's op stream (agent = sponsored agent cert). The engine's doc
   * subscription fires inside import, so this usually arrives just after the applyRemote it describes: a person's op
   * pulls a pending agent flush onto the next frame, an agent op moves a frame flush that carries no person's op onto
   * the 10 Hz agent lane, and comes off the flood count applyRemote gave it.
   */
  noteOp(agent: boolean): void {
    const t = this.now();
    if (!agent) {
      this.humanOpAt = t;
      if (this.pending) this.humanInBatch = true;
      if (this.scheduled === "agent") this.schedule("raf");
      return;
    }
    this.agentOpAt = t;
    if (!this.pending) return;
    if (this.uncounted > 0) this.uncounted--;
    else this.calls.pop();
    if (this.scheduled === "raf" && !this.humanInBatch && !this.coalescingOff()) {
      this.cancel();
      this.schedule("agent");
    }
  }

  private coalescingOff(): boolean {
    return !!(window as { __obmpMutant?: { noRenderCoalescing?: boolean } }).__obmpMutant?.noRenderCoalescing;
  }

  private agentWork(t: number): boolean {
    if (this.coalescingOff()) return false;
    return t - this.agentOpAt < AGENT_OP_WINDOW_MS && t - this.humanOpAt > HUMAN_OP_WINDOW_MS;
  }

  /** Presence from the engine for this doc; anchor/head are engine offsets. */
  setPeers(peers: PeerView[]): void {
    const agentsOnly = sameHumans(this.peers, peers);
    this.peers = peers;
    this.peersDirty = true;
    // L7: a change that moves only agent carets redraws at most AGENT_CARET_HZ; people's carets never wait
    if (agentsOnly) {
      const t = this.now();
      const wait = this.agentCaretAt + 1000 / AGENT_CARET_HZ - t;
      if (wait > 0) {
        this.agentCaretTimer ??= window.setTimeout(() => {
          this.agentCaretTimer = null;
          this.agentCaretAt = this.now();
          if (this.peersDirty) this.schedule("raf");
        }, wait);
        return;
      }
      this.agentCaretAt = t;
    }
    // under a flood, carets move in a frame of their own (they map through `pending`) and the text waits its turn
    if (this.flooding() && this.pending) return this.peersFrame();
    this.schedule("raf");
  }

  private agentCaretAt = -Infinity;
  private agentCaretTimer: number | null = null;

  private flooding(): boolean {
    // LOAD-01 mutant row: render every agent op as it arrives
    if ((window as { __obmpMutant?: { noRenderCoalescing?: boolean } }).__obmpMutant?.noRenderCoalescing) return false;
    return this.calls.length > FLOOD_CALLS_PER_S;
  }

  private peersRaf: number | null = null;
  private peersWin: Window | null = null;
  private peersFrame(): void {
    const view = this.view;
    if (!view || this.peersRaf != null) return;
    const win = view.dom.ownerDocument.defaultView ?? window;
    this.peersWin = win;
    this.peersRaf = win.requestAnimationFrame(() => {
      this.peersRaf = null;
      if (!this.view || !this.peersDirty) return;
      this.peersDirty = false;
      this.view.dispatch({ effects: peersChanged.of(null) });
    });
  }

  private schedule(mode: Exclude<Mode, "idle">): void {
    if (this.scheduled === "micro") return;
    if (mode === "micro") {
      this.cancel();
      this.scheduled = "micro";
      queueMicrotask(() => {
        if (this.scheduled === "micro") {
          this.scheduled = "idle";
          this.flush();
        }
      });
      return;
    }
    if (mode === "raf" && this.flooding() && this.pending) mode = "timer";
    // a person's op never waits behind a pending agent or flood timer: the frame flush carries both
    if (mode === "raf" && (this.scheduled === "agent" || this.scheduled === "timer") && !this.flooding()) this.cancel();
    if (this.scheduled !== "idle") return;
    this.scheduled = mode;
    const run = () => {
      this.scheduled = "idle";
      this.handle = null;
      this.flushingAgent = mode === "agent";
      this.flush();
      this.flushingAgent = false;
    };
    const win = this.view?.dom.ownerDocument.defaultView ?? window;
    this.handle = mode === "raf" && typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame(run) : window.setTimeout(run, mode === "timer" ? this.floodMs : mode === "agent" ? this.agentMs : 16);
  }

  private cancel(): void {
    if (this.handle == null) return;
    const win = this.view?.dom.ownerDocument.defaultView ?? window;
    if (this.scheduled === "raf" && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(this.handle as number);
    else window.clearTimeout(this.handle as number);
    this.handle = null;
    this.scheduled = "idle";
  }

  /** Apply pending remote changes in one transaction (C5), holding an unbalanced fence opener. */
  flush(force = false): void {
    const view = this.view;
    if (!view) return;
    const effects: StateEffect<unknown>[] = [];
    if (this.peersDirty) {
      this.peersDirty = false;
      effects.push(peersChanged.of(null));
    }
    if (this.imeHeld && !force) return;
    if (!this.pending || this.pending.empty) {
      this.pending = this.pending && this.pending.empty ? null : this.pending;
      if (effects.length) view.dispatch({ effects });
      return;
    }
    const t = this.now();
    let apply = this.pending;
    let hold: ChangeSet | null = null;
    let ghost: { pos: number; text: string } | null = null;
    if (!force && this.opts.fenceGuard !== false) {
      const split = splitUnbalancedFence(view, this.pending, this.releasedOpener);
      if (split) {
        if (this.heldSince == null) this.heldSince = t;
        if (t - this.heldSince < FENCE_HOLD_MAX_MS) {
          apply = split.apply;
          hold = split.hold;
          ghost = { pos: split.pos, text: split.text };
        } else {
          this.releasedOpener = split.key;
          this.heldSince = null;
        }
      } else this.heldSince = null;
    }
    if (hold) {
      const win = view.dom.ownerDocument.defaultView ?? window;
      win.setTimeout(() => this.schedule("raf"), Math.max(50, FENCE_HOLD_MAX_MS - (t - (this.heldSince ?? t)) + 20));
    }
    const ghostChanged = (this.ghost?.pos ?? -1) !== (ghost?.pos ?? -1) || (this.ghost?.text ?? "") !== (ghost?.text ?? "");
    this.ghost = ghost;
    if (ghostChanged) effects.push(peersChanged.of(null));
    this.pending = hold;
    this.humanInBatch = false;
    this.uncounted = 0;
    if (apply.empty) {
      if (effects.length) view.dispatch({ effects });
      this.stats.push({ t, changes: 0, held: !!hold, anchored: false });
      return;
    }
    // C4: anchor the viewport when a change starts above it (skipped in follow mode).
    let firstFrom = -1;
    apply.iterChangedRanges((fromA) => {
      if (firstFrom < 0) firstFrom = fromA;
    });
    const anchored = !this.following && firstFrom >= 0 && firstFrom < topVisiblePos(view);
    let reanchor: { pos: number; delta: number } | null = null;
    if (anchored) {
      { const snap = view.scrollSnapshot().map(apply); if (snap) effects.push(snap); }
      reanchor = topAnchor(view);
    }
    const selfApply = t < this.selfUntil;
    let selection: { anchor: number } | undefined;
    if (selfApply) {
      let end = -1;
      apply.iterChanges((_fa, _ta, _fb, toB) => (end = toB));
      if (end >= 0) selection = { anchor: end };
    }
    const t0 = this.now();
    view.dispatch({
      changes: apply,
      effects,
      selection,
      annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true), mpRemote.of(true)],
      filter: false,
    });
    const cost = this.now() - t0;
    if (this.flushingAgent) this.agentMs = Math.round(Math.max(AGENT_FLUSH_MS, Math.min(FLOOD_FLUSH_MAX_MS, cost / AGENT_FRAME_SHARE)));
    if (this.flooding()) {
      const want = Math.max(FLOOD_FLUSH_MS, Math.min(FLOOD_FLUSH_MAX_MS, cost * FLOOD_COST_FACTOR));
      this.floodMs = Math.round(0.5 * this.floodMs + 0.5 * want);
    } else this.floodMs = FLOOD_FLUSH_MS;
    this.anchorHint = false;
    this.stats.push({ t, changes: apply.length, held: !!hold, anchored, ms: Math.round(cost * 10) / 10 });
    if (this.stats.length > 4096) this.stats.splice(0, 2048);
    if (reanchor) this.restoreAnchor(view, apply.mapPos(reanchor.pos, 1), reanchor.delta, 2);
  }

  /** Second step of C4: after measurement, put the top visible line back where it was. */
  private restoreAnchor(view: EditorView, pos: number, delta: number, tries: number): void {
    view.requestMeasure({
      read: (v) => {
        const h = scrollHeightTop(v);
        const block = v.lineBlockAt(Math.min(pos, v.state.doc.length));
        return block.top + delta - h;
      },
      write: (diff, v) => {
        if (Math.abs(diff) >= 0.5) v.scrollDOM.scrollTop += diff;
        if (tries > 1) this.restoreAnchor(v, pos, delta, tries - 1);
      },
    });
  }

  /** Local transaction from the update listener. */
  onLocal(tr: Transaction): void {
    if (!tr.docChanged || tr.annotation(mpRemote) || this.isMirror(tr)) return;
    let L = tr.changes;
    if (this.ghost) this.ghost = { pos: L.mapPos(this.ghost.pos, 1), text: this.ghost.text };
    if (this.pending) {
      const P = this.pending;
      const mapped = L.map(P);
      this.pending = P.map(L, true);
      L = mapped;
    }
    const deltas: TextDelta[] = [];
    L.iterChanges((fromA, toA, _fb, _tb, ins) => deltas.push({ from: fromA, to: toA, insert: ins.toString() }));
    if (deltas.length) this.bound?.local(deltas);
  }

  undo(): boolean {
    this.flush(true);
    this.selfUntil = this.now() + 1000;
    this.bound?.undo();
    return true;
  }

  redo(): boolean {
    this.flush(true);
    this.selfUntil = this.now() + 1000;
    this.bound?.redo();
    return true;
  }

  /** Selection changed: tell the engine (throttled), in engine offsets. */
  sendPresence(): void {
    if (this.presenceTimer != null) return;
    this.presenceTimer = window.setTimeout(() => {
      this.presenceTimer = null;
      const v = this.view;
      if (!v || !this.bound) return;
      const sel = v.state.selection.main;
      const map = (x: number) => (this.pending ? this.pending.mapPos(x, 1) : x);
      // a view that never had focus has no caret of its own (its selection is 0): listed, no caret drawn (P1-4)
      if (!this.placed && v.hasFocus) this.placed = true;
      this.bound.presence({ anchor: map(sel.anchor), head: map(sel.head), following: this.following ?? undefined, ...(this.placed ? {} : { noCaret: true }) });
    }, PRESENCE_THROTTLE_MS);
  }

  /** Engine offset to editor offset (pending not yet shown). */
  toEditor(pos: number): number {
    return this.pending ? this.pending.invertedDesc.mapPos(pos, 1) : pos;
  }

  destroy(): void {
    if (this.imeTimer) window.clearTimeout(this.imeTimer as number);
    this.imeHeld = false;
    // show held or batched remote text before the view goes, so Obsidian's last save of it carries the engine's text
    if (this.view?.dom.isConnected) this.flush(true);
    this.cancel();
    if (this.presenceTimer != null) window.clearTimeout(this.presenceTimer as number);
    if (this.agentCaretTimer != null) window.clearTimeout(this.agentCaretTimer);
    if (this.peersRaf != null) { this.peersWin?.cancelAnimationFrame(this.peersRaf); this.peersRaf = null; }
    this.bound?.unbind();
    this.bound = null;
    const key = this.opts.key, panes = key ? panesOf.get(key) : undefined;
    if (panes?.delete(this) && !panes.size) panesOf.delete(key!);
    this.view = null;
  }
}

// ---------------------------------------------------------------- viewport helpers

function scrollHeightTop(view: EditorView): number {
  return view.scrollDOM.getBoundingClientRect().top - view.documentTop;
}

function topVisiblePos(view: EditorView): number {
  const h = Math.max(0, scrollHeightTop(view));
  return view.lineBlockAtHeight(h).from;
}

function topAnchor(view: EditorView): { pos: number; delta: number } {
  const h = Math.max(0, scrollHeightTop(view));
  const block = view.lineBlockAtHeight(h);
  return { pos: block.from, delta: h - block.top };
}

// ---------------------------------------------------------------- unbalanced fence shield

const FENCE_RE = /^( {0,3})(`{3,}|~{3,}|\$\$)(.*)$/;

interface Fence {
  line: number;
  from: number;
  markerFrom: number;
  markerTo: number;
}

/** The fence opener left unclosed at the end of the doc, if any (CommonMark rules, plus $$ math). */
export function unclosedFence(doc: Text): Fence | null {
  let open: { f: Fence; ch: string; len: number } | null = null;
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    const m = FENCE_RE.exec(line.text);
    if (!m) continue;
    const marker = m[2];
    const ch = marker[0];
    if (!open) {
      if (ch === "`" && m[3].includes("`")) continue;
      const markerFrom = line.from + m[1].length;
      open = { f: { line: i, from: line.from, markerFrom, markerTo: line.to }, ch, len: marker.length };
    } else if (ch === open.ch && marker.length >= open.len && m[3].trim() === "") {
      open = null;
    }
  }
  return open ? open.f : null;
}

/** Split the insert of a new unbalanced fence opener out of P, when it sits above the reader. */
export function splitUnbalancedFence(
  view: EditorView,
  P: ChangeSet,
  released: string | null,
): { apply: ChangeSet; hold: ChangeSet; pos: number; text: string; key: string } | null {
  const oldDoc = view.state.doc;
  if (P.newLength > 2_000_000) return null;
  const newDoc = P.apply(oldDoc);
  const f = unclosedFence(newDoc);
  if (!f) return null;
  const text = newDoc.sliceString(f.markerFrom, f.markerTo);
  const key = `${f.markerFrom}:${text.slice(0, 3)}`;
  if (released && released.slice(released.indexOf(":")) === key.slice(key.indexOf(":"))) return null;
  // The opener must come from this batch: a whole marker inserted, or the keystroke that completes one (a remote
  // typing "```" one character at a time). Only the marker characters this batch inserts are held.
  const hs = f.markerFrom;
  const he = f.markerTo;
  let first = -1;
  let last = -1;
  let held = 0;
  P.iterChanges((_fa, _ta, fromB, toB) => {
    const a = Math.max(fromB, hs);
    const b = Math.min(toB, he);
    if (a >= b) return;
    if (first < 0) first = a;
    last = b;
    held += b - a;
  });
  if (first < 0 || last - first !== held) return null; // nothing inserted in the marker, or not one run
  const old = unclosedFence(oldDoc);
  if (old) return null;
  // Guard only when the opener is above the local caret line minus 2, or above the viewport.
  const caretLine = newDoc.lineAt(P.mapPos(view.state.selection.main.head, 1)).number;
  const topLine = newDoc.lineAt(Math.min(newDoc.length, P.mapPos(topVisiblePos(view), 1))).number;
  if (!(f.line < caretLine - 2 || f.line < topLine)) return null;
  const specs: Array<{ from: number; to: number; insert: string }> = [];
  P.iterChanges((fromA, toA, fromB, toB, ins) => {
    let s = ins.toString();
    const a = Math.max(fromB, first);
    const b = Math.min(toB, last);
    if (a < b) s = s.slice(0, a - fromB) + s.slice(b - fromB);
    specs.push({ from: fromA, to: toA, insert: s });
  });
  const apply = ChangeSet.of(specs, oldDoc.length);
  const heldText = newDoc.sliceString(first, last);
  // every character before `first` is kept, so `first` is also the held run's offset in the applied doc
  const hold = ChangeSet.of([{ from: first, insert: heldText }], apply.newLength);
  return { apply, hold, pos: first, text: heldText, key };
}

// ---------------------------------------------------------------- carets, selections, ghost line

export const peersChanged = StateEffect.define<null>();

/** true when only agent entries differ (people's carets and selections are unchanged) */
export function sameHumans(a: readonly PeerView[], b: readonly PeerView[]): boolean {
  const key = (l: readonly PeerView[]) =>
    l.filter((p) => !p.agent).map((p) => `${p.capIdB64u}:${p.anchor}:${p.head}:${p.path}:${p.name}`).join("|");
  return a.length > 0 && b.length > 0 && key(a) === key(b) && a.some((p) => p.agent) && b.some((p) => p.agent);
}

class CaretWidget extends WidgetType {
  readonly peer: PeerView;
  readonly clamped: boolean;
  readonly dark: boolean;
  constructor(peer: PeerView, clamped: boolean, dark: boolean) {
    super();
    this.peer = peer;
    this.clamped = clamped;
    this.dark = dark;
  }
  override eq(o: CaretWidget): boolean {
    return o.peer.capIdB64u === this.peer.capIdB64u && o.peer.name === this.peer.name && o.clamped === this.clamped && o.dark === this.dark && o.peer.agent === this.peer.agent;
  }
  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const idx = peerIndex(this.peer);
    const wrap = createSpan({ cls: `obmp-caret obmp-c${idx}${this.peer.agent ? " obmp-agent" : ""}${this.clamped ? " obmp-clamped" : ""}`, attr: { "data-cap": this.peer.capIdB64u } });
    wrap.appendChild(doc.createTextNode("\u2060"));
    const badge = badgeEl(doc, this.peer, "obmp-caret-badge");
    if (this.clamped) {
      badge.setAttribute("aria-label", `${ariaLabel(this.peer)}, inside embed`);
      badge.title = "Inside a table or embed";
    }
    wrap.appendChild(badge);
    return wrap;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

class GhostWidget extends WidgetType {
  readonly text: string;
  constructor(text: string) {
    super();
    this.text = text;
  }
  override eq(o: GhostWidget): boolean {
    return o.text === this.text;
  }
  toDOM(): HTMLElement {
    return createSpan({ cls: "obmp-ghost", text: this.text, attr: { "aria-label": "Incoming code block" } });
  }
}

/** Replaced ranges (Live Preview widgets) that contain pos strictly inside. */
function replacedRangeAt(view: EditorView, pos: number, self: unknown): { from: number; to: number } | null {
  let hit: { from: number; to: number } | null = null;
  for (const src of view.state.facet(EditorView.atomicRanges)) {
    let set;
    try {
      set = src(view);
    } catch {
      continue;
    }
    set.between(pos, pos, (from, to) => {
      if (from < pos && pos < to) hit = { from, to };
    });
    if (hit) return hit;
  }
  for (const src of view.state.facet(EditorView.decorations)) {
    let set: DecorationSet;
    try {
      set = typeof src === "function" ? src(view) : src;
    } catch {
      continue;
    }
    if (set === self) continue;
    set.between(pos, pos, (from, to, value) => {
      const v = value as unknown as { isReplace?: boolean };
      if (v.isReplace && from < pos && pos < to) hit = { from, to };
    });
    if (hit) return hit;
  }
  return null;
}

function selectionStyle(idx: number, dark: boolean): string {
  const c = (dark ? PALETTE_DARK : PALETTE_LIGHT)[idx];
  const d = DASHES[idx];
  let grad: string;
  if (!d.length) grad = `linear-gradient(${c},${c})`;
  else {
    let x = 0;
    const stops: string[] = [];
    for (let i = 0; i < d.length; i++) {
      const col = i % 2 === 0 ? c : "transparent";
      stops.push(`${col} ${x}px ${x + d[i]}px`);
      x += d[i];
    }
    grad = `repeating-linear-gradient(90deg,${stops.join(",")})`;
  }
  return `background-image:${grad};`;
}

function buildDecorations(view: EditorView, b: RemoteBinding, self: unknown): DecorationSet {
  const len = view.state.doc.length;
  const live = b.opts.livePreview?.(view.state) ?? false;
  const dark = b.opts.dark?.() ?? false;
  const ranges = [];
  for (const p of b.peers) {
    if (p.head == null) continue;
    const head = Math.min(len, b.toEditor(p.head));
    const anchor = Math.min(len, b.toEditor(p.anchor ?? p.head));
    const idx = peerIndex(p);
    let caret = head;
    let clamped = false;
    if (live) {
      const r = replacedRangeAt(view, head, self);
      if (r) {
        caret = head - r.from <= r.to - head ? r.from : r.to;
        clamped = true;
      }
    }
    if (anchor !== head) {
      const from = Math.min(anchor, head);
      const to = Math.max(anchor, head);
      ranges.push(
        Decoration.mark({
          class: `obmp-sel obmp-c${idx} obmp-d${idx}${p.agent ? " obmp-agent" : ""}`,
          attributes: { style: selectionStyle(idx, dark), "data-cap": p.capIdB64u },
        }).range(from, to),
      );
    }
    ranges.push(Decoration.widget({ widget: new CaretWidget(p, clamped, dark), side: head > anchor ? -1 : 1 }).range(caret));
  }
  if (b.ghost && b.ghost.pos <= len) ranges.push(Decoration.widget({ widget: new GhostWidget(b.ghost.text), side: 1 }).range(b.ghost.pos));
  return Decoration.set(ranges, true);
}

/** Badges near the right edge open to the left, and badges that would rise past the top edge (line 1 with no top
 *  padding, inline title off) open below the caret, so they are never clipped (measure pass, no layout writes in read). */
const flipMeasure = {
  key: "obmp-flip",
  read(view: EditorView) {
    const box = view.scrollDOM.getBoundingClientRect();
    const edge = box.right - 4, top = box.top + 2;
    const out: Array<[HTMLElement, boolean, boolean]> = [];
    view.contentDOM.querySelectorAll<HTMLElement>(".obmp-caret").forEach((c) => {
      const badge = c.querySelector<HTMLElement>(".obmp-caret-badge");
      if (!badge) return;
      const r = c.getBoundingClientRect();
      out.push([c, r.left + badge.offsetWidth > edge, r.top - badge.offsetHeight < top]);
    });
    return out;
  },
  write(out: Array<[HTMLElement, boolean, boolean]>) {
    for (const [c, flip, below] of out) { c.classList.toggle("obmp-flip", flip); c.classList.toggle("obmp-below", below); }
  },
};

/**
 * The per-binding extensions, swapped in through a Compartment (E1): decorations, local-change
 * forwarding, presence, and undo/redo at Prec.highest routed to the engine's per-device UndoManager (U1).
 */
export function bindingExtensions(b: RemoteBinding): Extension {
  const deco = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        b.attach(view);
        this.decorations = Decoration.none;
        this.decorations = buildDecorations(view, b, this.decorations);
      }
      update(u: ViewUpdate) {
        for (const tr of u.transactions) b.onLocal(tr);
        if (u.selectionSet || u.docChanged) {
          if (u.transactions.some((tr) => !tr.annotation(mpRemote))) b.sendPresence();
        }
        if (u.docChanged || u.viewportChanged || u.geometryChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(peersChanged)))) {
          this.decorations = buildDecorations(u.view, b, this.decorations);
          u.view.requestMeasure(flipMeasure);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [
    deco,
    Prec.highest(
      keymap.of([
        { key: "Mod-z", run: () => b.undo(), preventDefault: true },
        { key: "Mod-Shift-z", run: () => b.redo(), preventDefault: true },
        { key: "Mod-y", run: () => b.redo(), preventDefault: true },
      ]),
    ),
    EditorView.domEventHandlers({
      focus() {
        b.sendPresence();
        return false;
      },
      compositionend() {
        b.endComposition();
        return false;
      },
      beforeinput(e) {
        if (e.inputType === "historyUndo") {
          e.preventDefault();
          return b.undo();
        }
        if (e.inputType === "historyRedo") {
          e.preventDefault();
          return b.redo();
        }
        return false;
      },
    }),
  ];
}
