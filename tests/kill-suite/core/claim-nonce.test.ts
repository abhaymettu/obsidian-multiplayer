// P1-7: a failed or interrupted first join does not burn an Edit link. The claim is POST /v1/box/{lookup} with a client
// nonce; the relay keeps the box readable to that nonce for 10 min. A dropped claim response is retried once with the
// same nonce; a tab that closed mid-join mounts again from a fresh engine with the nonce it kept. Against a relay with
// no POST route (405) the claim falls back to the 0.2.3 GET.
import { describe, expect, it } from "vitest";
import type { HttpReq, HttpRes } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer } from "../harness/index.js";
import { claimLink } from "../../../packages/core/src/engine.js";

const isClaim = (r: HttpReq) => /\/v1\/box\/[A-Za-z0-9_-]+$/.test(new URL(r.url).pathname) && !/\/rooms\//.test(r.url);

/** A relay view whose claim responses are lost on the way back `drops` times (the relay did the claim). */
function lossy(relay: MemRelay, drops: { n: number }, seen: HttpReq[]) {
  return {
    connect: (room: string) => relay.connect(room),
    http: async (req: HttpReq): Promise<HttpRes> => {
      const res = await relay.http(req);
      if (isClaim(req)) { seen.push(req); if (drops.n > 0) { drops.n--; throw new Error("network: response lost"); } }
      return res;
    },
  };
}

async function hostWithLink(relay: MemRelay, clock: FakeClock) {
  const a = makePeer(relay, clock, 71);
  const sa = await a.engine.createShare("notes", "folder");
  await clock.advance(100);
  return { a, sa, link: await sa.makeLink(3) };
}

describe("claim nonce (P1-7)", () => {
  it("a dropped claim response is retried with the same nonce and the share mounts", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const { link } = await hostWithLink(relay, clock);
    const seen: HttpReq[] = [];
    const b = makePeer(lossy(relay, { n: 1 }, seen), clock, 72);
    const sb = await b.engine.mountShare(link, "shared");
    await clock.advance(300);
    expect(sb.state).toBe("live");
    expect(seen.map((r) => r.method)).toEqual(["POST", "POST"]);
    expect(seen[0].body).toEqual(seen[1].body);
    expect(seen[0].body).toHaveLength(16);
  });

  it("a join that failed after the claim mounts later from a new engine with the kept nonce; another nonce is spent", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const { link } = await hostWithLink(relay, clock);
    const nonce = new Uint8Array(16).fill(5);
    const seen: HttpReq[] = [];
    const b1 = makePeer(lossy(relay, { n: 2 }, seen), clock, 73);
    await expect(b1.engine.mountShare(link, "shared", { claimNonce: nonce })).rejects.toThrow();
    expect(seen).toHaveLength(2);
    // the tab closed; the page reloads with the nonce from sessionStorage
    const b2 = makePeer(relay, clock, 74);
    const sb = await b2.engine.mountShare(link, "shared", { claimNonce: nonce });
    await clock.advance(300);
    expect(sb.state).toBe("live");
    const thief = makePeer(relay, clock, 75);
    await expect(thief.engine.mountShare(link, "x", { claimNonce: new Uint8Array(16).fill(6) })).rejects.toThrow(/ERR_LINK_SPENT/);
    await expect(thief.engine.mountShare(link, "y")).rejects.toThrow(/ERR_LINK_SPENT/);
  });

  it("past 10 min the kept nonce no longer opens the box", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const { link } = await hostWithLink(relay, clock);
    const nonce = new Uint8Array(16).fill(8);
    const b1 = makePeer(lossy(relay, { n: 2 }, []), clock, 76);
    await expect(b1.engine.mountShare(link, "shared", { claimNonce: nonce })).rejects.toThrow();
    await clock.advance(10 * 60 * 1000 + 1);
    await expect(makePeer(relay, clock, 77).engine.mountShare(link, "shared", { claimNonce: nonce })).rejects.toThrow(/ERR_LINK_SPENT/);
  });

  it("an old relay that answers the POST with 405 is claimed by GET", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const { link } = await hostWithLink(relay, clock);
    const methods: string[] = [];
    const old = {
      connect: (room: string) => relay.connect(room),
      http: async (req: HttpReq): Promise<HttpRes> => {
        if (isClaim(req)) { methods.push(req.method); if (req.method === "POST") return { status: 405, headers: {}, body: new Uint8Array() }; }
        return relay.http(req);
      },
    };
    const sb = await makePeer(old, clock, 78).engine.mountShare(link, "shared");
    await clock.advance(300);
    expect(sb.state).toBe("live");
    expect(methods).toEqual(["POST", "GET"]);
  });

  it("claimLink takes a caller nonce and retries with it", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const { link } = await hostWithLink(relay, clock);
    const key = link.slice(link.indexOf("#") + 1);
    const seen: HttpReq[] = [];
    const t = makePeer(lossy(relay, { n: 1 }, seen), clock, 79).transport;
    const nonce = new Uint8Array(16).fill(3);
    const opened = await claimLink(t, "ws://relay", key, nonce, clock.now());
    expect(opened).not.toBe(key);
    expect(seen.map((r) => [r.method, Array.from(r.body ?? [])])).toEqual([["POST", Array.from(nonce)], ["POST", Array.from(nonce)]]);
    expect(await claimLink(t, "ws://relay", key, nonce, clock.now())).toBe(opened);   // same nonce, within 10 min: the same box
  });
});
