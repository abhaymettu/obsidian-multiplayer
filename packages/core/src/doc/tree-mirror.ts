// P0-8 item 7: a JS mirror of the index tree, kept by the doc's own events, so the share view never calls
// LoroTree.toJSON() (300 to 500 ms on a 10,000-note share, measured 2026-12-01; the JS walk over the same nodes is
// about 1 to 3 ms). One toJSON() when the mirror is built; after that each commit or import applies its tree diff
// (create / move / delete at the event's index) and its node meta updates, O(changes). The mirror's shape is the
// shape toJSON() returns (id, meta, children in sibling order), so the view walk reads either one.
import type { LoroDoc, LoroEventBatch } from "loro-crdt";

/** `born`: attached at least once (a later create of it is a revived delete, not a new node) */
export type MNode = { id: string; meta: Record<string, unknown>; children: MNode[]; parent: MNode | null; attached: boolean; born: boolean };
/** Node meta keys the share view reads to name and place files; a change to any other key keeps the view. */
const STRUCT_KEYS = new Set(["name", "kind", "doc_id"]);

export class TreeMirror {
  readonly roots: MNode[] = [];
  private byId = new Map<string, MNode>();
  /** bumped by every tree diff item and every name / kind / doc_id change: the view's cache key */
  version = 0;
  /** the structural changes behind `version` (entry i made version logFloor + i + 1): a view that knows the version it
   *  was built at reads what changed since and patches itself when it can (only creates) */
  private log: Array<{ t: "c" | "m" | "d" | "k"; id: string }> = []; private logFloor = 0;
  private bump(t: "c" | "m" | "d" | "k", id: string) {
    this.version++; this.log.push({ t, id });
    if (this.log.length > 4096) { this.logFloor += this.log.length; this.log = []; }
  }
  /** structural changes after version `v`, or null when the log no longer reaches back that far */
  since(v: number): ReadonlyArray<{ t: "c" | "m" | "d" | "k"; id: string }> | null {
    return v < this.logFloor || v > this.version ? null : this.log.slice(v - this.logFloor);
  }
  get(id: string): MNode | undefined { return this.byId.get(id); }
  /** bumped by every event batch that touched the tree or a node's meta */
  batches = 0;
  private unsub: () => void;
  /** the doc's frontiers when the mirror last caught up: a view read checks it, and a mirror that missed a batch is
   *  rebuilt */
  fr = "";
  readonly doc: LoroDoc; readonly treeName: string;
  /** `own`: subscribe to the doc here; false when the caller feeds every batch to apply() */
  constructor(doc: LoroDoc, treeName = "tree", own = true) {
    this.doc = doc; this.treeName = treeName;
    const json = doc.getTree(treeName).toJSON() as Array<{ id: string; meta: Record<string, unknown>; children?: unknown[] }>;
    const load = (list: typeof json, parent: MNode | null, into: MNode[]) => {
      for (const j of list) {
        const n: MNode = { id: j.id, meta: { ...j.meta }, children: [], parent, attached: true, born: true };
        this.byId.set(j.id, n); into.push(n);
        load((j.children ?? []) as typeof json, n, n.children);
      }
    };
    load(json, null, this.roots);
    this.fr = JSON.stringify(doc.frontiers());
    this.unsub = own ? doc.subscribe((b) => this.apply(b)) : () => {};
  }
  dispose() { this.unsub(); }
  private node(id: string): MNode {
    let n = this.byId.get(id);
    if (!n) { n = { id, meta: {}, children: [], parent: null, attached: false, born: false }; this.byId.set(id, n); }
    return n;
  }
  private detach(n: MNode) {
    if (!n.attached) return;
    const list = n.parent ? n.parent.children : this.roots;
    const i = list.indexOf(n); if (i >= 0) list.splice(i, 1);
    n.attached = false;
  }
  private attach(n: MNode, parent: string | undefined, index: number) {
    const p = parent === undefined ? null : this.node(parent);
    const list = p ? p.children : this.roots;
    list.splice(Math.min(Math.max(0, index), list.length), 0, n);
    n.parent = p; n.attached = true; n.born = true;
  }
  apply(b: LoroEventBatch) {
    const treeCid = `cid:root-${this.treeName}:Tree`;
    let touched = false;
    for (const e of b.events) {
      const d = e.diff as { type: string; diff?: unknown[]; updated?: Record<string, unknown> };
      if (d.type === "tree" && e.target === treeCid) {
        for (const it of d.diff as Array<{ target: string; action: "create" | "move" | "delete"; parent?: string; index?: number }>) {
          const n = this.node(String(it.target));
          const known = n.born;
          this.detach(n);                                   // a create of a known node (a revived delete) keeps its subtree
          if (it.action !== "delete") this.attach(n, it.parent === undefined ? undefined : String(it.parent), it.index ?? 0);
          this.bump(it.action === "create" && !known ? "c" : it.action === "delete" ? "d" : "m", n.id);
        }
        touched = true;
      } else if (d.type === "map" && e.path?.[0] === this.treeName && e.path.length === 2) {
        const n = this.node(String(e.path[1]));
        for (const [k, v] of Object.entries(d.updated ?? {})) {
          if (v === undefined) { if (k in n.meta) { delete n.meta[k]; if (STRUCT_KEYS.has(k)) this.bump("k", n.id); } continue; }   // a deleted key
          if (STRUCT_KEYS.has(k) && n.meta[k] !== v) this.bump("k", n.id);
          n.meta[k] = v;
        }
        touched = true;
      }
    }
    if (touched) this.batches++;
    this.fr = JSON.stringify(this.doc.frontiers());
  }
}
