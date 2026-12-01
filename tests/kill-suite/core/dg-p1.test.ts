// Design-gate (Neon, bdb013e) serious lines on the P1 core, each pinned by a red-first case.
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { agentWorld, type Actor } from "./akill-world.js";

type RoomLike = { o: { roomId: Uint8Array; me: { capId: Uint8Array }; hedger: unknown; compactSeqs?: number }; curEpoch: number; head: { seq: bigint }; keys(e: number): Uint8Array | undefined; send(t: number, b: Uint8Array, e?: number): number; commitCheckpoint(): Promise<boolean> };
const roomOf = (a: Actor) => (a.share as unknown as { room: RoomLike }).room;
const forgedPresence = (lastSeq: bigint): W.PresencePlain => ({ colorIdx: 1, shape: 1, flags: 0, initials: "EV ", name: "evil", docId: new Uint8Array(16), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 30000, lastSeq, chain16: new Uint8Array(16).fill(0xee) });
const forge = (a: Actor, p: W.PresencePlain) => { const r = roomOf(a); r.send(W.FT.EPHEMERAL, C.sealEphemeral(r.keys(r.curEpoch)! as never, r.o.roomId, r.o.me.capId, W.encodePresencePlain(p), r.o.hedger as never), r.curEpoch); };

describe("design-gate P1 core lines", () => {
  it("C13: a role-3 agent's presence reporting a divergent chain is not a 5.8 (b) fork report (no detach)", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
    const ag = await w.agent(k.key, "rogue");
    await w.settle(500);
    expect(roomOf(w.bob).head.seq).toBeGreaterThan(2n);
    forge(ag, forgedPresence(2n));
    await w.settle(500);
    expect(w.bob.alerts("ERR_RELAY_EQUIVOCATION")).toEqual([]);
    expect(w.bob.share.state).toBe("live");
    expect(w.alice.share.state).toBe("live");
  }, 60000);

  it("C8: a checkpoint header authored by an agent cap is never adopted, attested or served to a joiner (E-A3)", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" }, relay: { mutant: { agentCheckpointQuorum: true } } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
    // the rogue agent build commits a checkpoint anyway (null arm lifts its own E-A3 check; the relay's arm makes it lax)
    const ag = await w.agent(k.key, "rogue", { mutant: { agentCheckpointQuorum: true } });
    await w.settle(500);
    const r = roomOf(ag); r.o.compactSeqs = 1;
    expect(await w.drive(r.commitCheckpoint())).toBe(true);
    await w.settle(3000);
    // people's devices neither adopt nor attest it, so it never turns VERIFIED and stays live everywhere
    for (const p of [w.alice, w.bob]) { expect(p.share.state).toBe("live"); expect((p.share as unknown as { room: { coversSeq: bigint } }).room.coversSeq).toBe(0n); }
    const ck = [...w.relay.room(w.alice.share.roomIdB64u)!.ckpts.values()];
    expect(ck.map((c) => c.status)).toEqual([1]);
    const carol = await w.member("carol");
    await w.settle(1000);
    const used = (carol.share as unknown as { room: { coversSeq: bigint } }).room.coversSeq;
    expect({ state: carol.share.state, covers: used }).toEqual({ state: "live", covers: 0n });   // joined by replay, not from the agent's checkpoint
  }, 60000);

  it("C8: makeAgentKey re-rolls a key whose tag32 collides with a cap the room knows (2.5.1)", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const sh = w.alice.share as unknown as { tagTaken(t: number): boolean };
    const seen: number[] = []; const orig = sh.tagTaken?.bind(sh);
    sh.tagTaken = (t: number) => { seen.push(t); return seen.length === 1 ? true : (orig ? orig(t) : false); };
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "A", slug: "a" }));
    expect(seen.length).toBeGreaterThanOrEqual(2);
    const cap = Uint8Array.from(atob(k.capIdB64u.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(C.tag32(cap)).toBe(seen[seen.length - 1]);
    expect(C.tag32(cap)).not.toBe(seen[0]);
  }, 60000);
});

