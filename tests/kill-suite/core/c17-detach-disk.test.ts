// C17 (SECURITY.md Ordering): a relay caught rolling back or equivocating detaches the share, and the share stops
// writing to disk until the person chooses Rejoin. A remote change that arrived before the detach and is still waiting
// for its flush must not reach the vault folder; rejoin() mounts the folder again and catches up.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";

for (const code of ["ERR_RELAY_ROLLBACK", "ERR_RELAY_EQUIVOCATION"]) {
  describe(`C17 ${code}: no disk write while detached`, () => {
    it("a pending flush is dropped at detach; rejoin catches the folder up", async () => {
      const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
      const va = new VirtualFS(), vb = new VirtualFS();
      va.offlineWrite("vault/proj/a.md", "alpha\n");
      const a = makePeer(relay, clock, 171, { disk: va, name: "Alice" }), b = makePeer(relay, clock, 172, { disk: vb, name: "Bob" });
      const sa = await a.engine.createShare("vault/proj", "folder"); await clock.advance(500);
      const sb = await b.engine.mountShare(await sa.makeLink(3), "bob/proj"); await clock.advance(3000);
      expect(vb.text("bob/proj/a.md")).toBe("alpha\n");
      va.externalWrite("vault/proj/a.md", "alpha edited\n");
      let caught = false;
      for (let i = 0; i < 600 && !caught; i++) { await clock.advance(10); caught = (await sb.read("bob/proj/a.md")).text === "alpha edited\n"; }
      expect(caught).toBe(true);
      expect(vb.text("bob/proj/a.md")).toBe("alpha\n"); // the flush is still pending
      (sb as unknown as { room: { detach(c: string, d: string): void } }).room.detach(code, "test: relay misbehaved");
      expect(sb.state).toBe("detached");
      await clock.advance(10_000);
      expect(vb.text("bob/proj/a.md")).toBe("alpha\n");
      expect(sb.fileState("bob/proj/a.md")).toBe("DETACHED");
      await (sb as unknown as { rejoin(): Promise<void> }).rejoin(); await clock.advance(5000);
      expect(sb.state).toBe("live");
      expect(vb.text("bob/proj/a.md")).toBe("alpha edited\n");
    });
  });
}
