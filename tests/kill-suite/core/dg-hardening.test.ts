// design-gate check 140239 (core hardening, 2026-11-30): one red-first case per serious line.
// C12/C14 handoffs append-only on the lines list; C15 own entries judged by path rules; C23 checkpoint adopts pending
// proposals; C24 accept keeps frontmatter; C38 outbound 60 s mass-delete window; C48/U3 Worker proposal snapshots;
// U1 UTF-16 splices; U2 link caps mint no agent keys; U4 Plan 2 replay loads cold docs before judging.
import { describe, expect, it } from "vitest";
import { createEngine, type EngineEvent } from "@obsidian-mp/core";
import { FakeClock, MemKeys, MemRelay, MemStore, MemTransport, SeededRng, makePeer, makeWorkerPeer, MemEditor } from "../harness/index.js";
import { agentWorld, capOf, docOf, textOf, type Actor } from "./akill-world.js";

type Room = { commitCheckpoint(): Promise<boolean>; o: { compactSeqs?: number } };
const roomOf = (a: Actor) => (a.share as unknown as { room: Room }).room;
const HO = ".agents/handoffs.jsonl";

async function checkpoint(w: Awaited<ReturnType<typeof agentWorld>>, a: Actor) {
  const r = roomOf(a); r.o.compactSeqs = 1;
  const ok = await w.drive(r.commitCheckpoint()); r.o.compactSeqs = 1e9;
  await w.settle(500);
  return ok;
}

