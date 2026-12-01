// AKILL-05 core half (UNIFIED-SPEC 6.3): batch revocation of 10 streaming agent caps, B1 never-mounted minted key across
// the rotation, E-A3 agents never commit or attest a checkpoint. Relay halves (per-sponsor buckets, socket cap, presign
// 403, relay-side quorum) are BUILD-2. akill-05-batch-revoke.test.ts asserts the pass bar, akill-mutants.test.ts the arms.
import { agentWorld, capOf, type Actor, type Mutants } from "../akill-world.js";

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const W_EPOCH_ROTATE = 0x50;
const compact = (a: Actor, n: number) => { (a.share as unknown as { room: { o: { compactSeqs?: number } } }).room.o.compactSeqs = n; };

export async function batchRevoke(mutant: Mutants = {}, o: { agents?: number } = {}) {
  const n = o.agents ?? 10;
  const files: Record<string, string> = { "Welcome.md": "hello\n" };
  for (let i = 0; i < n; i++) files[`S${i}.md`] = `stream ${i}\n`;
  // a low compaction threshold so checkpoints are elected, committed and attested while the agents are online
  const w = await agentWorld({ mutant, files });
  const { alice, bob } = w;
  compact(alice, 24); compact(bob, 24);
  const keys = [] as Array<{ key: string; capIdB64u: string }>; const agents: Actor[] = [];
  for (let i = 0; i < n; i++) { const k = await w.drive(alice.share.makeAgentKey({ name: `C${i + 1}`, slug: `c-${i + 1}` })); keys.push(k); const a = await w.agent(k.key, `c-${i + 1}`); compact(a, 24); agents.push(a); }
  // B1: a key minted now and never mounted before the rotation
  const late = await w.drive(alice.share.makeAgentKey({ name: "Late", slug: "late" }));
  const room = w.relay.room(alice.share.roomIdB64u)!;
  const sockOf = agents.map((a) => a.transport.sockets.at(-1)!);
  const stream = async (rounds: number) => {
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < n; i++) {
        const a = agents[i]!;
        try { const v = await a.share.read(a.path(`S${i}.md`)); await a.share.agentEdit(a.path(`S${i}.md`), v.version, { newText: v.text + `r${r}\n` }, "direct"); } catch { /* revoked: refused locally */ }
      }
      await w.clock.advance(400);   // stays under the AINV-05 governor rate (each agent writes its own note)
    }
  };
  await stream(12);
  await w.settle(6000);
  const rotations0 = room.log.filter((r) => r.entryType === W_EPOCH_ROTATE).length;
  const errs0 = w.relay.stats.errors.length;
  const epoch0 = room.curEpoch;
  // revoke all ten while they keep streaming
  const p = alice.share.revokeMany(keys.map(capOf));
  await stream(1);
  await w.drive(p);
  await w.clock.advance(100);
  const alerted100 = agents.filter((a) => a.alerts("REVOKED").length > 0).length;
  const closed100 = sockOf.filter((s) => !s.open).length;
  await stream(5);
  await w.settle(3000);
  const errs = w.relay.stats.errors.slice(errs0);
  const rotations = room.log.filter((r) => r.entryType === W_EPOCH_ROTATE).length - rotations0;
  const revokedSet = new Set(keys.map((k) => hexOf(capOf(k))));
  let afterCutoff = 0;
  for (const row of room.log) {
    if (!row.capId) continue; const h = hexOf(row.capId); if (!revokedSet.has(h)) continue;
    const cut = room.revoked.get(h); if (cut === undefined || row.seq > cut) afterCutoff++;
  }
  const revokedAtRelay = [...revokedSet].filter((h) => room.revoked.has(h)).length;
  // B1: the never-mounted key mounts after the rotation and reads the share at the new epoch
  let lateReads = false, lateEpoch = -1;
  try {
    const la = await w.agent(late.key, "late");
    lateEpoch = (la.share as unknown as { room: { curEpoch: number } }).room.curEpoch;
    lateReads = la.share.state === "live" && (await la.share.read(la.path("Welcome.md"))).text === "hello\n";
  } catch { lateReads = false; }
  // E-A3: no checkpoint on the relay was committed or attested by an agent cap
  const agentCaps = new Set([...revokedSet, hexOf(capOf(late))]);
  const ckpts = [...room.ckpts.values()];
  const agentAuthored = ckpts.filter((c) => agentCaps.has(hexOf(c.authorCap))).length;
  const agentAttests = ckpts.reduce((s, c) => s + [...c.attests.keys()].filter((k) => agentCaps.has(k)).length, 0);
  const bobStill = bob.share.state === "live";
  return {
    rotations, epochMoved: room.curEpoch - epoch0, err5: errs.filter((e) => e.code === 5).length, err7: errs.filter((e) => e.code === 7).length,
    alerted100, closed100, afterCutoff, revokedAtRelay, lateReads, lateEpoch, newEpoch: room.curEpoch,
    ckpts: ckpts.length, attests: ckpts.reduce((s, c) => s + c.attests.size, 0), agentAuthored, agentAttests, bobStill,
  };
}
