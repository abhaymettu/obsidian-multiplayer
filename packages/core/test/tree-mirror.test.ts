// P0-8 item 7: the event-fed tree mirror equals LoroTree.toJSON() after every step of random concurrent tree work
// on 3 docs (creates, moves incl. cycles refused, deletes, meta sets and deletes, syncs in random pairs, a revived
// delete by a concurrent move), compared by id, meta and sibling order.
import { describe, expect, it } from "vitest";
import { LoroDoc, type LoroTree, type TreeID } from "loro-crdt";
import { TreeMirror, type MNode } from "../src/doc/tree-mirror.js";

type J = { id: string; meta: Record<string, unknown>; children?: J[] };
const fromJson = (l: J[]): unknown[] => l.map((n) => ({ id: n.id, meta: n.meta, children: fromJson(n.children ?? []) }));
const fromMirror = (l: MNode[]): unknown[] => l.map((n) => ({ id: n.id, meta: n.meta, children: fromMirror(n.children) }));
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function step(t: LoroTree, r: () => number) {
  const live = t.getNodes({ withDeleted: false });
  const pick = () => live[Math.floor(r() * live.length)];
  const x = r();
  try {
    if (x < 0.35 || live.length < 3) { const p = r() < 0.3 || !live.length ? undefined : pick(); const n = p ? p.createNode(r() < 0.5 ? 0 : undefined) : t.createNode(); n.data.set("name", `n${Math.floor(r() * 50)}`); n.data.set("kind", r() < 0.3 ? "folder" : "file"); }
    else if (x < 0.6) { const n = pick()!, p = r() < 0.2 ? undefined : pick(); if (p) n.move(p, r() < 0.5 ? 0 : undefined); else n.move(undefined); }
    else if (x < 0.7) t.delete(pick()!.id as TreeID);
    else if (x < 0.9) pick()!.data.set(r() < 0.5 ? "name" : "blob", `v${Math.floor(r() * 100)}`);
    else pick()!.data.delete(r() < 0.5 ? "blob" : "doc_id");
  } catch { /* a cyclic move is refused; nothing changed */ }
}

describe("TreeMirror", () => {
  for (const seed of [1, 2, 3, 4, 5]) it(`equals toJSON over 300 random concurrent steps (seed ${seed})`, () => {
    const r = rng(seed);
    const docs = [1n, 2n, 3n].map((p) => { const d = new LoroDoc(); d.setPeerId(p); return d; });
    const ms = docs.map((d) => new TreeMirror(d));
    for (let i = 0; i < 300; i++) {
      const k = Math.floor(r() * 3), d = docs[k]!;
      if (r() < 0.25) { const j = (k + 1 + Math.floor(r() * 2)) % 3; d.import(docs[j]!.export({ mode: "update", from: d.oplogVersion() })); }
      else { step(d.getTree("tree"), r); d.commit(); }
      for (let q = 0; q < 3; q++) expect(fromMirror(ms[q]!.roots), `seed ${seed} step ${i} doc ${q}`).toEqual(fromJson(docs[q]!.getTree("tree").toJSON() as J[]));
    }
    // a mirror built late (one toJSON) matches too, then follows further imports
    const late = new TreeMirror(docs[0]!);
    for (const d of docs) for (const e of docs) if (d !== e) d.import(e.export({ mode: "update", from: d.oplogVersion() }));
    expect(fromMirror(late.roots)).toEqual(fromJson(docs[0]!.getTree("tree").toJSON() as J[]));
    for (const m of ms) m.dispose(); late.dispose();
  });
  it("a meta change outside name / kind / doc_id keeps the version; a rename bumps it", () => {
    const d = new LoroDoc(); const m = new TreeMirror(d);
    const n = d.getTree("tree").createNode(); n.data.set("name", "a.md"); d.commit();
    const v = m.version;
    n.data.set("blob", "k1"); d.commit(); expect(m.version).toBe(v); expect(m.roots[0]!.meta.blob).toBe("k1");
    n.data.set("name", "b.md"); d.commit(); expect(m.version).toBe(v + 1);
    m.dispose();
  });
});