import { judgeAR1, type Policy } from "../../../packages/core/src/doc/rules.js";
describe("design-gate U3: AR1 creation rules", () => {
  const pol = (agents: Record<string, unknown>): Policy => ({ agents, all_agents: "live" } as unknown as Policy);
  const admin = { capId: new Uint8Array(16).fill(1), role: 4, agent: false, pub: new Uint8Array(32), leaf: new Uint8Array(0) };
  const x = "ab".repeat(16), y = "cd".repeat(16);
  const verify = (capHex: string) => () => ({ capId: Uint8Array.from(capHex.match(/../g)!.map((h) => parseInt(h, 16))), issuerPub: new Uint8Array(32), expiresAt: 100n });
  it("an empty agents[X] map is a creation without a cert (no early accept)", () => {
    expect(judgeAR1(pol({}), pol({ [x]: {} }), admin, verify(x))).toMatch(/without a cert/);
  });
  it("two agents created in one commit with the same slug: the second is refused", () => {
    const rec = (cap: string) => ({ cert: new Uint8Array(4), slug: "dup", expires_at: 100 });
    let n = 0; const v = () => { n++; return verify(n === 1 ? x : y)(); };
    expect(judgeAR1(pol({}), pol({ [x]: rec(x), [y]: rec(y) }), admin, v)).toMatch(/slug already registered/);
  });
});

