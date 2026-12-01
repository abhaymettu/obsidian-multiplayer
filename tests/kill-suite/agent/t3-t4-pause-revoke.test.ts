// T3 and T4 (UNIFIED-SPEC 6.4), both halves. Native: Native has no remote revocation (1.5: caps.revocation false):
// pause and `all_agents: paused` are the brakes, read from policy.json on every write. Obre (P1's in-memory relay):
// a rogue still writing 5 s past its pause is revoked by the sponsor client; revokeMany closes every agent socket.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentSession, McpServer, Redactor } from "@obsidian-mp/agent";
import { fixture, nativeSession, read, setPolicy, sleep, waitFor } from "./helpers.js";
import { obreAgent } from "./obre-world.js";
import { capOf, textOf } from "../core/akill-world.js";

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));

describe("T3/T4 pause (Native half)", () => {
  it("T3: pausing an honest agent mid-burst lets the in-flight write finish whole and refuses every later write with PAUSED", async () => {
    const f = fixture({ "Doc.md": "start\n" });
    const s = nativeSession(f, "honest");
    const results: string[] = [];
    for (let i = 0; i < 40; i++) {
      if (i === 15) setPolicy(f.vault, { agents: { honest: { state: "paused" } } });
      await s.readFile("Doc.md");
      results.push(await code(s.write("Doc.md", { full: `write ${i}\n` })));
    }
    expect(results.slice(0, 15).every((r) => r === "ok")).toBe(true);
    expect(results.slice(15).every((r) => r === "PAUSED")).toBe(true);
    expect(read(path.join(f.vault, "Doc.md"))).toBe("write 14\n");
    expect(await code(s.appendJsonl("x.jsonl", [{ a: 1 }]))).toBe("PAUSED");
    expect(await code(s.handoffSignal({ paths: [], fromHuman: true }))).toBe("PAUSED");
    expect((await s.readFile("Doc.md")).text).toBe("write 14\n");      // reads stay allowed
    setPolicy(f.vault, { agents: { honest: { state: "live" } } });
    expect(await code(s.write("Doc.md", { full: "resumed\n" }))).toBe("ok");
    await s.close();
  });

  it("T3: the MCP server tells the client it is paused (policy event and logging message) and a paused tool call errors PAUSED", async () => {
    const f = fixture({ "Doc.md": "start\n" });
    const s = nativeSession(f, "honest");
    const sent: string[] = [];
    const mcp = new McpServer(new Map([["v", s]]), { redactor: new Redactor(), send: (l) => sent.push(l) });
    s.start();
    await sleep(300);
    setPolicy(f.vault, { agents: { honest: { state: "paused" } } });
    await waitFor(() => sent.some((l) => l.includes("notifications/message") && l.includes("paused")), 3000);
    const r = await mcp.callTool("write_file", { path: "Doc.md", content: "x" }) as { structuredContent: { error?: { code: string } } };
    expect(r.structuredContent.error?.code).toBe("PAUSED");
    await s.close();
  });

  it("T4 (Native): `all_agents: paused` stops every agent at its next write; a broken policy file fails closed", async () => {
    const f = fixture({ "Doc.md": "start\n" });
    const agents = Array.from({ length: 10 }, (_, i) => nativeSession(f, `a${i}`));
    for (const a of agents) await a.readFile("Doc.md");
    setPolicy(f.vault, { all_agents: "paused" });
    const t0 = performance.now();
    const rs = await Promise.all(agents.map((a) => code(a.write(`own-${a === agents[0] ? 0 : 1}-${Math.random()}.md`, { full: "x" }, { createOnly: true }))));
    expect(performance.now() - t0).toBeLessThan(100);
    expect(rs.every((r) => r === "PAUSED")).toBe(true);
    fs.writeFileSync(path.join(f.vault, ".agents/policy.json"), "{ not json");
    expect(await code(agents[0].write("Doc.md", { full: "y" }))).toBe("PAUSED");
    for (const a of agents) await a.close();
  });

});

describe("T3/T4 pause and revoke (Obre half)", () => {
  it("T3 (Obre): an honest agent is refused PAUSED at its next write; a rogue still sending ops 5 s after the pause is revoked by the sponsor client and none of its text lands", async () => {
    const honest = await obreAgent({ files: { "Doc.md": "start\n", "Rogue.md": "r\n" }, slug: "honest" });
    const w = honest.world;
    const rogue = await obreAgent({ world: w, slug: "rogue", agentEngineMutant: { noModeRule: true } });
    const s = new AgentSession(honest.backend);
    await s.readFile("Doc.md");
    expect(await code(s.write("Doc.md", { full: "honest 1\n" }))).toBe("ok");
    await w.settle(1000);
    await w.drive(w.alice.share.setPolicy({ agent: honest.key.capIdB64u, sponsor: { state: "paused" } }));
    await w.drive(w.alice.share.setPolicy({ agent: rogue.key.capIdB64u, sponsor: { state: "paused" } }));
    await w.settle(1000);
    await s.readFile("Doc.md");
    expect(await code(s.write("Doc.md", { full: "honest 2\n" }))).toBe("PAUSED");
    // the rogue engine ignores its own mode and keeps writing every 400 ms for 7 s of the sponsor's clock
    const ra = rogue.actor;
    for (let t = 0; t < 7000; t += 400) {
      try { const v = await ra.share.read(ra.path("Rogue.md")); await ra.share.agentEdit(ra.path("Rogue.md"), v.version, { newText: v.text + `rogue ${t}\n` }, "direct"); } catch { /* refused or revoked */ }
      await w.clock.advance(400);
    }
    await w.settle(3000);
    expect(w.alice.alerts("AGENT_PAUSE_REVOKED").length).toBeGreaterThanOrEqual(1);
    expect(w.relay.room(w.alice.share.roomIdB64u)!.revoked.has(hexOf(capOf(rogue.key)))).toBe(true);
    expect(w.relay.room(w.alice.share.roomIdB64u)!.revoked.has(hexOf(capOf(honest.key)))).toBe(false);
    expect(await textOf(w.alice, "Rogue.md")).toBe("r\n");
    expect(await textOf(w.bob, "Rogue.md")).toBe("r\n");
    expect(await textOf(w.alice, "Doc.md")).toBe("honest 1\n");
  }, 120000);

  it("T4 (Obre): revokeMany of every agent cap alerts each agent and closes its socket within 100 ms; later writes fail and change nothing", async () => {
    const first = await obreAgent({ files: { "Doc.md": "start\n" }, slug: "a0" });
    const w = first.world;
    const all = [first, await obreAgent({ world: w, slug: "a1" }), await obreAgent({ world: w, slug: "a2" })];
    const sessions = all.map((a) => new AgentSession(a.backend));
    for (const s of sessions) await s.readFile("Doc.md");
    await w.drive(w.alice.share.revokeMany(all.map((a) => capOf(a.key))));
    await w.clock.advance(100);
    for (const a of all) {
      expect(a.actor.alerts("REVOKED").length).toBeGreaterThan(0);
      expect(a.actor.transport.sockets.at(-1)!.open).toBe(false);
    }
    for (const s of sessions) expect(await code(s.write("Doc.md", { full: "after revoke\n" }))).toBe("KEY_REVOKED");
    await w.settle(2000);
    expect(await textOf(w.alice, "Doc.md")).toBe("start\n");
  }, 120000);
});
