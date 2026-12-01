// Honest-relay live scenario over real WebSockets: against `relay:mem` spawned here, or against the relay
// binary when OBRE1_RELAY_URL is set (SPEC 13: BUILD-1's honest-relay scenarios also run against the Rust binary).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createEngine } from "@obsidian-mp/core";
import { MemEditor, MemKeys, MemStore, RealClock, SeededRng, WsTransport } from "../harness/index.js";

let child: ChildProcess | null = null;
let url = process.env.OBRE1_RELAY_URL ?? "";
const until = async (f: () => boolean | Promise<boolean>, ms = 8000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); } };

beforeAll(async () => {
  if (url) return;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const root = fileURLToPath(new URL("..", import.meta.url));
  child = spawn(process.execPath, ["--import", "./harness/ts-hooks.mjs", "harness/relay-mem-cli.ts", "--port", String(port)], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((res, rej) => { child!.stdout!.on("data", (d: Buffer) => { if (d.toString().includes("listening")) res(); }); child!.on("exit", (c) => rej(new Error(`relay:mem exited ${c}`))); });
  url = `ws://127.0.0.1:${port}`;
});
afterAll(() => { child?.kill(); });

const peer = (seed: number) => createEngine({ transport: new WsTransport(), keys: new MemKeys(), store: new MemStore(), clock: new RealClock(), random: new SeededRng(seed), platform: "node", relayUrl: url, deviceName: `Peer ${seed}` });

describe("honest relay over WebSocket", () => {
  it("note share: create, link mount, edits both ways, same safety fingerprint", async () => {
    const a = peer(101), b = peer(102);
    const sa = await a.createShare("n/hello.md", "note");
    await until(() => sa.state === "live");
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/hello.md", ea);
    ba.local([{ from: 0, to: 0, insert: "Hello world" }]); ea.doc = "Hello world";
    const sb = await b.mountShare(await sa.makeLink(3), "m/hello.md");
    await until(() => sb.state === "live");
    await until(async () => (await sb.read("m/hello.md")).text === "Hello world");
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("m/hello.md", eb);
    bb.local([{ from: 5, to: 5, insert: "," }]); eb.doc = "Hello, world";
    await until(() => ea.text() === "Hello, world");
    expect(sa.safetyFingerprint()).toBe(sb.safetyFingerprint());
    await a.dispose(); await b.dispose();
  }, 20000);
});
