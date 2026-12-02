// SPEC 4.3 item 5 (design-gate C15 on cee7ed5): a WASM trap in the header decode (decodeImportBlobMeta) of remote bytes
// is never read as unreadable bytes. Before: guardImportBlob, the room's entry decode (openAndApply), a cold doc's
// peer-id check at hydration and importRemote's peer-id check caught WebAssembly.RuntimeError and went on as if the
// bytes were bad, leaving a poisoned instance running. After: the trap reaches the watched window, which reports it
// (onTrap: the Worker host quarantines the op and replaces the Worker).
import { describe, expect, it, vi } from "vitest";

const MARK = "XMETATRAPX-c15";
const armed = vi.hoisted(() => ({ on: false }));
vi.mock("loro-crdt", async (orig) => {
  const m = (await orig()) as Record<string, unknown>;
  const real = m.decodeImportBlobMeta as (u: Uint8Array, c: boolean) => unknown;
  const mk = new TextEncoder().encode("XMETATRAPX-c15");
  const has = (b: Uint8Array) => { outer: for (let i = 0; i + mk.length <= b.length; i++) { for (let j = 0; j < mk.length; j++) if (b[i + j] !== mk[j]) continue outer; return true; } return false; };
  return { ...m, decodeImportBlobMeta: (u: Uint8Array, c: boolean) => { if (armed.on && has(u)) throw new WebAssembly.RuntimeError("unreachable"); return real(u, c); } };
});

import { LoroDoc } from "loro-crdt";
import { guardImportBlob } from "../../../packages/core/src/doc/inspect.js";
import { DocSet } from "../../../packages/core/src/doc/docs.js";
import { zeros } from "../../../packages/core/src/util/bytes.js";
import { RealClock, MemRelay, makePeer, MemEditor, type FakeClock } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

const marked = () => { const d = new LoroDoc(); d.setPeerId(5n); d.getText("body").insert(0, `${MARK} hi`); d.commit(); const u = d.export({ mode: "update" }); d.free(); return u; };
const until = async (f: () => boolean, ms = 15000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 10)); } return true; };

describe("a WASM trap in a header decode is not swallowed (C15)", () => {
  it("guardImportBlob rethrows the trap; unarmed it passes the same bytes", () => {
    const u = marked();
    expect(guardImportBlob(u)).toBeNull();
    armed.on = true;
    try { expect(() => guardImportBlob(u)).toThrow(WebAssembly.RuntimeError); } finally { armed.on = false; }
  });

  it("a cold doc's peer-id check at hydration and importRemote's peer-id check rethrow the trap", async () => {
    const docs = new DocSet(11n, { localUpdate() {}, changed() {}, mintPeer: (old) => old + 1000n });
    const snap = new Map<string, Uint8Array>(), pend = new Map<string, Uint8Array[]>();
    docs.io = { async getSnap(k) { return snap.get(k) ?? null; }, async putSnap(k, v) { snap.set(k, v); }, async getPend(k) { return pend.get(k) ?? null; }, async putPend(k, v) { pend.set(k, v); }, async delPend(k) { pend.delete(k); } };
    const cold = zeros(16); cold[15] = 7; const hot = zeros(16); hot[15] = 8;
    docs.importRemote(cold, marked(), false);
    docs.get(hot);
    armed.on = true;
    try {
      expect(() => docs.get(cold)).toThrow(WebAssembly.RuntimeError);
      expect(() => docs.importRemote(hot, marked(), false)).toThrow(WebAssembly.RuntimeError);
    } finally { armed.on = false; }
    expect(docs.get(cold).getText("body").toString()).toBe(`${MARK} hi`);   // negative control: unarmed, it hydrates
  });

  it("the room's entry decode reports the trap to the window (onTrap) instead of quarantining it as undecodable", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const traps: string[] = [];
    const a = makePeer(relay, clock as unknown as FakeClock, 1501, { name: "Alice" });
    const b = makePeer(relay, clock as unknown as FakeClock, 1502, { name: "Bob", internals: { onTrap: (_r, oh) => { traps.push(oh); } } });
    try {
      const sa = await a.engine.createShare("n/t.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba: BoundDoc = await sa.bind("n/t.md", ea);
      ea.doc = "hello"; ba.local([{ from: 0, to: 0, insert: "hello" }]);
      const sb = await b.engine.mountShare(await sa.makeLink(3), "m/t.md");
      const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/t.md", eb);
      expect(await until(() => eb.text() === "hello")).toBe(true);
      armed.on = true;
      ea.doc = `hello ${MARK}`; ba.local([{ from: 5, to: 5, insert: ` ${MARK}` }]);
      expect(await until(() => traps.length > 0), `traps ${traps}, bob alerts ${b.alerts()}`).toBe(true);
      expect(traps[0]).toMatch(/^[0-9a-f]{64}$/);
    } finally { armed.on = false; await b.engine.dispose?.(); await a.engine.dispose?.(); }
  }, 60_000);
});
