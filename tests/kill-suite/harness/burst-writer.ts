// One agent process for burst tests: mounts a link over WebSocket, types tokens "<id.n>" at token boundaries at OPS
// per second for SECONDS, waits for quiet, then prints one JSON line {id, n, len} and exits.
// node --import ./harness/ts-hooks.mjs harness/burst-writer.ts <url> <link> <id> <ops> <seconds>
import { createEngine } from "@obsidian-mp/core";
import { MemEditor, MemKeys, MemStore, RealClock, SeededRng, WsTransport } from "./index.js";

const [url, link, idS, opsS, secS] = process.argv.slice(2) as [string, string, string, string, string];
const id = Number(idS), ops = Number(opsS), secs = Number(secS);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const e = createEngine({ transport: new WsTransport(), keys: new MemKeys(), store: new MemStore(), clock: new RealClock(), random: new SeededRng(900 + id), platform: "node", relayUrl: url, deviceName: `Agent${id}` });
const s = await e.mountShare(link, `a${id}/k12.md`);
for (let j = 0; j < 200 && s.state !== "live"; j++) await sleep(50);
const ed = new MemEditor(new Uint8Array(16));
const b = await s.bind(`a${id}/k12.md`, ed);
process.stdout.write(JSON.stringify({ id, ready: true }) + "\n");
await new Promise<void>((res) => process.stdin.once("data", () => res()));
const rng = new SeededRng(70 + id);
let n = 0;
const t0 = Date.now();
while (Date.now() - t0 < secs * 1000) {
  const due = Math.floor(((Date.now() - t0) * ops) / 1000);
  while (n < due) {
    const tok = `<${id}.${n++}>`;
    const cuts = [0]; for (let j = ed.doc.indexOf(">"); j >= 0; j = ed.doc.indexOf(">", j + 1)) cuts.push(j + 1);
    const at = cuts[rng.int(cuts.length)]!;
    ed.doc = ed.doc.slice(0, at) + tok + ed.doc.slice(at);
    b.local([{ from: at, to: at, insert: tok }]);
  }
  await sleep(1000 / ops);
}
await sleep(Number(process.env.BURST_QUIET_MS ?? 8000));
process.stdout.write(JSON.stringify({ id, n, len: ed.doc.length, state: s.state }) + "\n");
await e.dispose();
process.exit(0);
