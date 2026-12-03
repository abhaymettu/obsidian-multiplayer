// P0-10 B5: edit links are single-use and expire. The fragment carries a random admission secret in place of the
// raw kEpoch; the real kEpoch sits in a relay-held key-wrap box keyed by HKDF(secret) that the relay burns on the
// first claim. The second join on a spent link fails ERR_LINK_SPENT, a join after 24 h fails ERR_LINK_EXPIRED before any claim,
// and neither the secret nor kEpoch ever appears on the relay in plaintext.
import { describe, expect, it } from "vitest";
import { ByzRelay, FakeClock, makePeer } from "../harness/index.js";
import * as C from "../../../packages/core/src/crypto/obre1.js";
import * as W from "../../../packages/core/src/wire/index.js";

describe("kill-11 link single use", () => {
  it("second join on a spent edit link fails ERR_LINK_SPENT; first join works and syncs", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const peer = (name: string, seed: number) => makePeer(byz.view(name), clock, seed, { name });
    const alice = peer("alice", 801);
    const sa = await alice.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    const link = await sa.makeLink(3);

    const bob = peer("bob", 802);
    const sb = await bob.engine.mountShare(link, "b/plan.md");
    await clock.advance(300);
    expect(sb.state).toBe("live");

    const carol = peer("carol", 803);
    await expect(carol.engine.mountShare(link, "c/plan.md")).rejects.toThrow(/ERR_LINK_SPENT/);
  });

  it("join after 24 h fails on the expired cert", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const peer = (name: string, seed: number) => makePeer(byz.view(name), clock, seed, { name });
    const alice = peer("alice", 811);
    const sa = await alice.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    const link = await sa.makeLink(3);
    await clock.advance(24 * 3600 * 1000 + 60 * 1000);
    const dave = peer("dave", 812);
    await expect(dave.engine.mountShare(link, "d/plan.md")).rejects.toThrow(/ERR_LINK_EXPIRED/);   // C41: an expired link says so before any claim
  });

  it("the relay never sees the admission secret or kEpoch in plaintext", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const peer = (name: string, seed: number) => makePeer(byz.view(name), clock, seed, { name });
    const alice = peer("alice", 821);
    const sa = await alice.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    // capture every http request the relay serves
    const wire: { method: string; url: string; body: Uint8Array }[] = [];
    const relay = byz.honest as unknown as { http(req: { method: string; url: string; headers: Record<string, string>; body?: Uint8Array }): Promise<unknown> };
    const origHttp = relay.http.bind(relay);
    relay.http = async (req) => { wire.push({ method: req.method, url: req.url, body: req.body ?? new Uint8Array() }); return origHttp(req); };
    const link = await sa.makeLink(3);
    const secretB64u = link.split("#v1.")[1]!;
    expect(secretB64u).toBeTruthy();
    const bob = peer("bob", 822);
    await bob.engine.mountShare(link, "b/plan.md");
    await clock.advance(300);
    // the raw fragment material (admission secret inside) never appears in any request path or body.
    // kEpoch never leaves the box ciphertext either: checked by re-encrypting nothing, the plaintext scan below.
    const fragBytes = Uint8Array.from(atob(secretB64u.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    // the secret sits somewhere inside the fragment bytes; scan for any 16-byte window of it in wire traffic
    const seen = (needle: Uint8Array) => wire.some((r) => {
      const hay = new Uint8Array([...A(r.url), ...r.body]);
      outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return true; }
      return false;
    });
    for (let off = 0; off + 16 <= fragBytes.length; off += 8) expect(seen(fragBytes.slice(off, off + 16))).toBe(false);
    // C35: Alice's real epoch key is inside the sealed box only. No 16-byte window of its plaintext
    // appears in any captured URL or request body either.
    const kEpoch = (sa as unknown as { room: { o: { keyring: Map<number, Uint8Array> } } }).room.o.keyring.get(0)!;
    expect(kEpoch.length).toBe(32);
    for (let off = 0; off + 16 <= kEpoch.length; off += 8) expect(seen(kEpoch.slice(off, off + 16))).toBe(false);
  });

  it("a spent edit link holds no cap key: its fragment cannot derive the link cap's signing or wrap key", async () => {
    // Every later EPOCH_ROTATE wraps the new kEpoch to the link cap's kx key (and prev_key_box chains back), so a
    // fragment that still derives that key would hand every later epoch to anyone who kept the link.
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const peer = (name: string, seed: number) => makePeer(byz.view(name), clock, seed, { name });
    const alice = peer("alice", 831);
    const sa = await alice.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    const link = await sa.makeLink(3);
    const f = C.parseInvite(link).body;
    const leaf = W.decodeCapCert(f.certs[0]!);
    const lk = C.linkKeys(f.linkSeed!);
    expect(Buffer.from(lk.pub).equals(Buffer.from(leaf.subjectPub))).toBe(false);
    expect(Buffer.from(lk.kxPub).equals(Buffer.from(leaf.subjectKxPub))).toBe(false);
    // the claimant still joins, and stays live across a rotation (its keys came from the box)
    const bob = peer("bob", 832);
    const sb = await bob.engine.mountShare(link, "b/plan.md");
    await clock.advance(300);
    expect(sb.state).toBe("live");
    await sa.rotate(); await clock.advance(500);
    expect(sb.state).toBe("live");
  });
});
function A(s: string): Uint8Array { return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
