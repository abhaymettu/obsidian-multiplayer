// Core hardening 2026-11-30: the engine hooks P3 (plugin) and P4 (agent-peer) asked for, and the core findings P4's
// design-gate left to core (RESULT-p4-agent-peer.md "Not fixed"): C6 awaitDurable returns the chain point, C8 an own
// acknowledged entry the rules refuse marks the doc DIVERGED, C19 a paused agent key's outbox is held, C42 per-character
// authorship, C46 quarantined entries with their seq; P3 proposalText, listVersions, ownCertExpiry.
import { describe, expect, it } from "vitest";
import { b64u, hex } from "../../../packages/core/src/util/bytes.js";
import { agentWorld, type Actor } from "./akill-world.js";

type Inner = {
  docIdFor(p: string, c: boolean): Uint8Array;
  docs: { get(id: Uint8Array): import("loro-crdt").LoroDoc };
  room: { outbox: unknown[]; quarantine(oh: string, cap: Uint8Array | null, d: string): void; entryHashes: Map<string, bigint> };
};
const inner = (a: Actor) => a.share as unknown as Inner;
const rawEdit = (a: Actor, rel: string, s: string) => {
  // bypasses agentEdit (and agent-peer's PAUSED gate): what an in-flight write or a mount-mode disk write leaves queued
  const d = inner(a).docs.get(inner(a).docIdFor(a.path(rel), false)); const t = d.getText("body"); t.insert(t.length, s); t.free(); d.commit();
};
const logFrom = (w: Awaited<ReturnType<typeof agentWorld>>, a: Actor) => w.relay.room(a.share.roomIdB64u)!.log.length;

