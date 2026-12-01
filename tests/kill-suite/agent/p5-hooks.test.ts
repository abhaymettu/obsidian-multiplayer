// P5 final: agent-peer on the core hooks core-hardening added (C6 awaitDurable, C46 quarantined, C8 diverged).
import { describe, expect, it } from "vitest";
import { AgentSession, ObreSyncBackend } from "@obsidian-mp/agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { rebuildIfDiverged } from "../../../packages/agent-peer/src/node/open.js";
import { obreAgent } from "./obre-world.js";
import { tmp } from "./helpers.js";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
type Inner = {
  docIdFor(p: string, c: boolean): Uint8Array;
  docs: { get(id: Uint8Array): import("loro-crdt").LoroDoc };
  room: { quarantine(oh: string, cap: Uint8Array | null, d: string): void; entryHashes: Map<string, bigint> };
};
const inner = (s: unknown) => s as Inner;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("agent-peer on the core hooks", () => {
  it("C6: a handoff offer's cut is the relay's seq and chain hash, not the room id", async () => {
    const a = await obreAgent({ files: { "Task.md": "# task\n" } });
    const s = new AgentSession(a.backend);
    await s.readFile("Task.md");
    await s.write("Task.md", { full: "# task\nagent line\n" });
    const off = await s.handoffSignal({ to: "anyone", paths: ["Task.md"], note: "next", fromHuman: true });
    const m = /^seq:(\d+):([0-9a-f]{16})$/.exec(off.cut ?? "");
    expect(m, `cut ${off.cut}`).not.toBeNull();
    const row = a.world.relay.room(a.actor.share.roomIdB64u)!.log.find((r) => r.seq === BigInt(m![1]!));
    expect(row).toBeDefined();
    expect(hex(row!.chainHash).slice(0, 16)).toBe(m![2]);
    await s.close();
  }, 60000);

  it("C46: claim_handoff is HANDOFF_BLOCKED when an entry at or below the offer's seq is quarantined here", async () => {
    const a = await obreAgent({ files: { "Task.md": "# task\n", "Other.md": "x\n" } });
    const bk = await a.world.drive(a.world.alice.share.makeAgentKey({ name: "agent-b", slug: "agent-b", role: 3, mode: "editor" }));
    const ba = await a.world.agent(bk.key, "agent-b", { disk: true });
    const bb = new ObreSyncBackend({ engine: ba.engine, share: ba.share, root: ba.root, slug: "agent-b", capIdB64u: bk.capIdB64u, drive: (p) => a.world.drive(p) });
    const sa = new AgentSession(a.backend), sb = new AgentSession(bb);
    // control: nothing quarantined, B claims
    const off1 = await sa.handoffSignal({ to: "anyone", paths: ["Other.md"], fromHuman: true });
    await a.world.settle(1000);
    expect((await sb.claimHandoff(off1.handoff_id, 2000)).won).toBe(true);
    // a person's edit B could not import, sequenced before the offer
    const v = await a.world.alice.share.read(a.world.alice.path("Task.md"));
    await a.world.drive(a.world.alice.share.agentEdit(a.world.alice.path("Task.md"), v.version, { newText: "# task\nalice\n" }, "direct"));
    await a.world.settle(1500);
    const [oh] = [...inner(ba.share).room.entryHashes].at(-1)!;
    inner(ba.share).room.quarantine(oh, null, "test: undecryptable here");
    const off2 = await sa.handoffSignal({ to: "anyone", paths: ["Task.md"], fromHuman: true });
    await a.world.settle(1000);
    expect(await code(sb.claimHandoff(off2.handoff_id, 2000))).toBe("HANDOFF_BLOCKED");
    await sa.close(); await sb.close();
  }, 60000);

  it("C8: after an own entry the room refused, the replica takes no more writes (DIVERGED, exit 14)", async () => {
    const a = await obreAgent({ files: { "Welcome.md": "hello\n", "Notes.md": "n\n" } });
    const s = new AgentSession(a.backend);
    await a.world.drive(a.world.alice.share.setPolicy({ agent: a.key.capIdB64u, sponsor: { mode: "read" } }));
    await a.world.settle(1500);
    // an entry the gate never saw (a mount-mode disk write): the room's rules refuse it
    const d = inner(a.actor.share).docs.get(inner(a.actor.share).docIdFor(a.actor.path("Welcome.md"), false));
    const t = d.getText("body"); t.insert(t.length, "read mode write\n"); t.free(); d.commit();
    await a.world.settle(3000);
    expect(a.actor.alerts("DIVERGED").length).toBe(1);
    await a.world.drive(a.world.alice.share.setPolicy({ agent: a.key.capIdB64u, sponsor: { mode: "editor" } }));
    await a.world.settle(1500);
    await s.readFile("Notes.md");
    expect(await code(s.write("Notes.md", { full: "n\nafter\n" }))).toBe("DIVERGED");
    await s.close();
  }, 60000);

  it("C8: the next open rebuilds a diverged cache replica from the room, and refuses a mounted folder without touching it", () => {
    const mk = () => {
      const root = tmp(), state = path.join(root, "state"), dir = path.join(root, "dir");
      for (const d of [path.join(state, "store"), path.join(state, "keys"), dir]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(state, "store", "docs"), "x"); fs.writeFileSync(path.join(state, "keys", "k"), "k"); fs.writeFileSync(path.join(dir, "Note.md"), "n");
      return { state, dir };
    };
    const clean = mk();   // control: no mark, nothing changes
    rebuildIfDiverged(clean.state, clean.dir, false);
    expect(fs.existsSync(path.join(clean.state, "store", "docs")) && fs.existsSync(path.join(clean.dir, "Note.md"))).toBe(true);
    const c = mk();
    fs.writeFileSync(path.join(c.state, "DIVERGED"), "Welcome.md: refused\n");
    rebuildIfDiverged(c.state, c.dir, false);
    expect([fs.existsSync(path.join(c.state, "store")), fs.readdirSync(c.dir).length, fs.existsSync(path.join(c.state, "DIVERGED")), fs.existsSync(path.join(c.state, "keys", "k"))]).toEqual([false, 0, false, true]);
    const m = mk();
    fs.writeFileSync(path.join(m.state, "DIVERGED"), "Welcome.md: refused\n");
    let code = "ok";
    try { rebuildIfDiverged(m.state, m.dir, true); } catch (e) { code = (e as { code?: string }).code ?? String(e); }
    expect(code).toBe("DIVERGED");
    expect([fs.existsSync(path.join(m.state, "store", "docs")), fs.existsSync(path.join(m.dir, "Note.md"))]).toEqual([true, true]);
  });
});
