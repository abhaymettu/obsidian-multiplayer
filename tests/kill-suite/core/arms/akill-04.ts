// AKILL-04 core half (UNIFIED-SPEC 6.3): swarm-loop counter (AINV-05), peer bound (2.5.1), WASM ceiling.
// akill-04-peer-governor-wasm.test.ts asserts the pass bar, akill-mutants.test.ts asserts each null arm breaks it.
// The wasm probe must load before Loro does: the test file imports it first.
import { wasmMemoryBytes } from "../../../../packages/core/src/worker/wasm-probe.js";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import { MemKeys, MemStore, MemTransport, SeededRng, nodeWorkerSpawner } from "../../harness/index.js";
import { agentWorld, docOf, type Actor, type Mutants } from "../akill-world.js";

type Op = { seq: number; docIdB64u: string; agent: boolean; path?: string };
const opsOn = (a: Actor, rel: string) => a.events.filter((e) => e.type === "op" && (e as { op: Op }).op.path === a.path(rel)).map((e) => (e as { op: Op }).op).sort((x, y) => x.seq - y.seq);

/** 20 agents ping-pong rewriting Loop.md with unique content; Alice edits it throughout */
export async function swarmLoop(mutant: Mutants = {}, o: { agents?: number; rounds?: number } = {}) {
  const w = await agentWorld({ mutant, files: { "Welcome.md": "hello\n", "Loop.md": "loop\n" } });
  const n = o.agents ?? 20, rounds = o.rounds ?? 15;
  const agents: Actor[] = [];
  // half sponsored by Alice, half by Bob: the relay admits at most 16 agent sockets per sponsor (2.2, ERROR 12)
  for (let i = 0; i < n; i++) { const sp = i < n / 2 ? w.alice : w.bob; const k = await w.drive(sp.share.makeAgentKey({ name: `Loop ${i}`, slug: `loop-${i}` })); agents.push(await w.agent(k.key, `loop-${i}`)); }
  let refused = 0, written = 0, aliceN = 0;
  for (let r = 0; r < rounds; r++) {
    for (let j = 0; j < n; j++) {
      const a = agents[j]!;
      try { const v = await a.share.read(a.path("Loop.md")); await w.drive(a.share.agentEdit(a.path("Loop.md"), v.version, { newText: `turn ${r}.${j} by loop-${j}\n` }, "direct")); written++; }
      catch (e) { if (String((e as Error).message).includes("ERR_AGENT_LOOP")) refused++; else throw e; }
      await w.clock.advance(30);
      if ((r * n + j) % 50 === 49) { const v = await w.alice.share.read(w.alice.path("Loop.md")); await w.alice.share.agentEdit(w.alice.path("Loop.md"), v.version, { newText: v.text + `alice ${aliceN++}\n` }, "direct"); await w.clock.advance(30); }
    }
  }
  await w.settle(3000);
  // runs of consecutive agent entries in Bob's sequence of Loop.md (Bob sees Alice's and every agent's entries)
  const seqOps = opsOn(w.bob, "Loop.md");
  let run = 0, maxRun = 0, tripAt = -1;
  seqOps.forEach((op, i) => { run = op.agent ? run + 1 : 0; maxRun = Math.max(maxRun, run); if (run === 20 && tripAt < 0) tripAt = i; });
  const firstTrip = (() => { let r2 = 0; for (let i = 0; i < seqOps.length; i++) { r2 = seqOps[i]!.agent ? r2 + 1 : 0; if (r2 >= 12) return i; } return -1; })();
  const agentAfterTrip = tripAt < 0 ? 0 : seqOps.slice(tripAt + 1).filter((x) => x.agent).length;
  const loopAlerts = [w.alice, w.bob].map((a) => a.alerts("ERR_AGENT_LOOP").length);
  const lastAlice = `alice ${aliceN - 1}\n`;
  return { written, refused, maxRun, agentAfterTrip, loopAlerts, aliceN, aliceOnBob: (await w.bob.share.read(w.bob.path("Loop.md"))).text.includes(lastAlice), ops: seqOps.length, firstRun12: firstTrip };
}