describe("design-gate U1: read, restore and agentEdit use the file kind's projection", () => {
  it("frontmatter and CSV round-trip through read(at), agentEdit(newText) and restore", async () => {
    const md0 = "---\ntitle: Plan\ntags: [a, b]\n---\nbody line\n", csv0 = "id,name\n1,ann\n2,bo\n";
    const w = await agentWorld({ files: { "Plan.md": md0, "T.csv": csv0 } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Ed", slug: "ed" }));
    const ag = await w.agent(k.key, "ed");
    await w.settle(500);
    const r0 = await ag.share.read(ag.path("Plan.md"));
    expect(r0.text).toBe(md0);
    expect((await ag.share.read(ag.path("T.csv"))).text).toBe(csv0);
    await ag.share.agentEdit(ag.path("Plan.md"), r0.version, { newText: r0.text.replace("title: Plan", "title: Plan v2") + "more\n" }, "direct");
    await ag.share.agentEdit(ag.path("T.csv"), (await ag.share.read(ag.path("T.csv"))).version, { newText: csv0 + "3,cy\n" }, "direct");
    await w.settle(1000);
    expect((await w.alice.share.read(w.alice.path("Plan.md"))).text).toBe("---\ntitle: Plan v2\ntags: [a, b]\n---\nbody line\nmore\n");
    expect((await w.alice.share.read(w.alice.path("T.csv"))).text).toBe(csv0 + "3,cy\n");
    expect((await ag.share.read(ag.path("Plan.md"), r0.version)).text).toBe(md0);
    await w.drive(w.alice.share.restore(w.alice.path("Plan.md"), r0.version));
    await w.settle(1000);
    expect((await ag.share.read(ag.path("Plan.md"))).text).toBe(md0);
  }, 60000);
});

import { docOf, textOf, capOf } from "./akill-world.js";
import { fromLoroFr, frToJson } from "../../../packages/core/src/disk/repair.js";
describe("design-gate C21: a derived ingest peer is verified against the projected bytes", () => {
  const hexOf = (b: Uint8Array) => [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
  it("a disk-kind change whose projection does not hash to its b3 is refused (ERR_PEER_UNBOUND), not imported", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    await w.settle(500);
    const s = w.bob.share as unknown as { docs: { importLocal(id: Uint8Array, u: Uint8Array): void }; docIdFor(p: string, c: boolean): Uint8Array };
    const id = s.docIdFor(w.bob.path("Welcome.md"), false);
    const doc = docOf(w.bob, "Welcome.md");
    const base = fromLoroFr(doc.frontiers() as Array<{ peer: string; counter: number }>);
    const claimed = C.blake3(new TextEncoder().encode("hello\nharmless\n"));
    const f = doc.fork(); f.setPeerId(C.ingestPeerB3(id, base, claimed, 1));
    f.getText("body").insert(6, "FORGED payload\n");
    f.commit({ message: JSON.stringify({ kind: "disk", base: frToJson(base), result: "x", algo: 1, b3: hexOf(claimed) }) });
    s.docs.importLocal(id, f.export({ mode: "update", from: doc.oplogVersion() })); f.free();
    await w.settle(2000);
    expect(w.alice.alerts("ERR_PEER_UNBOUND").length).toBeGreaterThan(0);
    expect(await textOf(w.alice, "Welcome.md")).toBe("hello\n");
  }, 60000);

  it("a large honest ingest (one commit Loro splits into several changes) passes PB", async () => {
    const big = ("x".repeat(59) + "\n").repeat(100);
    const w = await agentWorld({ files: { "Big.md": big } });
    await w.settle(1000);
    expect(await textOf(w.bob, "Big.md")).toBe(big);
    for (const a of [w.alice, w.bob]) expect(a.alerts("ERR_PEER_UNBOUND")).toEqual([]);
  }, 60000);
  it("an honest disk edit (human, and an agent with a mounted folder) passes PB everywhere", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    await w.settle(500);
    w.bob.vfs!.externalWrite(w.bob.path("Welcome.md"), "hello\nfrom bob's disk\n");
    await w.settle(3000);
    expect(await textOf(w.alice, "Welcome.md")).toBe("hello\nfrom bob's disk\n");
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Scribe", slug: "scribe" }));
    const ag = await w.agent(k.key, "scribe", { disk: true });
    await w.settle(2000);
    expect(await textOf(ag, "Welcome.md")).toBe("hello\nfrom bob's disk\n");
    ag.vfs!.externalWrite(ag.path("Welcome.md"), "hello\nfrom bob's disk\nand the agent's\n");
    await w.settle(3000);
    expect(await textOf(w.alice, "Welcome.md")).toBe("hello\nfrom bob's disk\nand the agent's\n");
    for (const a of [w.alice, w.bob, ag]) expect(a.alerts("ERR_PEER_UNBOUND")).toEqual([]);
  }, 60000);
});

describe("design-gate C26: pause violation and offline ADMIN `removed`", () => {
  const revoked = (a: Actor, capB64u: string) => (a.share as unknown as { room: { revoked: Map<string, unknown> | Set<string> } }).room.revoked.has([...Uint8Array.from(atob(capB64u.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))].map((v) => v.toString(16).padStart(2, "0")).join(""));
  const edit = async (ag: Actor, s: string) => { const v = await ag.share.read(ag.path("Welcome.md")); await ag.share.agentEdit(ag.path("Welcome.md"), v.version, { newText: v.text + s }, "direct"); };
  it("an agent still writing 5 s after an ADMIN pause was acknowledged is revoked; one mid-write inside 5 s is not", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
    // a rogue agent ignores the pause: the honest engine holds a paused key's outbox (C19), so the null arm sends
    const ag = await w.agent(k.key, "rogue", { mutant: { noPauseHold: true } });
    await w.drive(w.alice.share.setPolicy({ agent: k.capIdB64u, owner: { state: "paused" } }));
    await edit(ag, "mid-write\n"); await w.settle(1500);
    expect(revoked(w.alice, k.capIdB64u)).toBe(false);
    await w.clock.advance(5000);
    await edit(ag, "kept writing\n"); await w.settle(3000);
    expect(revoked(w.alice, k.capIdB64u)).toBe(true);
    expect(w.alice.events.some((e) => e.type === "alert" && /kept writing\. Revoked\./.test(e.alert.detail))).toBe(true);
  }, 60000);

  it("an ADMIN that was offline when a sponsor set `removed` revokes the agent once it is back", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.bob.share.makeAgentKey({ name: "Bob's", slug: "bobs" }));
    await w.settle(1000);
    w.alice.transport.offline = true; for (const s of (w.alice.transport as unknown as { sockets: Array<{ close(c: number): void }> }).sockets) s.close(1006);
    await w.settle(500);
    await w.drive(w.bob.share.setPolicy({ agent: k.capIdB64u, sponsor: { state: "removed" } }));
    await w.settle(1000);
    expect(revoked(w.alice, k.capIdB64u)).toBe(false);
    w.alice.transport.offline = false; await w.drive(w.alice.engine.resume());
    await w.settle(5000);
    expect(revoked(w.alice, k.capIdB64u)).toBe(true);
    expect(revoked(w.bob, k.capIdB64u)).toBe(true);
  }, 60000);
});

