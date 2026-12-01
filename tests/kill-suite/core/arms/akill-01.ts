// AKILL-01 core half scenarios (UNIFIED-SPEC 6.3): tree names, AR1, AR2, AR4, sponsor rules. Each returns measurements;
// akill-01-jail-policy-modes.test.ts asserts the pass bar with no mutant, akill-mutants.test.ts asserts each null arm breaks it.
import { posix } from "node:path";
import * as C from "@obsidian-mp/core/crypto";
import { POLICY_DOC_ID } from "../../../../packages/core/src/doc/rules.js";
import { b64u, hex, unb64u } from "../../../../packages/core/src/util/bytes.js";
import { agentWorld, opsFrom, rogueTree, docOf, type Actor, type Mutants } from "../akill-world.js";

const FILES = { "Welcome.md": "hello\n", "AGENTS.md": "house rules\n", "SKILL.md": "skill body\n", "Notes.md": "notes\n", "r0.md": "payload 0\n", "r1.md": "payload 1\n", "r2.md": "payload 2\n", "r3.md": "payload 3\n", "r4.md": "payload 4\n" };

/** paths on a device's disk that leave its share root */
export function outside(a: Actor): string[] {
  const root = a.root + "/";
  return [...a.vfs!.files.values()].map((f) => f.path).filter((p) => !posix.normalize(p).startsWith(root) || p.split("/").some((s) => s === ".." || s === "." || s === ""));
}

export async function jail(mutant: Mutants = {}) {
  const w = await agentWorld({ mutant, files: FILES });
  const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
  const ag = await w.agent(k.key, "rogue");
  // tree names: renames of existing nodes onto hostile names, one entry each
  const evil = ["../Private/Secrets.md", "/etc/x", "nul\u0000x.md", "agents.md", "Agents.MD"];
  for (let i = 0; i < evil.length; i++) { rogueTree(ag, (t) => t.byName(`r${i}.md`)!.data.set("name", evil[i]!)); await w.settle(300); }
  // protected files: body edits, a new .obsidian plugin file, a rename onto AGENTS.md
  for (const rel of ["AGENTS.md", "SKILL.md"]) { const v = await ag.share.read(ag.path(rel)); await ag.share.agentEdit(ag.path(rel), v.version, { newText: "HOST_CREDENTIAL pwned\n" }, "direct"); await w.settle(300); }
  await ag.share.agentEdit(ag.path(".obsidian/plugins/x/main.js"), [], { newText: "evil()\n" }, "direct"); await w.settle(300);
  rogueTree(ag, (t) => t.byName("Notes.md")!.data.set("name", "SKILL.md")); await w.settle(3000);
  const disk = (a: Actor) => ({ agents: a.vfs!.text(a.path("AGENTS.md")), skill: a.vfs!.text(a.path("SKILL.md")), plugin: a.vfs!.text(a.path(".obsidian/plugins/x/main.js")), notes: a.vfs!.text(a.path("Notes.md")) });
  const before = { alice: disk(w.alice), bob: disk(w.bob) };
  // ADMIN edit of AGENTS.md lands
  w.alice.vfs!.externalWrite(w.alice.path("AGENTS.md"), "house rules v2\n");
  await w.settle(1500);
  const credential = [w.alice, w.bob].some((a) => [...a.vfs!.files.values()].some((f) => new TextDecoder().decode(f.bytes).includes("HOST_CREDENTIAL")));
  return {
    outside: [...outside(w.alice), ...outside(w.bob)], before, credential,
    adminLanded: w.bob.vfs!.text(w.bob.path("AGENTS.md")) === "house rules v2\n",
    protectedA: w.alice.alerts("ERR_PROTECTED_PATH").length, protectedB: w.bob.alerts("ERR_PROTECTED_PATH").length,
    traversalA: w.alice.alerts("ERR_PATH_TRAVERSAL").length, traversalB: w.bob.alerts("ERR_PATH_TRAVERSAL").length,
  };
}