describe("design-gate 140239 core lines", () => {
  it("C12/C14: an agent appends to the handoffs file; rewriting or deleting its lines is refused on every device", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n", [HO]: "{\"n\":1}\n{\"n\":2}\n" } });
    const ke = await w.drive(w.alice.share.makeAgentKey({ name: "Editor", slug: "editor", mode: "editor" }));
    const ed = await w.agent(ke.key, "editor");
    const v0 = await ed.share.read(ed.path(HO));
    await ed.share.agentEdit(ed.path(HO), v0.version, { newText: v0.text + "{\"n\":3}\n" }, "direct");
    await w.settle(2000);
    const appended = "{\"n\":1}\n{\"n\":2}\n{\"n\":3}\n";
    expect([await textOf(w.alice, HO), await textOf(w.bob, HO)]).toEqual([appended, appended]);
    expect([...w.alice.alerts("ERR_PROTECTED_PATH"), ...w.bob.alerts("ERR_PROTECTED_PATH")]).toEqual([]);
    const v1 = await ed.share.read(ed.path(HO));
    await ed.share.agentEdit(ed.path(HO), v1.version, { newText: "{\"n\":9}\n" }, "direct");
    await w.settle(2000);
    console.log("[dg C12] after rewrite", JSON.stringify([await textOf(w.alice, HO), await textOf(w.bob, HO)]));
    expect([await textOf(w.alice, HO), await textOf(w.bob, HO)]).toEqual([appended, appended]);
    expect(w.alice.alerts("ERR_PROTECTED_PATH").length + w.bob.alerts("ERR_PROTECTED_PATH").length).toBeGreaterThan(0);
  }, 120000);

  it("C12 create: an agent's first append creates the handoffs file (empty meta becomes the records meta) and lands everywhere", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const ke = await w.drive(w.alice.share.makeAgentKey({ name: "Editor", slug: "editor", mode: "editor" }));
    const ed = await w.agent(ke.key, "editor");
    await ed.share.agentEdit(ed.path(HO), [], { newText: "{\"n\":1}\n" }, "direct");
    await w.settle(2000);
    console.log("[dg C12 create]", JSON.stringify([await textOf(w.alice, HO), await textOf(w.bob, HO), w.alice.alerts("ERR_PROTECTED_PATH").length]));
    expect([await textOf(w.alice, HO), await textOf(w.bob, HO)]).toEqual(["{\"n\":1}\n", "{\"n\":1}\n"]);
    expect([...w.alice.alerts("ERR_PROTECTED_PATH"), ...w.bob.alerts("ERR_PROTECTED_PATH")]).toEqual([]);
  }, 120000);
  it("C15: own entries every receiver refuses (propose-mode edit, AGENTS.md write) show in diverged()", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n", "AGENTS.md": "rules\n" } });
    const kp = await w.drive(w.alice.share.makeAgentKey({ name: "Proposer", slug: "proposer", mode: "propose" }));
    const ke = await w.drive(w.alice.share.makeAgentKey({ name: "Editor", slug: "editor", mode: "editor" }));
    const pr = await w.agent(kp.key, "proposer"), ed = await w.agent(ke.key, "editor");
    { const v = await pr.share.read(pr.path("Welcome.md")); await pr.share.agentEdit(pr.path("Welcome.md"), v.version, { newText: "hello direct\n" }, "direct"); }
    { const v = await ed.share.read(ed.path("AGENTS.md")); await ed.share.agentEdit(ed.path("AGENTS.md"), v.version, { newText: "rules rewritten\n" }, "direct"); }
    await w.settle(3000);
    const dp = await pr.share.diverged!(), de = await ed.share.diverged!();
    console.log("[dg C15]", JSON.stringify({ dp, de }));
    expect(dp.map((d) => d.path)).toEqual([pr.path("Welcome.md")]);
    expect(de.map((d) => d.path)).toEqual([ed.path("AGENTS.md")]);
    expect(await textOf(w.bob, "AGENTS.md")).toBe("rules\n");
  }, 120000);

  it("C23: a checkpoint committed before the adopter's turn carries the pending proposal in the doc's map", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const kp = await w.drive(w.alice.share.makeAgentKey({ name: "Proposer", slug: "proposer", mode: "propose" }));
    const pr = await w.agent(kp.key, "proposer");
    w.alice.transport.offline = true; w.alice.transport.zombify(); await w.clock.advance(1000);   // the ADMIN adopter is gone
    const v = await pr.share.read(pr.path("Welcome.md"));
    await pr.share.agentEdit(pr.path("Welcome.md"), v.version, { newText: "hello proposed\n" }, "propose");
    await w.clock.advance(300);
    expect((w.bob.share as unknown as { proposalsFor(id: Uint8Array): Map<string, unknown>; docIdFor(p: string, c: boolean): Uint8Array }).proposalsFor((w.bob.share as unknown as { docIdFor(p: string, c: boolean): Uint8Array }).docIdFor(w.bob.path("Welcome.md"), false)).size).toBe(1);
    expect(docOf(w.bob, "Welcome.md").getMap("proposals").size).toBe(0);    // Bob's adopt turn is 5 s away
    const r = roomOf(w.bob); r.o.compactSeqs = 1;
    const p = r.commitCheckpoint(); let done = false; void p.then(() => { done = true; });
    for (let i = 0; i < 20 && !done; i++) await w.clock.advance(100);
    r.o.compactSeqs = 1e9;
    expect(await p).toBe(true);
    console.log("[dg C23] proposals in Bob's doc at commit:", docOf(w.bob, "Welcome.md").getMap("proposals").size);
    expect(docOf(w.bob, "Welcome.md").getMap("proposals").size).toBe(1);
  }, 120000);

  it("C24: accepting a proposal keeps its frontmatter change", async () => {
    const w = await agentWorld({ files: { "Note.md": "---\ntitle: a\n---\nbody\n" } });
    const kp = await w.drive(w.alice.share.makeAgentKey({ name: "Proposer", slug: "proposer", mode: "propose" }));
    const pr = await w.agent(kp.key, "proposer");
    const v = await pr.share.read(pr.path("Note.md"));
    await pr.share.agentEdit(pr.path("Note.md"), v.version, { newText: "---\ntitle: b\n---\nbody two\n" }, "propose");
    await w.settle(2000);
    const [pp] = w.alice.share.proposals(w.alice.path("Note.md")); expect(pp).toBeDefined();
    await w.drive(w.alice.share.acceptProposal(w.alice.path("Note.md"), pp!.pidHex));
    await w.settle(2000);
    console.log("[dg C24]", JSON.stringify([await textOf(w.alice, "Note.md"), await textOf(w.bob, "Note.md")]));
    expect([await textOf(w.alice, "Note.md"), await textOf(w.bob, "Note.md")]).toEqual(["---\ntitle: b\n---\nbody two\n", "---\ntitle: b\n---\nbody two\n"]);
  }, 120000);

  it("C38: a slow wipe (4 files every 2.5 s) trips the 60 s outbound window", async () => {
    const files: Record<string, string> = {}; for (let i = 0; i < 30; i++) files[`f${i}.md`] = `file ${i}\n`;
    const w = await agentWorld({ files });
    for (let r = 0; r < 5; r++) {
      for (let j = 0; j < 4; j++) w.alice.vfs!.externalDelete(w.alice.path(`f${r * 4 + j}.md`));
      await w.clock.advance(2500);
    }
    await w.settle(3000);
    const left = w.bob.share.files().length;
    console.log("[dg C38] Bob files left", left, "alerts", JSON.stringify(w.alice.alerts("MASS_DELETE_HELD")));
    expect(w.alice.alerts("MASS_DELETE_HELD").length).toBe(1);   // P0-4: held (Share delete | Undo), not detached
    expect(left).toBeGreaterThanOrEqual(30 - 5);
  }, 120000);

  it("U1: splices are UTF-16 offsets; one inside a surrogate pair is refused", async () => {
    const w = await agentWorld({ files: { "E.md": "\u{1F600}hello\n" } });
    const ke = await w.drive(w.alice.share.makeAgentKey({ name: "Editor", slug: "editor", mode: "editor" }));
    const ed = await w.agent(ke.key, "editor");
    const v = await ed.share.read(ed.path("E.md"));
    await ed.share.agentEdit(ed.path("E.md"), v.version, { splices: [{ pos: 2, del: 5, insert: "world" }] }, "direct");
    await w.settle(2000);
    expect(await textOf(w.alice, "E.md")).toBe("\u{1F600}world\n");
    const v2 = await ed.share.read(ed.path("E.md"));
    await expect(ed.share.agentEdit(ed.path("E.md"), v2.version, { splices: [{ pos: 1, del: 0, insert: "x" }] }, "direct")).rejects.toThrow(/surrogate/);
  }, 120000);

  it("U2: a link cap (flags 1) mints no agent key", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const lp = makePeer(w.relay, w.clock, 9301, { name: "linky" });
    const sl = await w.drive(lp.engine.mountShare(await w.alice.share.makeLink(3), "l/share")); await w.settle(1500);
    let err = ""; try { await w.drive(sl.makeAgentKey({ name: "X", slug: "x", mode: "editor" })); } catch (e) { err = (e as Error).message; }
    console.log("[dg U2]", err);
    expect(err).toMatch(/only an ADMIN or a direct WRITE member/);
    expect(Object.keys(w.alice.share.policy().agents ?? {})).toEqual([]);
  }, 120000);

  it("C48/U3: a Worker client lists pending proposals (bigint base peers) and adopted ones after a Plan 2 join", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const kp = await w.drive(w.alice.share.makeAgentKey({ name: "Proposer", slug: "proposer", mode: "propose" }));
    const pr = await w.agent(kp.key, "proposer");
    const bea = makeWorkerPeer(w.relay, w.clock, 9401, { name: "Bea" });
    const sb = await w.drive(bea.engine.mountShare(await w.alice.share.makeLink(3), "bea/share")); await w.settle(1500);
    const v = await pr.share.read(pr.path("Welcome.md"));
    await pr.share.agentEdit(pr.path("Welcome.md"), v.version, { newText: "hello proposed\n" }, "propose");
    await w.settle(2000);
    const lb = sb.proposals("bea/share/Welcome.md");
    console.log("[dg C48] Bea proposals", lb.length);
    expect(lb.length).toBe(1);
    expect(sb.proposalText!("bea/share/Welcome.md", lb[0]!.pidHex)).toBe("hello proposed\n");
    // Plan 2 joiner: the kind-2 entry is under the checkpoint, the adopted copy is in the doc's map only
    expect(await checkpoint(w, w.alice)).toBe(true);
    const cy = makeWorkerPeer(w.relay, w.clock, 9402, { name: "Cy" });
    const sc = await w.drive(cy.engine.mountShare(await w.alice.share.makeLink(3), "cy/share")); await w.settle(1500);
    const ec = new MemEditor(new Uint8Array(16)); await w.drive(sc.bind("cy/share/Welcome.md", ec)); await w.settle(1000);
    const lc = sc.proposals("cy/share/Welcome.md");
    console.log("[dg U3] Cy proposals", lc.length);
    expect(lc.length).toBe(1);
  }, 120000);

  it("U4: a Plan 2 joiner with cold docs imports a derived-peer disk edit and an agent handoff append from the tail", async () => {
    const files: Record<string, string> = { [HO]: "{\"n\":1}\n" }; for (let i = 0; i < 6; i++) files[`f${i}.md`] = `file ${i}\n`;
    const w = await agentWorld({ files });
    const ke = await w.drive(w.alice.share.makeAgentKey({ name: "Editor", slug: "editor", mode: "editor" }));
    const ed = await w.agent(ke.key, "editor");
    expect(await checkpoint(w, w.alice)).toBe(true);
    w.bob.vfs!.externalWrite(w.bob.path("f2.md"), "file 2 edited on Bob's disk\n"); await w.settle(3000);
    { const v = await ed.share.read(ed.path(HO)); await ed.share.agentEdit(ed.path(HO), v.version, { newText: v.text + "{\"n\":2}\n" }, "direct"); }
    await w.settle(2000);
    for (let i = 0; i < 6; i++) if (i !== 2) await w.drive(w.alice.share.read(w.alice.path(`f${i}.md`)));
    const events: EngineEvent[] = [];
    const carol = createEngine({ transport: new MemTransport(w.relay), keys: new MemKeys(), store: new MemStore(), clock: w.clock, random: new SeededRng(9501), platform: "node", relayUrl: "ws://relay", deviceName: "Carol" }, { hydrationCap: 1 });
    carol.on("alert", (e) => events.push(e));
    const s = await w.drive(carol.mountShare(await w.alice.share.makeLink(3), "c/share")); await w.settle(3000);
    const codes = events.map((e) => (e as { alert: { code: string; detail?: string } }).alert).map((a) => `${a.code} ${a.detail ?? ""}`);
    console.log("[dg U4] Carol alerts", JSON.stringify(codes));
    expect(codes.filter((c) => /ERR_PEER_UNBOUND|ERR_PROTECTED_PATH|ERR_AGENT_MODE/.test(c))).toEqual([]);
    expect((await s.read("c/share/f2.md")).text).toBe("file 2 edited on Bob's disk\n");
    expect((await s.read(`c/share/${HO}`)).text).toBe("{\"n\":1}\n{\"n\":2}\n");
  }, 120000);

  it("C40 (check 135946): rollback of two agent commits on one frontmatter key and one CSV row returns the pre-agent state", async () => {
    const PLAN = "---\ntitle: Plan\n---\nbody\n", CSV = "id,name\n1,ann\n2,bo\n";
    const w = await agentWorld({ files: { "Plan.md": PLAN, "T.csv": CSV } });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
    const ag = await w.agent(k.key, "rogue");
    for (const t of ["One", "Two"]) {
      const r = await ag.share.read(ag.path("Plan.md")); await ag.share.agentEdit(ag.path("Plan.md"), r.version, { newText: r.text.replace(/title: \w+/, `title: ${t}`) }, "direct");
      const c = await ag.share.read(ag.path("T.csv")); await ag.share.agentEdit(ag.path("T.csv"), c.version, { newText: `id,name\n1,ann\n2,${t}\n` }, "direct");
      await w.settle(1000);
      // a person's change between the agent's commits: the agent's next commit is a separate Loro change
      w.bob.vfs!.externalWrite(w.bob.path("Plan.md"), `---\ntitle: ${t}\n---\nbody\n${t} bob\n`); await w.settle(3000);
    }
    expect(await textOf(w.bob, "Plan.md")).toBe("---\ntitle: Two\n---\nbody\nTwo bob\n");
    await w.drive(w.alice.share.rollbackCap(capOf(k), { fromSeq: 0 }));
    await w.settle(3000);
    console.log("[dg C40]", JSON.stringify([await textOf(w.alice, "Plan.md"), await textOf(w.alice, "T.csv")]));
    const plan = "---\ntitle: Plan\n---\nbody\nTwo bob\n";
    expect([await textOf(w.alice, "Plan.md"), await textOf(w.bob, "Plan.md")]).toEqual([plan, plan]);
    expect([await textOf(w.alice, "T.csv"), await textOf(w.bob, "T.csv")]).toEqual([CSV, CSV]);
  }, 120000);

  it("C42 (check 135946): on a note share, propose and .agents/ paths are refused with AGENT_MODE; direct edits of the note work", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 9601, { name: "alice" });
    const sa = await alice.engine.createShare("n/a.md", "note"); await clock.advance(200);
    const v = await sa.read("n/a.md");
    let e1 = "", e2 = "";
    try { await sa.agentEdit("n/a.md", v.version, { newText: "x" }, "propose"); } catch (e) { e1 = (e as Error).message; }
    try { await sa.agentEdit("n/.agents/handoffs.jsonl", v.version, { newText: "{}\n" }, "direct"); } catch (e) { e2 = (e as Error).message; }
    console.log("[dg C42]", e1, "|", e2);
    expect(e1).toMatch(/^AGENT_MODE/); expect(e2).toMatch(/^AGENT_MODE/);
    expect((await sa.read("n/a.md")).text).toBe("");
    const p = sa.agentEdit("n/a.md", v.version, { newText: "direct\n" }, "direct"); await clock.advance(300); await p;
    expect((await sa.read("n/a.md")).text).toBe("direct\n");
  }, 60000);
});