describe("design-gate C9: expired agent caps", () => {
  const hexCap = (b: string) => [...Uint8Array.from(atob(b.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))].map((v) => v.toString(16).padStart(2, "0")).join("");
  it("an ADMIN device revokes every expired registered agent cap in one batched EPOCH_ROTATE", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k1 = await w.drive(w.alice.share.makeAgentKey({ name: "One", slug: "one", expiresInS: 3600 }));
    const k2 = await w.drive(w.alice.share.makeAgentKey({ name: "Two", slug: "two", expiresInS: 3600 }));
    await w.settle(1000);
    const room = (w.alice.share as unknown as { room: { revoked: { has(k: string): boolean }; curEpoch: number } }).room;
    const e0 = room.curEpoch;
    expect([room.revoked.has(hexCap(k1.capIdB64u)), room.revoked.has(hexCap(k2.capIdB64u))]).toEqual([false, false]);
    await w.clock.advance(3_601_000);
    await w.settle(3000);
    expect([room.revoked.has(hexCap(k1.capIdB64u)), room.revoked.has(hexCap(k2.capIdB64u))]).toEqual([true, true]);
    expect(room.curEpoch).toBe(e0 + 1);
  }, 60000);
});

describe("design-gate C17: Plan 2 join with a barrier tail entry", () => {
  it("a joiner using a checkpoint judges a post-checkpoint agent entry after the checkpoint docs (policy) are in", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    await w.settle(500);
    const r = roomOf(w.alice); r.o.compactSeqs = 1;
    expect(await w.drive(r.commitCheckpoint())).toBe(true);
    r.o.compactSeqs = 1e9;                       // no later checkpoint: the agent's entries stay in the tail
    await w.settle(3000);
    const covers = (w.alice.share as unknown as { room: { coversSeq: bigint } }).room.coversSeq;
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Scribe", slug: "scribe" }));
    const ag = await w.agent(k.key, "scribe");
    await w.settle(500);
    const v = await ag.share.read(ag.path("Welcome.md"));
    await ag.share.agentEdit(ag.path("Welcome.md"), v.version, { newText: "hello\nagent tail\n" }, "direct");
    await w.settle(2000);
    expect(await textOf(w.alice, "Welcome.md")).toBe("hello\nagent tail\n");
    const carol = await w.member("carol");
    await w.settle(3000);
    expect((carol.share as unknown as { room: { coversSeq: bigint } }).room.coversSeq).toBe(covers);   // Plan 2 from the checkpoint before the agent
    expect(covers).toBeGreaterThan(0n);
    expect(carol.alerts("ERR_AGENT_MODE")).toEqual([]);
    expect(await textOf(carol, "Welcome.md")).toBe("hello\nagent tail\n");
  }, 60000);
});

