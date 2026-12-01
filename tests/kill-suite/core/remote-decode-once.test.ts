// KILL-12 receiver cost: a remote kind-1 entry's Loro header (decodeImportBlobMeta) is read once, in the room, and its
// spans travel with the entry; the engine's peer-binding check and attribution ledger reuse them. Profile of Bob under
// the 500 op/s swarm: three header decodes per entry, 2.6 s of 35 s of the receiver's CPU.
import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock("loro-crdt", async (orig) => {
  const m = (await orig()) as Record<string, unknown>;
  const real = m.decodeImportBlobMeta as (...a: unknown[]) => unknown;
  return { ...m, decodeImportBlobMeta: (...a: unknown[]) => { calls.n++; return real(...a); } };
});

import { FakeClock, RealClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";
import { headerSpans } from "../../../packages/core/src/doc/inspect.js";

const type = (ed: MemEditor, b: BoundDoc, at: number, s: string) => { ed.doc = ed.doc.slice(0, at) + s + ed.doc.slice(at); b.local([{ from: at, to: at, insert: s }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(5); } return false; }

describe("a remote entry's header is decoded once (KILL-12 receiver cost)", () => {
  it("Bob receives 30 live entries from Alice: at most one header decode each, ledger spans equal headerSpans", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const fc = clock as unknown as FakeClock;
    const alice = makePeer(relay, fc, 9201, { name: "Alice" });
    const bob = makePeer(relay, fc, 9202, { name: "Bob" });
    try {
      const sa = await alice.engine.createShare("n/t.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/t.md", ea);
      type(ea, ba, 0, "start\n");
      const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/t.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("b/t.md", eb);
      expect(await until(() => eb.text() === ea.doc)).toBe(true);
      // Bob's side only: Alice's own commits never decode (local meta), so every decode counted here is Bob's
      const room = (sb as unknown as { room: { o: { hooks: { apply: (a: { update: Uint8Array; kind: number; spans?: unknown }) => unknown } } } }).room;
      const seen: Array<{ got: unknown; want: unknown }> = [];
      const apply = room.o.hooks.apply;
      room.o.hooks.apply = (a) => { if (a.kind === 1) { const n0 = calls.n; seen.push({ got: a.spans, want: headerSpans(a.update) }); calls.n = n0; } return apply(a); };
      await sleep(300);
      const base = calls.n;
      for (let k = 0; k < 30; k++) { type(ea, ba, 0, `k${k} `); expect(await until(() => eb.text() === ea.doc)).toBe(true); }
      await sleep(300);
      const perEntry = (calls.n - base) / 30;
      expect(perEntry, `decodes per entry ${perEntry}`).toBeLessThanOrEqual(1.1);
      expect(seen.length).toBeGreaterThanOrEqual(30);
      for (const s of seen) expect(s.got).toEqual(s.want);
      expect(bob.alerts()).toEqual([]);
    } finally {
      for (const p of [alice, bob]) await p.engine.dispose?.();
    }
  }, 60000);
});
