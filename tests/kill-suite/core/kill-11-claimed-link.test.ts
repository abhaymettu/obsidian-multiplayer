// P0-10 B5 meets obmp-agent: one agent key serves `mount`, one-shot commands and `mcp`, each with its own engine
// state. claimLink opens the single-use box once and returns the opened link (real kEpoch and link seed in the
// fragment), which mounts again without a claim; the unopened link stays spent for everyone else.
import { describe, expect, it } from "vitest";
import { ByzRelay, FakeClock, makePeer } from "../harness/index.js";
import { claimLink } from "../../../packages/core/src/engine.js";
import { drive } from "./akill-world.js";

describe("kill-11 claimed link", () => {
  it("an opened agent key mounts from a second state; the raw key stays spent", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const alice = makePeer(byz.view("alice"), clock, 841, { name: "Alice" });
    const sa = await alice.engine.createShare("notes", "folder");
    await clock.advance(100);
    const { key } = await drive(clock, sa.makeAgentKey({ name: "Bot", slug: "bot", role: 3, expiresInS: 86400, mode: "editor" }));

    const first = makePeer(byz.view("bot-mount"), clock, 842, { name: "bot" });
    const opened = await claimLink(first.transport, "ws://relay", key, undefined, clock.now());
    expect(opened).not.toBe(key);
    expect(await claimLink(first.transport, "ws://relay", opened, undefined, clock.now())).toBe(opened);   // opened: no second claim
    const s1 = await first.engine.mountShare(opened, "a");
    await clock.advance(300);
    expect(s1.state).toBe("live");

    const second = makePeer(byz.view("bot-cache"), clock, 843, { name: "bot" });
    const s2 = await second.engine.mountShare(opened, "b");
    await clock.advance(300);
    expect(s2.state).toBe("live");

    const thief = makePeer(byz.view("thief"), clock, 844, { name: "thief" });
    await expect(thief.engine.mountShare(key, "c")).rejects.toThrow(/ERR_LINK_SPENT/);
  });

  // design-gate C37 (0.2): README's link row names which keys travel in the link. A Propose agent key has an Editor
  // cert (role 3) and goes through the same single-use box; a Read-only agent key carries its key and opens again.
  it("a Propose agent key is single-use like an Editor key; a Read-only agent key is not", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const alice = makePeer(byz.view("alice"), clock, 851, { name: "Alice" });
    const sa = await alice.engine.createShare("notes", "folder");
    await clock.advance(100);
    const { key: prop } = await drive(clock, sa.makeAgentKey({ name: "P", slug: "p", role: 3, expiresInS: 86400, mode: "propose" }));
    const { key: ro } = await drive(clock, sa.makeAgentKey({ name: "R", slug: "r", role: 1, expiresInS: 86400 }));
    const t = makePeer(byz.view("p1"), clock, 852, { name: "p" }).transport;
    const opened = await claimLink(t, "ws://relay", prop, undefined, clock.now());
    expect(opened).not.toBe(prop);
    await expect(claimLink(t, "ws://relay", prop, undefined, clock.now())).rejects.toThrow(/ERR_LINK_SPENT/);
    expect(await claimLink(t, "ws://relay", ro, undefined, clock.now())).toBe(ro);
    const r1 = await makePeer(byz.view("r1"), clock, 853, { name: "r" }).engine.mountShare(ro, "a");
    const r2 = await makePeer(byz.view("r2"), clock, 854, { name: "r" }).engine.mountShare(ro, "b");
    await clock.advance(300);
    expect([r1.state, r2.state]).toEqual(["live", "live"]);
  });
});