import { LoroDoc } from "loro-crdt";
import { ingestText, projectText, opaqueReason } from "../../../packages/core/src/disk/project.js";
describe("design-gate C18/C34/C35: file kinds (G0 stamp, records, DRAFT parse, CSV over cap)", () => {
  const vv = (d: LoroDoc) => JSON.stringify([...(d.oplogVersion().toJSON() as Map<string, number>)]);
  it("C18: the first content commit stamps meta.kind and meta.schema; a newer schema or unknown kind is opaque", () => {
    const d = new LoroDoc(); ingestText(d, "a.md", "x"); d.commit();
    expect([d.getMap("meta").get("kind"), d.getMap("meta").get("schema")]).toEqual(["md", 1]);
    const j = new LoroDoc(); ingestText(j, "log/a.jsonl", "{}\n"); j.commit();
    expect(j.getMap("meta").get("kind")).toBe("records");
    expect(opaqueReason(d)).toBe(null);
    d.getMap("meta").set("schema", 2); d.commit();
    expect(opaqueReason(d)).toMatch(/newer/);
    const u = new LoroDoc(); u.getMap("meta").set("kind", "sheet"); u.commit();
    expect(opaqueReason(u)).toMatch(/unknown/);
  });
  it("C34: records lines are never split or merged; concurrent appends land as contiguous runs; CRLF and final newline kept", () => {
    const d = new LoroDoc(); d.setPeerId(1n);
    expect(ingestText(d, "a.jsonl", '{"a":1}\r\n{"b":2}\r\n')).toEqual({ ok: true, draft: false }); d.commit();
    expect(projectText(d, "a.jsonl")).toBe('{"a":1}\r\n{"b":2}\r\n');
    const f1 = d.fork(); f1.setPeerId(2n); const f2 = d.fork(); f2.setPeerId(3n);
    ingestText(f1, "a.jsonl", '{"a":1}\r\n{"b":2}\r\n{"x":1}\r\n{"x":2}\r\n'); f1.commit();
    ingestText(f2, "a.jsonl", '{"a":1}\r\n{"b":2}\r\n{"y":1}\r\n{"y":2}\r\n'); f2.commit();
    d.import(f1.export({ mode: "update" })); d.import(f2.export({ mode: "update" }));
    const out = projectText(d, "a.jsonl");
    expect(out.endsWith("\r\n")).toBe(true);
    const lines = out.slice(0, -2).split("\r\n");
    const written = new Set(['{"a":1}', '{"b":2}', '{"x":1}', '{"x":2}', '{"y":1}', '{"y":2}']);
    expect(lines.every((l) => written.has(l))).toBe(true);
    expect(lines.length).toBe(6);
    const ix = (s: string) => lines.indexOf(s);
    expect(ix('{"x":2}') - ix('{"x":1}')).toBe(1);
    expect(ix('{"y":2}') - ix('{"y":1}')).toBe(1);
  });
  it("C35: .json and .yaml bytes that fail to parse are DRAFT and change nothing", () => {
    const d = new LoroDoc(); ingestText(d, "c.json", '{"a": 1}\n'); d.commit();
    const before = vv(d);
    expect(ingestText(d, "c.json", '{"a": ')).toEqual({ ok: true, draft: true }); d.commit();
    expect(vv(d)).toBe(before);
    expect(projectText(d, "c.json")).toBe('{"a": 1}\n');
    const y = new LoroDoc();
    expect(ingestText(y, "c.yaml", "a: [1, 2\n")).toEqual({ ok: true, draft: true }); y.commit();
    expect(vv(y)).toBe("[]");
  });
  it("C34: a CSV over the CSV cap on a fresh doc becomes `records` (under 8 MiB), round-tripping byte-exact", () => {
    const row = "1,abcdefghijklmnopqrstuvwxyz0123456789,ABCDEFGHIJKLMNOPQRSTUVWXYZ\n";
    const text = "id,a,b\n" + row.repeat(Math.ceil((2 * 1024 * 1024 + 10) / row.length));
    const d = new LoroDoc(); expect(ingestText(d, "big.csv", text)).toEqual({ ok: true, draft: false }); d.commit();
    expect(d.getMap("meta").get("kind")).toBe("records");
    expect(projectText(d, "big.csv") === text).toBe(true);
  });
});

describe("design-gate C18/C36: newer-app docs and unparseable merges on disk", () => {
  it("C18: a doc stamped with a newer schema is held off the disk (ERR_NEEDS_NEWER_APP) and refused by read and agentEdit", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    await w.settle(500);
    const d = docOf(w.bob, "Welcome.md");
    d.getMap("meta").set("schema", 2); d.getText("body").insert(6, "v2 body\n"); d.commit({ message: JSON.stringify({ kind: "test" }) });
    await w.settle(3000);
    expect(w.alice.alerts("ERR_NEEDS_NEWER_APP").length).toBe(1);
    expect(new TextDecoder().decode((await w.alice.vfs!.read(w.alice.path("Welcome.md")))!)).toBe("hello\n");
    await expect(w.alice.share.read(w.alice.path("Welcome.md"))).rejects.toThrow(/NEEDS_NEWER_APP/);
    // a local disk edit is not ingested into the opaque doc either
    w.alice.vfs!.externalWrite(w.alice.path("Welcome.md"), "hello\nlocal\n");
    await w.settle(3000);
    expect(docOf(w.alice, "Welcome.md").getText("body").toString()).toBe("hello\nv2 body\n");
  }, 60000);

  it("C36: a JSON merge that no longer parses keeps the file and writes the merge to a conflict file beside it", async () => {
    const w = await agentWorld({ files: { "a.json": '{"a": 1}\n' } });
    await w.settle(1000);
    w.alice.transport.offline = true; for (const s of (w.alice.transport as unknown as { sockets: Array<{ close(c: number): void }> }).sockets) s.close(1006);
    await w.settle(200);
    w.alice.vfs!.externalWrite(w.alice.path("a.json"), '["a", 1]\n');
    w.bob.vfs!.externalWrite(w.bob.path("a.json"), '{"a": 1, "c": {"d": 4}}\n');
    await w.settle(3000);
    w.alice.transport.offline = false; await w.drive(w.alice.engine.resume());
    await w.settle(5000);
    for (const p of [w.alice, w.bob]) {
      const cur = new TextDecoder().decode((await p.vfs!.read(p.path("a.json")))!);
      expect(() => JSON.parse(cur), `${p.name} a.json: ${cur}`).not.toThrow();
    }
    const names = (await Promise.all([w.alice, w.bob].map((p) => p.vfs!.list(p.root)))).flat().map((e) => e.path).filter((f) => /a \(conflict .+\)\.json$/.test(f));
    expect(names.length).toBeGreaterThan(0);
  }, 60000);
});