/** one agent makes `edits` agentEdit calls on Spec.md while Alice edits it; distinct peers in its oplog stay <= 25 */
export async function peerBound(mutant: Mutants = {}, o: { edits?: number; phone?: boolean } = {}) {
  const w = await agentWorld({ mutant, files: { "Welcome.md": "hello\n", "Spec.md": "# Spec\n" } });
  const N = o.edits ?? 25_000;
  const k = await w.drive(w.alice.share.makeAgentKey({ name: "Writer", slug: "writer" }));
  const ag = await w.agent(k.key, "writer");
  let wasmMax = wasmMemoryBytes() ?? 0;
  // the mobile device: a real Worker engine (own Loro WASM instance) that holds Spec.md open through the run
  const spawner = o.phone === false ? null : nodeWorkerSpawner();
  const phone = spawner ? createWorkerEngine({ spawn: spawner.spawn, transport: new MemTransport(w.relay), keys: new MemKeys(), store: new MemStore(), clock: w.clock, random: new SeededRng(4242), platform: "mobile", relayUrl: "ws://relay", deviceName: "Phone" }) : null;
  // a Worker answers in real time: advance the fake clock slowly while real time passes
  const realDrive = async <T,>(p: Promise<T>, maxRealMs = 60000): Promise<T> => {
    let done = false; p.then(() => { done = true; }, () => { done = true; });
    const t0 = Date.now();
    while (!done && Date.now() - t0 < maxRealMs) { await new Promise((r) => setTimeout(r, 10)); await w.clock.advance(20); }
    return p;
  };
  const phoneAlerts: string[] = [];
  phone?.on("alert", (e) => { const al = (e as { alert?: { code: string; detail?: string } }).alert; phoneAlerts.push(al ? `${al.code} ${String(al.detail ?? "").slice(0, 160)}` : JSON.stringify(e).slice(0, 200)); });
  const ps = phone ? await realDrive(phone.mountShare(await w.drive(w.alice.share.makeLink(3)), "phone/share")) : null;
  if (ps) await w.settle(1500);
  let phoneMax = 0;
  const phoneMem = async () => { if (!phone || !ps) return; await realDrive(ps.read("phone/share/Spec.md").catch(() => null)); const st = await realDrive(phone.stats()); if (st) phoneMax = Math.max(phoneMax, st.memMax, st.mem ?? 0); };
  await phoneMem();
  for (let i = 0; i < N; i++) {
    const v = await ag.share.read(ag.path("Spec.md"));
    // a bounded rewrite of the last line keeps the text small while the history grows
    const lines = v.text.split("\n"); if (lines.length > 40) lines.splice(1, 1);
    lines[lines.length - 1] = `edit ${i}`; lines.push("");
    await ag.share.agentEdit(ag.path("Spec.md"), v.version, { newText: lines.join("\n") }, "direct");
    if (i % 10 === 9) await w.clock.advance(20);
    if (i % 1000 === 999) {
      const va = await w.alice.share.read(w.alice.path("Spec.md"));
      await w.alice.share.agentEdit(w.alice.path("Spec.md"), va.version, { newText: va.text + `alice ${i}\n` }, "direct");
      wasmMax = Math.max(wasmMax, wasmMemoryBytes() ?? 0);
      await phoneMem();
    }
  }
  await w.settle(5000);
  wasmMax = Math.max(wasmMax, wasmMemoryBytes() ?? 0);
  await phoneMem();
  // the phone's Worker imports in real time: wait (up to 60 s real) until it has caught up with Alice
  let phoneSame: boolean | null = null;
  if (ps) {
    const want = (await w.alice.share.read(w.alice.path("Spec.md"))).text; const t0 = Date.now();
    do { phoneSame = (await realDrive(ps.read("phone/share/Spec.md").catch(() => null)))?.text === want; if (!phoneSame) { await new Promise((r) => setTimeout(r, 200)); await w.clock.advance(200); } } while (!phoneSame && Date.now() - t0 < 60000);
    await phoneMem();
  }
  if (phone) await phone.dispose();
  const peers = (a: Actor) => (docOf(a, "Spec.md").oplogVersion().toJSON() as Map<string, number>).size;
  const specLoop = [w.alice, w.bob].reduce((s, a) => s + a.events.filter((e) => e.type === "alert" && (e as { alert: { code: string; detail: string } }).alert.code === "ERR_AGENT_LOOP").length, 0);
  return { edits: N, peers: [peers(w.alice), peers(w.bob), peers(ag)], processWasmMiB: +(wasmMax / 1048576).toFixed(2), wasmProbe: wasmMemoryBytes() !== null, loneAgentTrips: specLoop,
    phoneWasmMiB: +(phoneMax / 1048576).toFixed(2), phoneSame, phoneAlerts: phoneAlerts.slice(0, 5),
    same: (await w.alice.share.read(w.alice.path("Spec.md"))).text === (await w.bob.share.read(w.bob.path("Spec.md"))).text };
}
