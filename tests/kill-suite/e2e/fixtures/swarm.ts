// KILL-12 agent swarm: N agent peers, each its own Node process (fixtures/agent-proc.mjs), so the
// 500 ops/s aggregate is not bounded by one test worker's thread.
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { REPO } from "./obsidian";

export interface SwarmOpts {
  relay: string;
  links: string[];
  lines: [number, number];
  opsPerS: number;
  minLen: number;
  /** one doc path per agent (LOAD-01); default the share's first file */
  paths?: string[];
  presenceHz?: number;
}

const HOOKS = join(REPO, "tests", "kill-suite", "harness", "ts-hooks.mjs");
const AGENT = join(import.meta.dirname, "agent-proc.mjs");
const live = new Set<ChildProcess>();
process.on("exit", () => {
  for (const p of live) p.kill("SIGKILL");
});

export async function startSwarm(o: SwarmOpts) {
  const procs = o.links.map((link, index) => {
    const cfg = { link, relay: o.relay, name: `agent-${index}`, agent: `Agent ${index}`, index, lines: o.lines, opsPerS: o.opsPerS, minLen: o.minLen, path: o.paths?.[index], presenceHz: o.presenceHz };
    const p = spawn(process.execPath, ["--import", HOOKS, AGENT, JSON.stringify(cfg)], { stdio: ["pipe", "pipe", "pipe"], cwd: import.meta.dirname });
    live.add(p);
    p.on("exit", () => live.delete(p));
    let err = "";
    p.stderr!.on("data", (d) => (err = (err + d).slice(-4000)));
    const msgs: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    createInterface({ input: p.stdout! }).on("line", (l) => {
      try {
        msgs.push(JSON.parse(l));
      } catch {
        return;
      }
      for (const w of waiters.splice(0)) w();
    });
    const next = async (key: string, ms: number) => {
      const end = Date.now() + ms;
      for (;;) {
        const m = msgs.find((x) => key in x || "error" in x);
        if (m) {
          msgs.splice(msgs.indexOf(m), 1);
          if ("error" in m) throw new Error(`agent ${index}: ${m.error} ${err}`);
          return m;
        }
        if (p.exitCode != null) throw new Error(`agent ${index} exited ${p.exitCode}: ${err}`);
        if (Date.now() > end) throw new Error(`agent ${index}: no ${key} in ${ms} ms: ${err}`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 200);
        });
      }
    };
    return { p, next };
  });
  await Promise.all(procs.map((a) => a.next("ready", 60_000)));
  return {
    go() {
      for (const a of procs) a.p.stdin!.write("go\n");
    },
    async stop(): Promise<string[][]> {
      for (const a of procs) a.p.stdin!.write("stop\n");
      return Promise.all(procs.map(async (a) => (await a.next("tokens", 15_000)).tokens as string[]));
    },
    async close() {
      for (const a of procs) a.p.stdin!.write("exit\n");
      await new Promise((r) => setTimeout(r, 500));
      for (const a of procs) if (a.p.exitCode == null) a.p.kill("SIGKILL");
    },
  };
}