describe("design-gate U2: AINV-04 share-bytes rule", () => {
  const body = (n: number, c: string) => (c.repeat(59) + "\n").repeat(Math.ceil(n / 60)).slice(0, n);
  const onDisk = async (a: Actor, rel: string) => { const b = await a.vfs!.read(a.path(rel)); return b ? new TextDecoder().decode(b) : null; };
  it("one remote trash removing more than half the share bytes trips the breaker (no 5-file floor)", async () => {
    const w = await agentWorld({ files: { "a.md": body(6000, "a"), "b.md": body(100, "b"), "c.md": body(100, "c") } });
    await w.settle(1000);
    w.bob.vfs!.externalDelete(w.bob.path("a.md"));
    await w.settle(5000);
    expect(w.alice.alerts("ERR_MASS_WIPE_REMOTE").length).toBeGreaterThan(0);
    expect(await onDisk(w.alice, "a.md")).toBe(body(6000, "a"));
  }, 60000);
  it("shrinks each under half a file still count: removing more than half the share bytes in 60 s trips it", async () => {
    const w = await agentWorld({ files: { "a.md": body(1000, "a"), "b.md": body(1000, "b"), "c.md": body(100, "c") } });
    await w.settle(1000);
    w.bob.vfs!.externalWrite(w.bob.path("a.md"), body(550, "a")); await w.settle(1500);
    w.bob.vfs!.externalWrite(w.bob.path("b.md"), body(550, "b")); await w.settle(1500);
    expect(w.alice.alerts("ERR_MASS_WIPE_REMOTE")).toEqual([]);
    expect(await onDisk(w.alice, "b.md")).toBe(body(550, "b"));
    w.bob.vfs!.externalWrite(w.bob.path("a.md"), body(300, "a")); await w.settle(3000);
    expect(w.alice.alerts("ERR_MASS_WIPE_REMOTE").length).toBeGreaterThan(0);
    expect(await onDisk(w.alice, "a.md")).toBe(body(550, "a"));
  }, 60000);
});

