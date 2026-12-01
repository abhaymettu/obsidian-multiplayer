// design-gate (Gemini 4 Neon, 2026-11-30 10:25, 3c4e4cc) serious lines, each pinned red-first.
import { describe, expect, it, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentSession, ObreSyncBackend, type Mutants } from "@obsidian-mp/agent";
import { ownerSocketPath, SUN_PATH_MAX } from "../../../packages/agent-peer/src/owner.js";
import { acquireStateLock } from "../../../packages/agent-peer/src/node/open.js";
import { VaultJail } from "../../../packages/agent-peer/src/ports/jail.js";
import { NodeDiskPort } from "../../../packages/agent-peer/src/node/ports.js";
import { cli, expectMutantsFail, fixture, nativeSession, read, tmp } from "./helpers.js";
import { obreAgent } from "./obre-world.js";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

describe("design-gate P4 fixes", () => {
  const savedTmp = process.env.TMPDIR;
  afterEach(() => { if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp; });

  it("C34/C55: the owner socket path fits sun_path even when both OBMP_HOME and TMPDIR are long", () => {
    const f = fixture();
    process.env.TMPDIR = path.join(f.root, "t".repeat(90));
    fs.mkdirSync(process.env.TMPDIR, { recursive: true });
    const p = ownerSocketPath(path.join(f.root, "h".repeat(150)), "room-1", "cap-a");
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(SUN_PATH_MAX);
  });

  it("C34: one owner process per state folder: a second opener is refused while the first lives, and takes over a dead one's lock", () => {
    const dir = tmp("obmp-lock-");
    const release = acquireStateLock(dir);
    expect(() => acquireStateLock(dir)).toThrow(/owner/);
    release();
    const again = acquireStateLock(dir); again();
    fs.writeFileSync(path.join(dir, "owner.lock"), JSON.stringify({ pid: 2 ** 22 + 12345 }));   // no such process
    const taken = acquireStateLock(dir); taken();
  });

  it("C39: get_presence lists the people in the share and share_info reports the key's role", async () => {
    const a = await obreAgent({ files: { "Task.md": "# Task\n" }, slug: "bot" });
    const s = new AgentSession(a.backend);
    await a.world.drive(a.world.alice.share.presence(a.world.alice.path("Task.md"), { anchor: 0, head: 0 }));
    await a.world.settle(1000);
    const pr = await s.getPresence() as { peers: Array<{ name: string; path?: string }> };
    expect(pr.peers.map((x) => [x.name, x.path])).toContainEqual(["Alice", "Task.md"]);
    expect((await s.shareInfo()).role).toBe("write");
    const rk = await a.world.drive(a.world.alice.share.makeAgentKey({ name: "reader", slug: "reader", role: 1, mode: "read" }));
    const ra = await a.world.agent(rk.key, "reader", { disk: true });
    const rb = new ObreSyncBackend({ engine: ra.engine, share: ra.share, root: ra.root, slug: "reader", capIdB64u: rk.capIdB64u, drive: (p) => a.world.drive(p) });
    expect((await new AgentSession(rb).shareInfo()).role).toBe("read");
    await s.close();
  });

  it("C20: on a note share, handoffs, proposals and the ledger are refused with AGENT_MODE", async () => {
    const a = await obreAgent({ files: { "Task.md": "# Task\n" }, slug: "bot" });
    const b = new ObreSyncBackend({ engine: a.actor.engine, share: a.actor.share, root: a.actor.root, slug: "bot", capIdB64u: a.key.capIdB64u, drive: (p) => a.world.drive(p), shareKind: "note" });
    const s = new AgentSession(b);
    expect(await code(s.handoffSignal({ to: "anyone", paths: ["Task.md"] }))).toBe("AGENT_MODE");
    expect(await code(s.claimHandoff("h_x"))).toBe("AGENT_MODE");
    expect(await code(s.proposeFile("Idea.md", "x\n"))).toBe("AGENT_MODE");
    expect(await code(s.appendJsonl(".agents/handoffs.jsonl", [{ id: "h", event: "offer", from: "bot", ts: "t" }]))).toBe("AGENT_MODE");
    await s.close();
  });

  it("C21: whole-file and replace writes to .csv escape formula cells on the lines they add, and keep a person's existing lines", async () => {
    const f = fixture({ "d.csv": "id,v\n1,=SUM(A1:A2)\n" });
    const s = nativeSession(f, "bot");
    await s.readFile("d.csv");
    await s.write("d.csv", { full: "id,v\n1,=SUM(A1:A2)\n2,=HYPERLINK(\"http://x\")\n3,-42.5\n" });
    expect(read(path.join(f.vault, "d.csv"))).toBe("id,v\n1,=SUM(A1:A2)\n2,\"'=HYPERLINK(\"\"http://x\"\")\"\n3,-42.5\n");
    await s.readFile("d.csv");
    await s.write("d.csv", { replace: [{ old: "3,-42.5", new: "3,@cmd" }] });
    expect(read(path.join(f.vault, "d.csv"))).toContain("3,'@cmd\n");
    await s.close();
  });

  it("C27: CLI write/edit to an existing file with no --base is READ_FIRST (exit 6); with --base or to a new file it writes", async () => {
    const f = fixture({ "a.md": "one\n" });
    const env = { OBMP_HOME: f.home, HOME: f.userHome };
    const w = await cli(["write", "a.md", "--vault", f.vault, "--json"], { env, stdin: "two\n" });
    expect([w.code, w.stderr]).toEqual([6, expect.stringContaining("READ_FIRST")]);
    const e = await cli(["edit", "a.md", "--vault", f.vault, "--old", "one", "--new", "x", "--json"], { env });
    expect(e.code).toBe(6);
    expect(read(path.join(f.vault, "a.md"))).toBe("one\n");
    const r = await cli(["read", "a.md", "--vault", f.vault, "--json"], { env });
    const v = JSON.parse(r.stdout).version as string;
    expect((await cli(["write", "a.md", "--vault", f.vault, "--base", v, "--json"], { env, stdin: "two\n" })).code).toBe(0);
    expect((await cli(["write", "b.md", "--vault", f.vault, "--json"], { env, stdin: "new\n" })).code).toBe(0);
    expect(read(path.join(f.vault, "a.md"))).toBe("two\n");
  });

  it("C24: the mount disk port skips every 3.5 staging name", async () => {
    const f = fixture();
    const names = ["a.tmp", "a.md.swp", "a.md~", ".#a.md", "4913", "x.crswap", ".~lock.d.csv#", ".obmp-tmp-ab12", "Notes/b.md.swp"];
    for (const n of [...names, "keep.md"]) { fs.mkdirSync(path.dirname(path.join(f.vault, n)), { recursive: true }); fs.writeFileSync(path.join(f.vault, n), "x"); }
    const d = new NodeDiskPort(f.vault, "share");
    expect((await d.list("share")).map((e) => e.path).sort()).toEqual(["share/keep.md"]);
  });

  it("C12: a person's in-place write landing between the compare and the rename is never clobbered (swapped back, stale)", async () => {
    const f = fixture({ "a.md": "base\n" });
    const j = new VaultJail(f.vault);
    j.testWindow = async () => { fs.writeFileSync(path.join(f.vault, "a.md"), "human\n"); };
    const r = await j.swapWrite("a.md", new TextEncoder().encode("agent\n"), (cur) => new TextDecoder().decode(cur!) === "base\n");
    expect(r).toBe("stale");
    expect(read(path.join(f.vault, "a.md"))).toBe("human\n");
    expect(fs.readdirSync(f.vault).filter((n) => n.startsWith(".obmp-tmp-"))).toEqual([]);
    // a new file a person creates in the window is kept too
    j.testWindow = async () => { fs.writeFileSync(path.join(f.vault, "n.md"), "theirs\n"); };
    expect(await j.swapWrite("n.md", new TextEncoder().encode("mine\n"), (cur) => cur === null)).toBe("stale");
    expect(read(path.join(f.vault, "n.md"))).toBe("theirs\n");
  });

  it("C41: focus guard: an Obre write into the block holding a person's caret is HUMAN_EDITING (retry 2000, exit 7) or a proposal; other blocks apply", async () => {
    const a = await obreAgent({ files: { "Task.md": "# Task\n\nalpha line\nalpha two\n\nbeta line\n" }, slug: "bot" });
    const s = new AgentSession(a.backend);
    await a.world.drive(a.world.alice.share.presence(a.world.alice.path("Task.md"), { anchor: 10, head: 10 }));
    await a.world.settle(1000);
    await s.readFile("Task.md");
    const e = await s.write("Task.md", { replace: [{ old: "alpha two", new: "alpha 2" }] }).then(() => null, (x) => x as { code: string; exit: number; retryAfterMs?: number });
    expect([e?.code, e?.exit, e?.retryAfterMs]).toEqual(["HUMAN_EDITING", 7, 2000]);
    const pr = await s.write("Task.md", { replace: [{ old: "alpha two", new: "alpha 2" }] }, { onHumanFocus: "propose" });
    expect(pr.status).toBe("proposed");
    expect((await s.readFile("Task.md")).text).toContain("alpha two");
    const ok = await s.write("Task.md", { replace: [{ old: "beta line", new: "beta 2" }] });
    expect(ok.status).toBe("applied");
    expect((await s.readFile("Task.md")).text).toBe("# Task\n\nalpha line\nalpha two\n\nbeta 2\n");
    await s.close();
  });

  it("C52: AKILL-04 lease over Obre: A's lease runs out, B claims with a higher fence, A's write and done are LEASE_LOST, B writes", async () => {
    const check = async (m: Mutants) => {
      const a = await obreAgent({ files: { "Task.md": "# task\n" }, slug: "agent-a", mutant: m });
      const bk = await a.world.drive(a.world.alice.share.makeAgentKey({ name: "agent-b", slug: "agent-b", role: 3, mode: "editor" }));
      const ba = await a.world.agent(bk.key, "agent-b", { disk: true });
      let skew = 0;
      const now = () => Date.now() + skew;
      const bb = new ObreSyncBackend({ engine: ba.engine, share: ba.share, root: ba.root, slug: "agent-b", capIdB64u: bk.capIdB64u, drive: (p) => a.world.drive(p), mutant: m, now });
      const sa = new AgentSession(a.backend, { mutant: m }), sb = new AgentSession(bb, { mutant: m, now });
      const off = await sa.handoffSignal({ to: "anyone", paths: ["Task.md"], note: "do it", fromHuman: true });
      await a.world.settle(1000);
      expect((await sa.claimHandoff(off.handoff_id, 2000)).won).toBe(true);
      await a.world.settle(1000);
      expect((await sb.claimHandoff(off.handoff_id, 2000)).won).toBe(false);
      skew = 5000;
      const cb = await sb.claimHandoff(off.handoff_id, 2000);
      expect(cb.won).toBe(true);
      await a.world.settle(1000);
      expect(await code(sa.write("Task.md", { full: "A after losing\n" }, { base: (await sa.readFile("Task.md")).version }))).toBe("LEASE_LOST");
      expect(await code(sa.handoffSignal({ event: "done", id: off.handoff_id }))).toBe("LEASE_LOST");
      await sb.readFile("Task.md");
      expect(await code(sb.write("Task.md", { full: "# task\nB did it\n" }))).toBe("ok");
      await sa.close(); await sb.close();
    };
    await check({});
    await expectMutantsFail(check, ["noFence"]);
  });
});
