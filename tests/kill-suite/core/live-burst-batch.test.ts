// KILL-12 root cause: Loro's import of one op concurrent to the local state costs O(history), so a receiver that
// imports a live flood (20 writers x 25 ops/s) one entry at a time falls further behind every second (measured:
// 2 ms per op at op 100, 28 ms at op 400). Live entries that queue up behind each other import as one batch per
// doc, as catch-up entries already do; an idle receiver still imports each entry as its frame lands.
import { describe, expect, it } from "vitest";
import { FakeClock, RealClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

const type = (ed: MemEditor, b: BoundDoc, at: number, s: string) => { ed.doc = ed.doc.slice(0, at) + s + ed.doc.slice(at); b.local([{ from: at, to: at, insert: s }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(10); } return false; }

/** count the doc-store imports a share makes (single entries vs batches) */
function countImports(share: unknown) {
  const docs = (share as { docs: Record<string, (...a: unknown[]) => unknown> }).docs;
  const n = { single: 0, batch: 0, batchEntries: 0 };
  const one = docs.importRemote!.bind(docs), many = docs.importRemoteBatch!.bind(docs);
  docs.importRemote = (...a: unknown[]) => { n.single++; return one(...a); };
  docs.importRemoteBatch = (...a: unknown[]) => { n.batch++; n.batchEntries += (a[1] as unknown[]).length; return many(...a); };
  return n;
}

describe("live entries that queue up import as one batch (KILL-12)", () => {
  it("a held burst of 280 concurrent live ops from 4 writers (a checkpoint inside it) reaches Bob in a few imports, text exact, attested without dispute", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const fc = clock as unknown as FakeClock;
    const alice = makePeer(relay, fc, 9101, { name: "Alice" });
    const bob = makePeer(relay, fc, 9102, { name: "Bob" });
    const ws = [9103, 9104, 9105].map((s) => makePeer(relay, fc, s, { name: `W${s}` }));
    try {
      const sa = await alice.engine.createShare("n/t.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/t.md", ea);
      type(ea, ba, 0, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n");
      const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/t.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("b/t.md", eb);
      const writers: Array<{ ed: MemEditor; b: BoundDoc }> = [{ ed: ea, b: ba }];
      for (const w of ws) {
        const s = await w.engine.mountShare(await sa.makeLink(3), "w/t.md");
        const ed = new MemEditor(new Uint8Array(16)); const b = await s.bind("w/t.md", ed); writers.push({ ed, b });
      }
      expect(await until(() => eb.text() === ea.doc && writers.every((w) => w.ed.doc === ea.doc))).toBe(true);
      expect(sb.state).toBe("live");

      const n = countImports(sb);
      // hold Bob's inbound frames while the writers type concurrently, then hand them over at once
      const held: Array<() => void> = [];
      bob.transport.inLag = (deliver) => { held.push(deliver); };
      for (let k = 0; k < 70; k++) {
        writers.forEach((w, i) => { const line = 5 + ((i * 11 + k * 3) % 30); let at = 0; for (let j = 0; j < line; j++) at = w.ed.doc.indexOf("\n", at) + 1; type(w.ed, w.b, at, `w${i}k${k} `); });
        await sleep(25);
      }
      expect(await until(() => writers.every((w) => w.ed.doc === ea.doc))).toBe(true);
      const want = ea.doc;
      expect(held.length).toBeGreaterThan(280);
      bob.transport.inLag = null;
      for (const d of held.splice(0)) d();
      expect(await until(() => eb.text() === want), `bob ${JSON.stringify(eb.text().slice(0, 80))}`).toBe(true);
      // 280 entries: one Loro import each before the fix; now the queued run imports in a handful of batches
      expect(n.single + n.batch, JSON.stringify(n)).toBeLessThanOrEqual(12);
      expect(n.batchEntries, JSON.stringify(n)).toBeGreaterThanOrEqual(260);
      expect(bob.alerts()).toEqual([]);
      // Alice checkpointed past 256 entries while Bob's frames were held: Bob judges it with the batch imported
      const stats = (sb as unknown as { room: { stats: { attests: number; disputes: number } } }).room.stats;
      expect(await until(() => stats.attests + stats.disputes >= 1), JSON.stringify(stats)).toBe(true);
      expect(stats.disputes, JSON.stringify(stats)).toBe(0);

      // idle receiver: one entry at a time still lands with its own frame
      const before = n.single + n.batch;
      type(ea, ba, 0, "solo ");
      expect(await until(() => eb.text() === ea.doc)).toBe(true);
      expect(n.single + n.batch).toBe(before + 1);
    } finally {
      for (const p of [alice, bob, ...ws]) await p.engine.dispose?.();
    }
  }, 60000);
});