describe("design-gate C41: rollbackCap over frontmatter and CSV, with single-flight claim and orphan/taint lists", () => {
  it("frontmatter keys and CSV rows the agent changed go back; a later human row stays; the claim key is written", async () => {
    const PLAN = "---\ntitle: Plan\ntags: a\n---\nbody\n", CSV = "id,name\n1,ann\n2,bo\n";
    const w = await agentWorld({ files: { "Plan.md": PLAN, "T.csv": CSV } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
    const ag = await w.agent(k.key, "rogue");
    await w.settle(1000);
    const r0 = await ag.share.read(ag.path("Plan.md"));
    await ag.share.agentEdit(ag.path("Plan.md"), r0.version, { newText: "---\ntitle: Hacked\nevil: 1\n---\nbody\n" }, "direct");
    const c0 = await ag.share.read(ag.path("T.csv"));
    await ag.share.agentEdit(ag.path("T.csv"), c0.version, { newText: "id,name\n1,ann\n2,EVIL\n3,evil\n" }, "direct");
    await w.settle(2000);
    expect(await textOf(w.alice, "T.csv")).toBe("id,name\n1,ann\n2,EVIL\n3,evil\n");
    w.bob.vfs!.externalWrite(w.bob.path("T.csv"), "id,name\n1,ann\n2,EVIL\n3,evil\n4,bob\n");
    await w.settle(3000);
    const res = await w.drive(w.alice.share.rollbackCap(capOf(k), { fromSeq: 0 }));
    await w.settle(3000);
    expect(await textOf(w.alice, "Plan.md")).toBe(PLAN);
    expect(await textOf(w.bob, "Plan.md")).toBe(PLAN);
    expect(await textOf(w.alice, "T.csv")).toBe("id,name\n1,ann\n2,bo\n4,bob\n");
    expect(Array.isArray(res.orphans) && Array.isArray(res.tainted)).toBe(true);
    expect(res.claimedBy).toBeUndefined();
    const claims = docOf(w.bob, "Plan.md") && (w.bob.share as unknown as { docs: { index(): import("loro-crdt").LoroDoc } }).docs.index().getMap("claims").toJSON() as Record<string, string>;
    expect(Object.keys(claims).some((key) => key.startsWith(`rollback:`))).toBe(true);
  }, 60000);
});

import { csvDupKeys } from "../../../packages/core/src/doc/csv.js";
describe("design-gate C34: CSV keyed mode (01 3.2: keyCol = first column iff unique and non-empty at first ingest)", () => {
  const forkAs = (d: LoroDoc, peer: bigint) => { const f = d.fork(); f.setPeerId(peer); return f; };
  const base = (text: string) => { const d = new LoroDoc(); d.setPeerId(1n); expect(ingestText(d, "t.csv", text)).toEqual({ ok: true, draft: false }); d.commit(); return d; };
  const merge = (d: LoroDoc, ...fs: LoroDoc[]) => { for (const f of fs) d.import(f.export({ mode: "update", from: d.oplogVersion() })); return projectText(d, "t.csv"); };
  it("two writers adding the same key concurrently converge to one row, holding one writer's line", () => {
    const d = base("id,name\n1,ann\n2,bo\n");
    const a = forkAs(d, 2n), b = forkAs(d, 3n);
    ingestText(a, "t.csv", "id,name\n1,ann\n2,bo\n3,cy\n"); a.commit();
    ingestText(b, "t.csv", "id,name\n1,ann\n2,bo\n3,dee\n"); b.commit();
    const out = merge(d, a, b);
    const threes = out.split("\n").filter((l) => l.startsWith("3,"));
    expect(threes.length).toBe(1);
    expect(["3,cy", "3,dee"]).toContain(threes[0]);
    expect(merge(forkAs(d, 9n), b, a)).toBe(out);
  });
  it("different cells of one key from two writers both land; edit beats a concurrent delete", () => {
    const d = base("id,name,qty\n1,ann,5\n2,bo,6\n");
    const a = forkAs(d, 2n), b = forkAs(d, 3n);
    ingestText(a, "t.csv", "id,name,qty\n1,ANN,5\n2,bo,6\n"); a.commit();
    ingestText(b, "t.csv", "id,name,qty\n1,ann,50\n"); b.commit();
    expect(merge(d, a, b)).toBe("id,name,qty\n1,ANN,50\n2,bo,6\n".replace("2,bo,6\n", "")); // row 2 deleted by b, untouched by a
    const c = forkAs(d, 4n), e = forkAs(d, 5n);
    ingestText(c, "t.csv", "id,name,qty\n1,ANN,50\n2,BO,6\n"); c.commit();
    ingestText(e, "t.csv", "id,name,qty\n1,ANN,50\n"); e.commit();
    expect(merge(d, c, e)).toBe("id,name,qty\n1,ANN,50\n2,BO,6\n");
  });
  it("a raw write duplicating a key keeps both lines byte-exact and counts CSV_DUP_KEY", () => {
    const d = base("id,name\n1,ann\n2,bo\n");
    const t = "id,name\n1,ann\n1,dup\n2,bo\n";
    ingestText(d, "t.csv", t); d.commit();
    expect(projectText(d, "t.csv")).toBe(t);
    expect(csvDupKeys(d)).toBe(1);
  });
  it("control: a first column with repeats at first ingest stays line mode (concurrent equal-key adds both kept)", () => {
    const d = base("a,b\nx,1\nx,2\n");
    const a = forkAs(d, 2n), b = forkAs(d, 3n);
    ingestText(a, "t.csv", "a,b\nx,1\nx,2\ny,3\n"); a.commit();
    ingestText(b, "t.csv", "a,b\nx,1\nx,2\ny,4\n"); b.commit();
    expect(merge(d, a, b).split("\n").filter((l) => l.startsWith("y,")).length).toBe(2);
  });
});
