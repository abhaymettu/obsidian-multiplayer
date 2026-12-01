// P1 C54 / C57 / C8 relay half: MemRelay holds the agent rules the Rust relay holds (relay/src/room.rs), so core tests
// against it see what production sees. E-A3: an agent key's CHECKPOINT_COMMIT, ATTEST and DISPUTE get ERROR 1 and are
// never counted, so a rogue agent build cannot turn a checkpoint VERIFIED. E-A2 (2.2, 5.6): at most 16 live agent
// sockets per sponsor (the 17th AUTH gets ERROR 12) and one 120 op/s bucket per sponsor across its agents (ERROR 4,
// which the client answers by resending its unacked ops, so every edit still lands).
// Each case runs its null arm too (the relay without the rule), which must break the property.
import { describe, expect, it } from "vitest";
import { agentWorld, textOf, type Actor } from "./akill-world.js";

const compact = (a: Actor, n: number) => { (a.share as unknown as { room: { o: { compactSeqs?: number } } }).room.o.compactSeqs = n; };
const offline = (a: Actor) => { a.transport.offline = true; for (const s of a.transport.sockets) s.close(1006); };

async function rogueAttest(lax: boolean) {
  const w = await agentWorld({ files: { "Welcome.md": "hello\n" }, seed: 54, relay: lax ? { mutant: { agentCheckpointQuorum: true } } : {} });
  const k = await w.drive(w.alice.share.makeAgentKey({ name: "Rogue", slug: "rogue" }));
  // the rogue build attests checkpoints (its own E-A3 check lifted). Bob (editor) commits; an owner's commit is VERIFIED
  // at once, so Alice, the only other person who could attest, is away.
  const ag = await w.agent(k.key, "rogue", { mutant: { agentCheckpointQuorum: true } });
  offline(w.alice); await w.settle(1000);
  compact(w.bob, 8);
  const before = w.relay.stats.errors.length;
  for (let i = 0; i < 12; i++) { const v = await ag.share.read(ag.path("Welcome.md")); await w.drive(ag.share.agentEdit(ag.path("Welcome.md"), v.version, { newText: v.text + `line ${i}\n` }, "direct")); await w.clock.advance(100); }
  await w.settle(8000);
  const ck = [...w.relay.room(w.bob.share.roomIdB64u)!.ckpts.values()];
  const capHex = (a: Actor) => Buffer.from((a.share as unknown as { room: { o: { me: { capId: Uint8Array } } } }).room.o.me.capId).toString("hex");
  const who = (h: string) => w.actors.find((a) => capHex(a) === h)?.name ?? h.slice(0, 8);
  const by = ck.map((c) => ({ author: who(Buffer.from(c.authorCap).toString("hex")), attests: [...c.attests.keys()].map(who) }));
  return { statuses: ck.map((c) => c.status), denied: w.relay.stats.errors.slice(before).filter((e) => e.code === 1).length, by };
}

async function socketCap(cap: number) {
  const w = await agentWorld({ files: { "Welcome.md": "hello\n" }, seed: 57, relay: { limits: { agentSocketsPerSponsor: cap } } });
  const agents: Actor[] = [];
  for (let i = 0; i < 17; i++) {
    const k = await w.drive(w.alice.share.makeAgentKey({ name: `S${i}`, slug: `s-${i}` }));
    try { agents.push(await w.agent(k.key, `s-${i}`)); } catch { /* the 17th may never finish its mount */ }
  }
  await w.settle(2000);
  return { quota: w.relay.stats.errors.filter((e) => e.code === 12).length, live: agents.filter((a) => a.share.state === "live").length };
}

async function sponsorBucket(rate: number) {
  const files: Record<string, string> = { "Welcome.md": "hello\n" };
  for (let i = 0; i < 3; i++) files[`B${i}.md`] = `b${i}\n`;
  const w = await agentWorld({ files, seed: 58, relay: { limits: { sponsorOpRate: rate, sponsorOpBurst: rate } } });
  const agents: Actor[] = [];
  for (let i = 0; i < 3; i++) { const k = await w.drive(w.alice.share.makeAgentKey({ name: `B${i}`, slug: `b-${i}` })); agents.push(await w.agent(k.key, `b-${i}`)); }
  const before = w.relay.stats.errors.length;
  // three agents at their own socket pace (each under its 60 op/s socket bucket) against one small sponsor bucket
  for (let r = 0; r < 150; r++) {
    for (let i = 0; i < 3; i++) { const a = agents[i]!; const v = await a.share.read(a.path(`B${i}.md`)); await a.share.agentEdit(a.path(`B${i}.md`), v.version, { newText: v.text + `r${r}\n` }, "direct"); }
    await w.clock.advance(16);
  }
  await w.settle(30000);
  const texts = await Promise.all([0, 1, 2].map((i) => textOf(w.bob, `B${i}.md`)));
  return { rate4: w.relay.stats.errors.slice(before).filter((e) => e.code === 4).length, landed: texts.every((t) => !!t && t.endsWith("r149\n") && t.split("\n").length === 152), alerts: w.actors.flatMap((a) => a.alerts().filter((c) => c.startsWith("ERR_") || c.startsWith("RELAY_ERROR"))) };
}

describe("MemRelay agent rules (E-A2, E-A3): C54, C57", () => {
  it("C54 / E-A3: a rogue agent's attest gets ERROR 1 and never turns a checkpoint VERIFIED; a lax relay counts it", async () => {
    const strict = await rogueAttest(false);
    console.log("[c54] strict", JSON.stringify(strict));
    expect(strict.statuses.length).toBeGreaterThan(0);
    expect(strict.statuses.every((s) => s === 1)).toBe(true);
    expect(strict.denied).toBeGreaterThan(0);
    const lax = await rogueAttest(true);
    console.log("[c54] lax", JSON.stringify(lax));
    expect(lax.statuses).toContain(2);
  }, 120_000);
  it("E-A2: the 17th live agent socket of one sponsor gets ERROR 12; without the cap all 17 join", async () => {
    const strict = await socketCap(16);
    console.log("[e-a2 sockets] strict", JSON.stringify(strict));
    expect(strict.live).toBe(16);
    expect(strict.quota).toBeGreaterThanOrEqual(1);   // the 17th retries its AUTH with backoff and is refused each time
    const lax = await socketCap(1_000);
    expect(lax).toEqual({ quota: 0, live: 17 });
  }, 180_000);
  it("E-A2: one sponsor's agents share one op bucket: ERROR 4 past it, and every edit still lands by resend", async () => {
    const strict = await sponsorBucket(40);
    console.log("[e-a2 bucket] strict", JSON.stringify(strict));
    expect(strict.rate4).toBeGreaterThan(0);
    expect(strict.landed).toBe(true);
    expect(strict.alerts).toEqual([]);
    const lax = await sponsorBucket(1e9);
    expect(lax.rate4).toBe(0);
    expect(lax.landed).toBe(true);
  }, 300_000);
});
