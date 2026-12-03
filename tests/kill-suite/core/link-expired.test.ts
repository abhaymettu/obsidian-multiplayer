// design-gate 1d798c2 C41: ERR_LINK_EXPIRED was never emitted. An expired View link failed verifyChain as
// ERR_UNAUTHORIZED_WRITER ("Could not open this link."); an expired Edit link met a gone box first ("This link was
// already used."). Pass: both say "This link expired. Ask for a new one." before any claim, and the box stays.
import { describe, expect, it } from "vitest";
import type { HttpReq } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer } from "../harness/index.js";
import { claimLink } from "../../../packages/core/src/engine.js";
import { copyFor } from "../../../packages/plugin/src/shared/copy.js";

const DAY = 24 * 3600_000;
const words = async (p: Promise<unknown>) => p.then(() => "opened", (e) => copyFor(e));

describe("an expired link says so (C41)", () => {
  it("View and Edit links past their expiry: ERR_LINK_EXPIRED, no claim", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 951);
    const sa = await alice.engine.createShare("notes/n.md", "note"); await clock.advance(200);
    const view = await sa.makeLink(1), edit = await sa.makeLink(3);
    clock.t += DAY + 60_000;   // past expiry without running a day of timers
    const claims: HttpReq[] = [];
    const bob = makePeer({ connect: (r: string) => relay.connect(r), http: (req: HttpReq) => { if (req.url.includes("/v1/box/")) claims.push(req); return relay.http(req); } }, clock, 952);
    expect(await words(bob.engine.mountShare(view, "b/v.md"))).toBe("This link expired. Ask for a new one.");
    expect(await words(bob.engine.mountShare(edit, "b/e.md"))).toBe("This link expired. Ask for a new one.");
    const key = edit.slice(edit.indexOf("#") + 1);
    expect(await words(claimLink(bob.transport, "ws://relay", key, new Uint8Array(16).fill(1), clock.now()))).toBe("This link expired. Ask for a new one.");
    expect(claims).toHaveLength(0);
  });
});
