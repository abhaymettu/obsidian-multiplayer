// P0-10 B5 meets SPEC 9: a Web Guest on a WRITE link picks "Your name" after it has joined. The link is single-use,
// so the rename must keep the engine that claimed the box: Engine.setName changes the presence name in place, and a
// second mountShare of the same link (the old rename path) fails ERR_LINK_SPENT.
import { describe, expect, it } from "vitest";
import { ByzRelay, FakeClock, makePeer } from "../harness/index.js";

describe("kill-11 guest rename on a single-use link", () => {
  it("setName renames the joined guest in presence; no second claim of the spent link", async () => {
    const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
    const alice = makePeer(byz.view("alice"), clock, 831, { name: "Alice" });
    const sa = await alice.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    const link = await sa.makeLink(3);

    const guest = makePeer(byz.view("guest"), clock, 832, { name: "Guest" });
    const sg = await guest.engine.mountShare(link, "");
    await clock.advance(300);
    expect(sg.state).toBe("live");
    const path = sg.files()[0]!;
    const names = () => (alice.events.filter((e) => e.type === "presence").at(-1) as { peers: Array<{ name: string; initials: string }> } | undefined)?.peers.map((p) => `${p.name}/${p.initials}`) ?? [];

    await sg.presence(path, { anchor: 0, head: 0 });
    await clock.advance(300);
    expect(names()).toEqual(["Guest/G"]);

    guest.engine.setName!("Ben Ortiz", "BO");
    await sg.presence(path, { anchor: 0, head: 0 });
    await clock.advance(300);
    expect(names()).toEqual(["Ben Ortiz/BO"]);
    expect(sg.state).toBe("live");

    // the remount the guest used to do is refused by design
    const again = makePeer(byz.view("guest2"), clock, 833, { name: "Ben Ortiz" });
    await expect(again.engine.mountShare(link, "")).rejects.toThrow(/ERR_LINK_SPENT/);
  });
});
