// P0-5 (0.2.4 audit, admin renewal): an Edit link is claimed by one person, so its cap is one person's. Its cert
// expired 24 h after the link was minted and the member was cut off (detached, KEY_REJECTED). Pass: with the ADMIN
// device online, the member's chain carries a renewed cert before the old one ends, the room is live at +25 h, edits
// still flow both ways, and a View link's cert is not renewed.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";
import { claimLink } from "../../../packages/core/src/engine.js";

const H = 3600_000;

describe("Edit-link cert renewal (P0-5)", () => {
  it("the ADMIN renews a claimed Edit link's cert; the member stays live past 24 h", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS(), vb = new VirtualFS(), vc = new VirtualFS();
    va.offlineWrite("a/share/n.md", "start\n");
    const a = makePeer(relay, clock, 41, { disk: va, name: "Admin" });
    const b = makePeer(relay, clock, 42, { disk: vb, name: "Member" });
    const c = makePeer(relay, clock, 43, { disk: vc, name: "Viewer" });
    const sa = await a.engine.createShare("a/share", "folder");
    await clock.advance(500);
    // the member keeps its opened link (as the Web Guest does in its tab)
    const edit = await sa.makeLink(3);
    const opened = await claimLink(b.transport, "ws://relay", edit.slice(edit.indexOf("#") + 1), new Uint8Array(16).fill(7), clock.now());
    const sb = await b.engine.mountShare(opened, "b/share");
    const sc = await c.engine.mountShare(await sa.makeLink(1), "c/share");
    await clock.advance(5000);
    expect(vb.text("b/share/n.md")).toBe("start\n");
    const exp0 = sb.ownCertExpiry!(), view0 = sc.ownCertExpiry!();
    for (let i = 0; i < 23; i++) await clock.advance(H);
    expect(sb.ownCertExpiry!()).toBeGreaterThan(exp0 + 20 * 86400);
    expect(sa.renewedCaps!()).toEqual([sb.ownCapIdB64u!()]);   // the admin's Revoke row stays (design-gate U7)
    for (let i = 0; i < 2; i++) await clock.advance(H);
    // design-gate C40: the relay ends a live socket at the expiry it authenticated with; the member re-authenticates
    // with the renewed chain as soon as it has it, so the first cert's end passes with no KEY_REJECTED
    expect(b.alerts()).not.toContain("KEY_REJECTED");
    expect(sb.state).toBe("live");
    // the member's next AUTH (a reconnect past the first cert's end) presents the renewed chain and the relay takes it
    b.transport.offline = true; for (const s of b.transport.sockets) s.close(1006);
    await clock.advance(1000);
    b.transport.offline = false; await b.engine.resume();
    await clock.advance(5000);
    expect(sb.state).toBe("live");
    expect(b.alerts()).not.toContain("KEY_REJECTED");
    vb.externalWrite("b/share/n.md", "start\nfrom member at 25 h\n");
    await clock.advance(10_000);
    expect(va.text("a/share/n.md")).toBe("start\nfrom member at 25 h\n");
    va.externalWrite("a/share/n.md", "start\nfrom member at 25 h\nfrom admin\n");
    await clock.advance(10_000);
    expect(vb.text("b/share/n.md")).toBe("start\nfrom member at 25 h\nfrom admin\n");
    // the admin accepted the member's entries signed after the first cert's end
    expect(a.alerts()).not.toContain("ERR_UNAUTHORIZED_WRITER");
    // the kept link carries the renewed chain: it opens past the first cert's end in a fresh engine (a guest reload);
    // the first chain does not
    const renewed = sb.renewedLink!(opened);
    expect(renewed).not.toBe(opened);
    const d = makePeer(relay, clock, 44, { name: "Reload" });
    await expect(d.engine.mountShare(opened, "d/old")).rejects.toThrow("ERR_LINK_EXPIRED");
    const sd = await d.engine.mountShare(renewed, "d/share");
    await clock.advance(5000);
    expect(sd.state).toBe("live");
    expect(d.alerts()).not.toContain("KEY_REJECTED");
    // a View link holds a shared key, no one person: its cert is not renewed
    expect(sc.ownCertExpiry!()).toBe(view0);
  }, 300_000);
});
