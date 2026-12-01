// U3 (design-gate P5 recheck, CHECK 13bf78c5 U3 / C30): a delegated ADMIN (chain of 2, not the room owner) whose own cert
// expires could mint an agent key with expires_at 0 (Never) or past its own expiry. Chain expiry still ends it at run
// time, but the minted cert and the policy doc's expires_at claimed more. Mint time now caps the agent at the chain's
// expiry, as the sponsored (direct WRITE) path already does; the owner's own Never stays Never.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemRelay } from "../harness/index.js";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { drive } from "./akill-world.js";

type Share = { rec: { chain: Uint8Array[]; capId: Uint8Array }; cert(capId: Uint8Array, pub: Uint8Array, kx: Uint8Array, role: number, flags: number, exp: bigint): Uint8Array[]; makeAgentKey(q: { name: string; slug: string; expiresInS?: number }): Promise<{ key: string; expiresAt: bigint }> };

describe("U3: a delegated ADMIN's agent keys never outlive its own cert", () => {
  it("Never and too-long expiries are capped at mint to the delegated ADMIN's expiry; the owner keeps Never", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 891, { name: "alice" }), dan = makePeer(relay, clock, 892, { name: "dan" });
    const sa = await alice.engine.createShare("notes/u3.md", "note"); await clock.advance(100);
    const sign = new Uint8Array(32).fill(31), kx = new Uint8Array(32).fill(131);
    await dan.keys.set("device:sign", sign); await dan.keys.set("device:kx", kx);
    const sd = await dan.engine.mountShare(await sa.invite(C.xPub(kx), C.edPub(sign), 4), "d/u3.md"); await clock.advance(500);
    // Dan's ADMIN cert, re-issued by Alice with an expiry one day out (same cap, same keys)
    const dExp = BigInt(Math.floor(clock.now() / 1000)) + 86400n;
    const d = sd as unknown as Share, a = sa as unknown as Share;
    d.rec.chain = [a.cert(d.rec.capId, C.edPub(sign), C.xPub(kx), 4, 0, dExp)[0]!, ...d.rec.chain.slice(1)];
    expect(W.decodeCapCert(d.rec.chain[0]!).expiresAt).toBe(dExp);
    const leafExp = (k: { key: string }) => { const certs = C.parseInvite(k.key).body.certs; return W.decodeCapCert(certs[0]!).expiresAt; };
    const kn = await drive(clock, d.makeAgentKey({ name: "n", slug: "never", expiresInS: 0 }));
    expect(kn.expiresAt).toBe(dExp);
    expect(leafExp(kn)).toBe(dExp);
    const kl = await drive(clock, d.makeAgentKey({ name: "l", slug: "long", expiresInS: 30 * 86400 }));
    expect(kl.expiresAt).toBe(dExp);
    expect(leafExp(kl)).toBe(dExp);
    const ks = await drive(clock, d.makeAgentKey({ name: "s", slug: "short", expiresInS: 3600 }));
    expect(ks.expiresAt).toBeLessThan(dExp);
    const ko = await drive(clock, a.makeAgentKey({ name: "o", slug: "owner", expiresInS: 0 }));
    expect(ko.expiresAt).toBe(0n);
  });
});
