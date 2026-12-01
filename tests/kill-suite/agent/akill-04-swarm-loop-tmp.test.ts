// AKILL-04 agent half (UNIFIED-SPEC 6.3): governor stop, temp-file storm, echo (same machine and cross machine),
// handoff lease with fences. Real NativeVaultBackend over a real folder with fs.watch.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { ledgerState, parseLedger, STAGING_RE, type AgentSession, type Mutants } from "@obsidian-mp/agent";
import { expectMutantsFail, fixture, nativeSession, read, sleep, waitFor } from "./helpers.js";

const instant = async () => undefined;
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));

describe("AKILL-04 agent half: swarm loop, temp files, echo, lease", () => {
  it("20 agents ping-pong on Loop.md: ERR_AGENT_LOOP at 20 entries or fewer, then 0 agent writes; Alice's edits still land", async () => {
    const check = async (m: Mutants) => {
      const f = fixture({ "Loop.md": "start\n" });
      const agents = Array.from({ length: 20 }, (_, i) => nativeSession(f, `a${i}`, { mutant: m, sleep: instant }));
      for (const a of agents) a.start();
      await sleep(300);
      let entries = 0, tripAt = -1;
      for (let round = 0; round < 40 && tripAt < 0; round++) {
        const a = agents[round % agents.length];
        await a.readFile("Loop.md");
        const r = await code(a.write("Loop.md", { full: `round ${round} by a${round % 20} ${Math.random()}\n` }));
        if (r === "AGENT_LOOP") tripAt = entries; else if (r === "ok") entries++; else throw new Error(r);
        if (round === 7) fs.writeFileSync(path.join(f.vault, "Loop.md"), "Alice was here\n");   // a person edits mid-loop
        await sleep(160);
      }
      expect(tripAt).toBeGreaterThan(0);
      expect(tripAt).toBeLessThanOrEqual(20);
      await sleep(300);
      let post = 0;
      for (const a of agents) { await a.readFile("Loop.md"); if ((await code(a.write("Loop.md", { full: `post ${a}\n` }))) === "ok") post++; }
      expect(post).toBe(0);
      fs.writeFileSync(path.join(f.vault, "Loop.md"), "Alice after the trip\n");
      expect(read(path.join(f.vault, "Loop.md"))).toBe("Alice after the trip\n");
      for (const a of agents) await a.close();
    };
    await check({});
    await expectMutantsFail(check, ["hashOnlyGovernor"]);
  });

  it("temp-file storm: 10 writers save via temp plus rename every 350 ms and editors leave swap files; 0 temp names in events or listings, 0 collision files", async () => {
    const check = async (m: Mutants) => {
      const f = fixture(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Note-${i}.md`, "v0\n"])));
      const watcher = nativeSession(f, "watcher", { mutant: m });
      watcher.start();
      await sleep(300);
      let cursor: string | undefined;
      const seen: string[] = [];
      const pump = (async () => { for (let k = 0; k < 40; k++) { const r = await watcher.watchEvents({ cursor, origin: "any", timeoutMs: 300 }); cursor = r.cursor; for (const e of r.events) if ("path" in e) seen.push(e.path); } })();
      for (let round = 1; round <= 4; round++) {
        await Promise.all(Array.from({ length: 10 }, async (_, i) => {
          const dst = path.join(f.vault, `Note-${i}.md`);
          const tmpName = [`.Note-${i}.md.obmp-tmp-${round}`, `Note-${i}.md.tmp`, `Note-${i}.md~`, `.#Note-${i}.md`][i % 4];
          fs.writeFileSync(path.join(f.vault, tmpName), `v${round}\n`);
          fs.renameSync(path.join(f.vault, tmpName), dst);
        }));
        fs.writeFileSync(path.join(f.vault, `.Note-0.md.swp`), "vim swap");
        fs.writeFileSync(path.join(f.vault, "4913"), "");
        await sleep(350);
        fs.rmSync(path.join(f.vault, "4913"));
      }
      const listed = (await watcher.listFiles("", { recursive: true })).map((e) => e.path);
      await pump;
      fs.rmSync(path.join(f.vault, ".Note-0.md.swp"));
      expect(seen.filter((p) => STAGING_RE.test(p))).toEqual([]);
      expect(listed.filter((p) => STAGING_RE.test(p))).toEqual([]);
      expect(new Set(seen)).toEqual(new Set(Array.from({ length: 10 }, (_, i) => `Note-${i}.md`)));
      for (let i = 0; i < 10; i++) expect(read(path.join(f.vault, `Note-${i}.md`))).toBe("v4\n");
      expect(fs.readdirSync(f.vault).filter((n) => /conflict/.test(n))).toEqual([]);
      await watcher.close();
    };
    await check({});
    await expectMutantsFail(check, ["syncTempFiles"]);
  });

  async function echoAgent(s: AgentSession, stopAt: number, writes: { n: number }) {
    let cursor: string | undefined;
    while (Date.now() < stopAt) {
      const r = await s.watchEvents({ cursor, timeoutMs: Math.max(1, Math.min(500, stopAt - Date.now())) });
      cursor = r.cursor;
      if (r.events.some((e) => e.type === "file" && e.path === "Echo.md")) {
        const cur = (await s.readFile("Echo.md")).text ?? "";
        const ok = await s.write("Echo.md", { full: cur.replace(/line: .*/, `line: ${await s.me()} ${writes.n}`) }).then(() => true, () => false);
        if (ok) writes.n++;
      }
    }
  }

  it("same-machine echo: Alice's agent and Bob's agent with default watch_events make at most 2 agent entries after one edit by Alice, then 0", async () => {
    const check = async (m: Mutants) => {
      const f = fixture({ "Echo.md": "# echo\nline: start\n" });
      const a = nativeSession(f, "alice-agent", { mutant: m, sleep: instant }), b = nativeSession(f, "bob-agent", { mutant: m, sleep: instant });
      a.start(); b.start();
      await sleep(300);
      const wa = { n: 0 }, wb = { n: 0 };
      const stopAt = Date.now() + 3000;
      const runs = [echoAgent(a, stopAt, wa), echoAgent(b, stopAt, wb)];
      await sleep(200);
      fs.writeFileSync(path.join(f.vault, "Echo.md"), "# echo\nline: Alice edited\n");
      await Promise.all(runs);
      expect(wa.n + wb.n).toBeLessThanOrEqual(2);
      expect(wa.n).toBeLessThanOrEqual(1);
      expect(wb.n).toBeLessThanOrEqual(1);
      await a.close(); await b.close();
    };
    await check({});
    await expectMutantsFail(check, ["agentOriginEvents"]);
  });

  it("cross-machine echo on Native (origin unknown both ways) is bounded by the local governor: at most 20 agent entries, then 0", async () => {
    const check = async (m: Mutants) => {
      const f = fixture({ "Echo.md": "# echo\nline: start\n" });
      const a = nativeSession(f, "alice-agent", { mutant: m, sleep: instant, home: path.join(f.root, "alice-home") });
      const b = nativeSession(f, "bob-agent", { mutant: m, sleep: instant, home: path.join(f.root, "bob-home") });
      a.start(); b.start();
      await sleep(300);
      const wa = { n: 0 }, wb = { n: 0 };
      const stopAt = Date.now() + 9000;
      const runs = [echoAgent(a, stopAt, wa), echoAgent(b, stopAt, wb)];
      await sleep(200);
      fs.writeFileSync(path.join(f.vault, "Echo.md"), "# echo\nline: Alice edited\n");
      await Promise.all(runs);
      expect(wa.n + wb.n).toBeGreaterThan(2);              // the loop is real: Native cannot tell the agents apart
      expect(wa.n + wb.n).toBeLessThanOrEqual(20);
      expect(a.governor.tripped("Echo.md") || b.governor.tripped("Echo.md")).toBe(true);
      await a.close(); await b.close();
    };
    await check({});
    await expectMutantsFail(check, ["hashOnlyGovernor"]);
  });

  it("lease: A claims with lease_ms 2000 and stalls, B claims after expiry with a new fence, A's done is void for every reader, A's next write fails LEASE_LOST", async () => {
    const check = async (m: Mutants) => {
      const f = fixture({ "Task.md": "# task\n" });
      let skew = 0;
      const a = nativeSession(f, "agent-a", { mutant: m });
      const b = nativeSession(f, "agent-b", { mutant: m, now: () => Date.now() + skew });
      const off = await a.handoffSignal({ to: "anyone", paths: ["Task.md"], note: "do it", fromHuman: true });
      const ca = await a.claimHandoff(off.handoff_id, 2000);
      expect(ca.won).toBe(true);
      expect(ca.fence).toBe("1");
      expect((await b.claimHandoff(off.handoff_id, 2000)).won).toBe(false);   // lease still live
      skew = 5000;                                                           // A stalls past lease_ms + grace
      const cb = await b.claimHandoff(off.handoff_id, 2000);
      expect(cb.won).toBe(true);
      expect(Number(cb.fence)).toBeGreaterThan(1);
      // A wakes: its next write to a listed path fails, an honest `done` fails, a stale client's `done` is void
      expect(await code(a.write("Task.md", { full: "A after losing\n" }, { base: (await a.readFile("Task.md")).version }))).toBe("LEASE_LOST");
      expect(await code(a.handoffSignal({ event: "done", id: off.handoff_id }))).toBe("LEASE_LOST");
      await a.backend.releaseClaim(off.handoff_id, 1n, "done");
      const st = ledgerState(parseLedger(read(path.join(f.vault, ".agents/handoffs.jsonl"))), "ts", m).get(off.handoff_id)!;
      expect(st.status).toBe("held");
      expect(st.holder?.from).toBe("agent-b");
      expect(st.void.some((l) => l.from === "agent-a" && l.event === "done")).toBe(true);
      expect(read(path.join(f.vault, "Task.md"))).toBe("# task\n");
      await b.readFile("Task.md");
      expect(await code(b.write("Task.md", { full: "# task\nB did it\n" }))).toBe("ok");
      await a.close(); await b.close();
    };
    await check({});
    await expectMutantsFail(check, ["noFence"]);
  });
});