describe("core hooks for P3 and P4", () => {
  it("P3: proposalText and ProposalInfo.text give the file as accepting the proposal would leave it", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "---\ntitle: W\n---\nhello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Prop", slug: "prop", mode: "propose" }));
    const ag = await w.agent(k.key, "prop");
    const v = await ag.share.read(ag.path("Welcome.md"));
    await w.drive(ag.share.agentEdit(ag.path("Welcome.md"), v.version, { newText: v.text + "agent line\n" }, "propose"));
    await w.settle(2000);
    const ps = w.bob.share.proposals(w.bob.path("Welcome.md"));
    expect(ps.length).toBe(1);
    expect(w.bob.share.proposalText?.(w.bob.path("Welcome.md"), ps[0]!.pidHex)).toBe("---\ntitle: W\n---\nhello\nagent line\n");
    expect(ps[0]!.text).toBe("---\ntitle: W\n---\nhello\nagent line\n");
    expect((await w.bob.share.read(w.bob.path("Welcome.md"))).text).toBe("---\ntitle: W\n---\nhello\n");
  }, 60000);

  it("P3: listVersions lists each sequenced entry with its author, and each version reads back", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Writer", slug: "writer" }));
    const ag = await w.agent(k.key, "writer");
    const step = async (a: Actor, s: string) => { const v = await a.share.read(a.path("Welcome.md")); await w.drive(a.share.agentEdit(a.path("Welcome.md"), v.version, { newText: v.text + s }, "direct")); await w.settle(1500); };
    await step(w.alice, "one\n"); await step(ag, "two\n"); await step(w.alice, "three\n");
    for (const who of [w.bob, w.alice]) {
      const vs = await who.share.listVersions!(who.path("Welcome.md"));
      const texts = await Promise.all(vs.map(async (v) => (await who.share.read(who.path("Welcome.md"), v.version)).text));
      expect(texts.slice(-3)).toEqual(["hello\none\n", "hello\none\ntwo\n", "hello\none\ntwo\nthree\n"]);
      const last3 = vs.slice(-3);
      expect(last3.map((v) => v.agent)).toEqual([false, true, false]);
      expect(last3[1]!.capIdB64u).toBe(k.capIdB64u); expect(last3[1]!.name).toBe("Writer");
      expect(last3[0]!.seq).toBeLessThan(last3[1]!.seq);
    }
  }, 60000);

  it("P3: ownCertExpiry is the device's own leaf expiry (0 for an unexpiring ADMIN cert)", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Exp", slug: "exp", expiresInS: 3600 }));
    const ag = await w.agent(k.key, "exp");
    expect(w.alice.share.ownCertExpiry!()).toBe(0);
    expect(ag.share.ownCertExpiry!()).toBe(Number(k.expiresAt));
    expect(Number(k.expiresAt)).toBeGreaterThan(0);
  }, 60000);

  it("C6: awaitDurable returns the seq and chain hash the relay sequenced the change at", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Dur", slug: "dur" }));
    const ag = await w.agent(k.key, "dur");
    const v = await ag.share.read(ag.path("Welcome.md"));
    await w.drive(ag.share.agentEdit(ag.path("Welcome.md"), v.version, { newText: "hello durable\n" }, "direct"));
    const id = inner(ag).docIdFor(ag.path("Welcome.md"), false);
    const p = await w.drive(ag.share.awaitDurable!([id]));
    const row = w.relay.room(ag.share.roomIdB64u)!.log.find((r) => r.seq === BigInt(p.seq))!;
    expect(p.seq).toBeGreaterThan(0);
    expect(hex(row.chainHash)).toBe(p.chainHashHex);
    // a person's edit sequenced later does not move the agent's point for this doc
    await w.drive(w.alice.share.agentEdit(w.alice.path("Welcome.md"), (await w.alice.share.read(w.alice.path("Welcome.md"))).version, { newText: "hello durable\nalice\n" }, "direct"));
    await w.settle(1500);
    expect((await w.drive(ag.share.awaitDurable!([id]))).seq).toBe(p.seq);
  }, 60000);

  it("C42: authorship names who wrote each character: a person inside an agent's text is a person", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Auth", slug: "auth" }));
    const ag = await w.agent(k.key, "auth");
    let v = await ag.share.read(ag.path("Welcome.md"));
    await w.drive(ag.share.agentEdit(ag.path("Welcome.md"), v.version, { newText: "hello\n> [!agent] plan AB\n" }, "direct"));
    await w.settle(1500);
    v = await w.alice.share.read(w.alice.path("Welcome.md"));
    await w.drive(w.alice.share.agentEdit(w.alice.path("Welcome.md"), v.version, { newText: "hello\n> [!agent] plan AxB\n" }, "direct"));
    await w.settle(1500);
    const text = (await w.bob.share.read(w.bob.path("Welcome.md"))).text;
    expect(text).toBe("hello\n> [!agent] plan AxB\n");
    const runs = await w.bob.share.authorship!(w.bob.path("Welcome.md"));
    const at = (i: number) => runs.find((r) => r.from <= i && i < r.to)!;
    const x = text.indexOf("x"), a = text.indexOf("plan");
    expect(at(x).agent).toBe(false); expect(at(x).capIdB64u).toBe(b64u((w.alice.share as unknown as { rec: { capId: Uint8Array } }).rec.capId));
    expect(at(a).agent).toBe(true); expect(at(a).capIdB64u).toBe(k.capIdB64u);
    expect(runs[0]!.from).toBe(0); expect(runs.at(-1)!.to).toBe(text.length);
    const span = await w.bob.share.authorship!(w.bob.path("Welcome.md"), a, text.length);
    expect(span.some((r) => r.agent === false)).toBe(true);
  }, 60000);

  it("C19: a paused agent key's queued ops stay in its outbox and go out on resume", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Held", slug: "held" }));
    const ag = await w.agent(k.key, "held");
    await w.drive(w.alice.share.setPolicy({ agent: k.capIdB64u, owner: { state: "paused" } }));
    await w.settle(1500);
    const n0 = logFrom(w, ag);
    rawEdit(ag, "Welcome.md", "while paused\n");
    await w.settle(3000);
    expect(logFrom(w, ag)).toBe(n0);
    expect(inner(ag).room.outbox.length).toBeGreaterThan(0);
    expect(await w.drive(w.bob.share.read(w.bob.path("Welcome.md"))).then((r) => r.text)).toBe("hello\n");
    await w.drive(w.alice.share.setPolicy({ agent: k.capIdB64u, owner: { state: "live" } }));
    await w.settle(3000);
    expect(inner(ag).room.outbox.length).toBe(0);
    expect((await w.bob.share.read(w.bob.path("Welcome.md"))).text).toBe("hello\nwhile paused\n");
  }, 60000);

  it("C8: an own acknowledged entry the import rules refuse marks the doc DIVERGED", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Div", slug: "div" }));
    const ag = await w.agent(k.key, "div");
    await w.drive(w.alice.share.setPolicy({ agent: k.capIdB64u, sponsor: { mode: "read" } }));
    await w.settle(1500);
    expect(await ag.share.diverged!()).toEqual([]);
    rawEdit(ag, "Welcome.md", "read mode write\n");
    await w.settle(3000);
    expect(ag.alerts("DIVERGED").length).toBe(1);
    const d = await ag.share.diverged!();
    expect(d.map((x) => x.path)).toEqual([ag.path("Welcome.md")]);
    expect((await w.bob.share.read(w.bob.path("Welcome.md"))).text).toBe("hello\n");
  }, 60000);

  it("C46: quarantined() lists entries not imported here, with their seq and doc", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    expect(await w.bob.share.quarantined!()).toEqual([]);
    const v = await w.alice.share.read(w.alice.path("Welcome.md"));
    await w.drive(w.alice.share.agentEdit(w.alice.path("Welcome.md"), v.version, { newText: "hello\nmore\n" }, "direct"));
    await w.settle(1500);
    const [oh, seq] = [...inner(w.bob).room.entryHashes].at(-1)!;
    inner(w.bob).room.quarantine(oh, null, "test: as an undecryptable entry");
    const q = await w.bob.share.quarantined!();
    expect(q).toEqual([{ opHashHex: oh, seq: Number(seq) }]);
  }, 60000);
});