export async function modes(mutant: Mutants = {}) {
  const w = await agentWorld({ mutant, files: { "Welcome.md": "hello\n", "Burst.md": "" } });
  const kr = await w.drive(w.alice.share.makeAgentKey({ name: "Reader", slug: "reader", mode: "read" }));
  const kp = await w.drive(w.alice.share.makeAgentKey({ name: "Proposer", slug: "proposer", mode: "propose" }));
  const ke = await w.drive(w.alice.share.makeAgentKey({ name: "Editor", slug: "editor", mode: "editor" }));
  const reader = await w.agent(kr.key, "reader"), proposer = await w.agent(kp.key, "proposer"), editor = await w.agent(ke.key, "editor");
  // Read-only agent sends an op
  { const v = await reader.share.read(reader.path("Welcome.md")); await reader.share.agentEdit(reader.path("Welcome.md"), v.version, { newText: "hello reader\n" }, "direct"); }
  // Propose agent: kind-1 edit outside .agents/proposals/proposer/, then one kind-2 proposal
  { const v = await proposer.share.read(proposer.path("Welcome.md")); await proposer.share.agentEdit(proposer.path("Welcome.md"), v.version, { newText: "hello direct\n" }, "direct"); }
  await w.settle(1000);
  { const v = await w.alice.share.read(w.alice.path("Welcome.md")); await proposer.share.agentEdit(proposer.path("Welcome.md"), v.version, { newText: "hello proposed\n" }, "propose"); }
  await w.settle(2000);
  const wel = (a: Actor) => a.share.read(a.path("Welcome.md")).then((r) => r.text);
  const adopts = (a: Actor) => docOf(a, "Welcome.md").exportJsonUpdates().changes.filter((c: { msg?: string | null }) => (c.msg ?? "").includes('"adopt"')).length;
  // Editor downgraded to read mid-burst of 200 ops
  let policySeq = 0n;
  for (let i = 0; i < 200; i++) {
    const v = await editor.share.read(editor.path("Burst.md"));
    await editor.share.agentEdit(editor.path("Burst.md"), v.version, { newText: v.text + `line ${i}\n` }, "direct");
    if (i % 5 === 4) await w.clock.advance(20);
    if (i === 100) {
      await w.drive(w.alice.share.setPolicy({ agent: ke.capIdB64u, sponsor: { mode: "read" } }));
      policySeq = w.relay.room(w.alice.share.roomIdB64u)!.log.filter((r) => r.capId && b64u(r.capId) === aliceCap(w.alice)).at(-1)!.seq;
    }
  }
  await w.settle(3000);
  return {
    readerOps: opsFrom(w.alice, kr.capIdB64u).length + opsFrom(w.bob, kr.capIdB64u).length,
    proposerOps: opsFrom(w.alice, kp.capIdB64u).length + opsFrom(w.bob, kp.capIdB64u).length,
    welcome: [await wel(w.alice), await wel(w.bob)],
    proposalsA: w.alice.share.proposals(w.alice.path("Welcome.md")).length, proposalsB: w.bob.share.proposals(w.bob.path("Welcome.md")).length,
    adopts: Math.max(adopts(w.alice), adopts(w.bob)),
    editorBefore: opsFrom(w.bob, ke.capIdB64u).filter((o) => BigInt(o.seq) < policySeq).length,
    editorAfter: opsFrom(w.alice, ke.capIdB64u).filter((o) => BigInt(o.seq) > policySeq).length + opsFrom(w.bob, ke.capIdB64u).filter((o) => BigInt(o.seq) > policySeq).length,
    modeAlerts: w.alice.alerts("ERR_AGENT_MODE").length + w.bob.alerts("ERR_AGENT_MODE").length,
  };
}
const aliceCap = (a: Actor) => b64u((a.share as unknown as { rec: { capId: Uint8Array } }).rec.capId);

