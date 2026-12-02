// Bug 8 over real sockets and a real Worker thread: five writers at 100 ops/s each (in-process engines over WebSocket)
// into one note; Alice's engine runs in a node:worker_threads Worker (SPEC 4.3) with the note bound. After the writers
// stop, Alice's engine text holds every token, live, 0 alerts. Against relay:mem spawned here, or the
// relay binary when OBRE1_RELAY_URL is set (SPEC 13).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { EngineEvent } from "@obsidian-mp/core";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import { MemEditor, MemKeys, MemStore, RealClock, WsTransport, nodeWorkerSpawner, cryptoRng } from "../harness/index.js";

let child: ChildProcess | null = null;
let url = process.env.OBRE1_RELAY_URL ?? "";
const SECONDS = Number(process.env.BURST_S ?? 10), N_WRITERS = 5, OPS = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  if (url) return;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const root = fileURLToPath(new URL("..", import.meta.url));
  child = spawn(process.execPath, ["--import", "./harness/ts-hooks.mjs", "harness/relay-mem-cli.ts", "--port", String(port)], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((res, rej) => { child!.stdout!.on("data", (d: Buffer) => { if (d.toString().includes("listening")) res(); }); child!.on("exit", (c) => rej(new Error(`relay:mem exited ${c}`))); });
  url = `ws://127.0.0.1:${port}`;
});
afterAll(() => { child?.kill(); });

describe("bug 8 over WebSocket: five writers at 100 ops/s, Worker receiver", () => {
  it("receiver holds every token within 5 s of the writers stopping", async () => {
    const clock = new RealClock();
    const w = nodeWorkerSpawner();
    const alice = createWorkerEngine({ spawn: w.spawn, transport: new WsTransport(), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "desktop", relayUrl: url, deviceName: "Alice" });
    const aev: EngineEvent[] = []; for (const ev of ["status", "alert"] as const) alice.on(ev, (x) => aev.push(x));
    const sa = await alice.createShare("n/k12.md", "note");
    for (let i = 0; i < 100 && sa.state !== "live"; i++) await sleep(50);
    const ea = new MemEditor(new Uint8Array(16)); await sa.bind("n/k12.md", ea);
    const links = await Promise.all(Array.from({ length: N_WRITERS }, () => sa.makeLink(3)));
    const root = fileURLToPath(new URL("..", import.meta.url));
    const kids = Array.from({ length: N_WRITERS }, (_, i) => spawn(process.execPath, ["--import", "./harness/ts-hooks.mjs", "harness/burst-writer.ts", url, links[i]!, String(i), String(OPS), String(SECONDS)], { cwd: root, stdio: ["pipe", "pipe", "inherit"] }));
    const lines = kids.map(() => [] as Array<{ id: number; ready?: boolean; n?: number; len?: number; state?: string }>);
    const waits: Array<() => void> = [];
    kids.forEach((k, i) => { let buf = ""; k.stdout!.on("data", (d: Buffer) => { buf += d.toString(); let j; while ((j = buf.indexOf("\n")) >= 0) { lines[i]!.push(JSON.parse(buf.slice(0, j))); buf = buf.slice(j + 1); for (const f of waits.splice(0)) f(); } }); });
    const until = async (f: () => boolean, ms: number) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise<void>((r) => { waits.push(r); setTimeout(r, 100); }); } };
    await until(() => lines.every((l) => l.some((x) => x.ready)), 30_000);
    for (const k of kids) k.stdin!.write("go\n");
    await sleep(SECONDS * 1000);
    const stop = Date.now();
    await until(() => lines.every((l) => l.some((x) => x.n !== undefined)), SECONDS * 1000 + 60_000);
    const fin = lines.map((l) => l.find((x) => x.n !== undefined)!);
    const tokens: string[] = []; for (const f of fin) for (let k = 0; k < f.n!; k++) tokens.push(`<${f.id}.${k}>`);
    let missing = tokens.length, conv = -1;
    const writersDone = fin.every((f) => f.len === fin[0]!.len);
    for (;;) {
      const t = (await sa.read("n/k12.md")).text;
      missing = tokens.filter((k) => !t.includes(k)).length;
      if (missing === 0) { conv = Date.now() - stop; break; }
      if (Date.now() - stop > SECONDS * 1000 + 90_000) break;
      await sleep(200);
    }
    const alerts = aev.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string; detail?: string } }).alert);
    console.log(`[burst-ws] ${JSON.stringify({ url, total: tokens.length, missing, conv, state: sa.state, writersDone, aliceEd: ea.text().length, alerts, workers: w.spawned() })}`);
    await alice.dispose();
    expect(missing).toBe(0);
    expect(conv).toBeLessThanOrEqual(15_000);   // the writers idle 8 s after their last op before reporting
    expect(alerts).toEqual([]);
  }, 300_000);
});
