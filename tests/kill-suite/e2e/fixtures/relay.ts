// Real relay for the e2e suite: the local obre1-relay binary (BUILD-2) on a free port with a temp data
// dir, or the deployed one when OBRE1_RELAY_URL is set (wss://mp-relay.abhaymettu.com).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO } from "./obsidian";

export interface RelayHandle {
  wsUrl: string;
  httpUrl: string;
  deployed: boolean;
  /** local binary only (LOAD-01 reads its VmHWM) */
  pid?: number;
  close(): Promise<void>;
}

export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
}

export function relayBin(): string {
  const cands = [process.env.OBRE1_RELAY_BIN, join(REPO, "relay", "target", "release", "obre1-relay"), join(REPO, "relay", "target", "debug", "obre1-relay")].filter(Boolean) as string[];
  const hit = cands.find((p) => existsSync(p));
  if (!hit) throw new Error(`obre1-relay binary not found (build: cargo build --release --manifest-path relay/Cargo.toml, or set OBRE1_RELAY_BIN); looked in ${cands.join(", ")}`);
  return hit;
}

const live = new Set<ChildProcess>();
process.on("exit", () => {
  for (const p of live) p.kill("SIGKILL");
});

export async function startRelay(publicOrigin: string): Promise<RelayHandle> {
  const env = process.env.OBRE1_RELAY_URL;
  if (env) {
    const wsUrl = env.replace(/\/+$/, "");
    return { wsUrl, httpUrl: wsUrl.replace(/^ws/, "http"), deployed: true, close: async () => {} };
  }
  const port = await freePort();
  const data = mkdtempSync(join(tmpdir(), "obmp-relay-"));
  const proc = spawn(relayBin(), ["--listen", `127.0.0.1:${port}`, "--data", data, "--public-origin", publicOrigin], { stdio: ["ignore", "pipe", "pipe"] });
  live.add(proc);
  let log = "";
  proc.stdout?.on("data", (d) => (log += d));
  proc.stderr?.on("data", (d) => (log += d));
  const httpUrl = `http://127.0.0.1:${port}`;
  const end = Date.now() + 20_000;
  for (;;) {
    if (proc.exitCode != null) throw new Error(`relay exited ${proc.exitCode}: ${log.slice(-2000)}`);
    try {
      const r = await fetch(`${httpUrl}/v1/health`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error(`relay did not answer /v1/health: ${log.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    wsUrl: `ws://127.0.0.1:${port}`,
    httpUrl,
    deployed: false,
    pid: proc.pid,
    async close() {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 200));
      if (proc.exitCode == null) proc.kill("SIGKILL");
      live.delete(proc);
    },
  };
}