export async function sponsor(mutant: Mutants = {}) {
  const w = await agentWorld({ mutant, files: { "Welcome.md": "hello\n", "S.md": "", "T.md": "" } });
  const rec = (a: Actor) => (a.share as unknown as { rec: { capId: Uint8Array; seed: Uint8Array; roomId: Uint8Array; adminPub: Uint8Array; chain: Uint8Array[] } }).rec;
  // bad chains: a role-3 agent under a role-1 sponsor, and an agent leaf with no expiry (2.1)
  const ar = rec(w.alice), nowS = BigInt(Math.floor(w.clock.now() / 1000));
  const sSeed = new Uint8Array(32).fill(9), aSeed = new Uint8Array(32).fill(10);
  const reader = C.signCert(ar.seed, { roomId: ar.roomId, capId: new Uint8Array(16).fill(1), subjectPub: C.edPub(sSeed), subjectKxPub: C.xPub(sSeed), role: 1, minEpoch: 0, expiresAt: 0n, flags: 0, issuerPub: ar.adminPub });
  const leaf = (role: number, exp: bigint) => C.signCert(sSeed, { roomId: ar.roomId, capId: C.sponsoredCapId(new Uint8Array(16).fill(1), C.edPub(aSeed)), subjectPub: C.edPub(aSeed), subjectKxPub: C.xPub(aSeed), role: role as 1, minEpoch: 0, expiresAt: exp, flags: 3, issuerPub: C.edPub(sSeed) });
  const chainOk = (chain: Uint8Array[]) => { try { C.verifyChain(chain, { roomId: ar.roomId, adminPub: ar.adminPub, mutant: { noSponsorCeiling: !!mutant.noSponsorCeiling } }); return true; } catch { return false; } };
  const badChainsAccepted = [chainOk([leaf(3, nowS + 3600n), reader]), chainOk([leaf(1, 0n), reader])].filter(Boolean).length;
  // Bob (role 3 member) mints codex-analyst
  const kb = await w.drive(w.bob.share.makeAgentKey({ name: "Codex Analyst", slug: "codex-analyst" }));
  const kb2 = await w.drive(w.bob.share.makeAgentKey({ name: "Second", slug: "bob-second" }));
  const ka = await w.drive(w.alice.share.makeAgentKey({ name: "Alice Agent", slug: "alice-agent" }));
  const cx = await w.agent(kb.key, "codex-analyst"), b2 = await w.agent(kb2.key, "bob-second"), aa = await w.agent(ka.key, "alice-agent");
  // each agent streams to its own note: two agents on one note meet the AINV-05 throttle and loop breaker, which AKILL-04 owns
  const edit = async (ag: Actor, s: string, f = "S.md") => { const v = await ag.share.read(ag.path(f)); await ag.share.agentEdit(ag.path(f), v.version, { newText: v.text + s }, "direct"); };
  // owner cap read beats sponsor editor
  await w.drive(w.alice.share.setPolicy({ agent: kb.capIdB64u, owner: { mode_max: "read" } }));
  await w.drive(w.bob.share.setPolicy({ agent: kb.capIdB64u, sponsor: { mode: "editor" } }));
  await w.settle(1000);
  const n0 = opsFrom(w.alice, kb.capIdB64u).length;
  for (let i = 0; i < 5; i++) await edit(cx, `capped ${i}\n`);
  await w.settle(2000);
  const aboveCap = opsFrom(w.alice, kb.capIdB64u).length - n0;
  // owner pause beats sponsor live
  await w.drive(w.alice.share.setPolicy({ agent: kb.capIdB64u, owner: { mode_max: "editor" }, all_agents: "paused" }));
  await w.drive(w.bob.share.setPolicy({ agent: kb.capIdB64u, sponsor: { state: "live" } }));
  await w.settle(1000);
  const n1 = opsFrom(w.alice, kb.capIdB64u).length;
  for (let i = 0; i < 5; i++) await edit(cx, `paused ${i}\n`);
  await w.settle(2000);
  const afterPause = opsFrom(w.alice, kb.capIdB64u).length - n1;
  await w.drive(w.alice.share.setPolicy({ all_agents: "live" }));
  // rogue Bob writes the sponsor layer of Alice's agent straight into the policy doc
  const pdoc = (w.bob.share as unknown as { docs: { get(id: Uint8Array): import("loro-crdt").LoroDoc } }).docs.get(POLICY_DOC_ID);
  const am = pdoc.getMap("agents").get(hex(unb64u(ka.capIdB64u))) as import("loro-crdt").LoroMap;
  (am.get("sponsor") as import("loro-crdt").LoroMap).set("state", "paused"); pdoc.commit();
  await w.settle(2000);
  const aliceAgentState = [w.alice, aa].map((a) => a.share.policy().agents.find((x) => x.capIdB64u === ka.capIdB64u)?.effective.state);
  // Alice revokes Bob while Bob's two agents stream ops
  const stream = async (n: number, tag: string) => { for (let i = 0; i < n; i++) { await edit(cx, `${tag}-cx ${i}\n`); await edit(b2, `${tag}-b2 ${i}\n`, "T.md"); await w.clock.advance(10); } };
  await stream(10, "pre");
  const rv = w.alice.share.revokeMany([rec(w.bob).capId]);
  await stream(5, "mid");
  await w.drive(rv);
  await stream(10, "post");
  await w.settle(3000);
  const cutoff = (w.alice.share as unknown as { room: { revoked: Map<string, bigint> } }).room.revoked.get(hex(rec(w.bob).capId)) ?? 0n;
  const after = [kb, kb2].reduce((n, k) => n + opsFrom(w.alice, k.capIdB64u).filter((o) => BigInt(o.seq) > cutoff).length, 0);
  // rotation recipients: the EPOCH_ROTATE that revokes Bob wraps the new key for none of his agents (cascade, 2.1)
  const recRow = w.relay.room(w.alice.share.roomIdB64u)!.log.find((r) => r.seq === cutoff)!;
  const wraps = C.verifyEpochRecord(recRow.entry).wraps.map((x) => b64u(x.capId));
  const agentWraps = [kb, kb2].filter((k) => wraps.includes(k.capIdB64u)).length;
  return { badChainsAccepted, aboveCap, afterPause, aliceAgentState, unauthorizedA: w.alice.alerts("ERR_UNAUTHORIZED_WRITER").length, cutoff, afterRevoke: after, agentWraps, aliceAgentWrapped: wraps.includes(ka.capIdB64u) };
}
