// One KILL-12 agent peer in its own process (fixtures/swarm.ts starts 20): a real @obsidian-mp/core
// engine on a WRITE link that streams token edits on a line range at a fixed rate. Protocol: argv[2] is
// a JSON config (optional `path` picks the doc, `presenceHz` the caret rate); stdout carries JSON lines {ready} then {tokens}; stdin takes "go", "stop", "exit".
import { createEngine } from "@obsidian-mp/core";
import { randomFillSync } from "node:crypto";
import { createInterface } from "node:readline";
import { memoryKeyPort, memoryStorePort, wsBase } from "../../../../packages/plugin/src/shared/net.ts";
import { fetchTransport } from "../../../../packages/web-guest/src/http.ts";

// the shared net code and the guest transport call window.*; under Node the global object stands in
globalThis.window ??= globalThis;

const cfg = JSON.parse(process.argv[2]);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const apply = (text, d) => {
  for (const c of [...d].sort((a, b) => b.from - a.from)) text = text.slice(0, c.from) + c.insert + text.slice(c.to);
  return text;
};
const linePos = (text, line) => {
  let pos = 0;
  for (let i = 1; i < line; i++) pos = text.indexOf("\n", pos) + 1;
  return pos;
};

const engine = createEngine({
  transport: fetchTransport(),
  keys: memoryKeyPort(),
  store: memoryStorePort(),
  clock: { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h) },
  random: { fill: (b) => void randomFillSync(b) },
  platform: "node",
  relayUrl: wsBase(cfg.relay),
  deviceName: cfg.name,
  agent: cfg.agent,
});
const ed = { docId: new Uint8Array(16), doc: "", applyRemote(d) { this.doc = apply(this.doc, d); }, text() { return this.doc; } };
const h = await engine.mountShare(cfg.link, "");
const until = async (pred, what) => {
  const end = Date.now() + 30_000;
  while (!pred()) {
    if (Date.now() > end) { out({ error: `timeout ${what}` }); process.exit(2); }
    await new Promise((r) => setTimeout(r, 20));
  }
};
await until(() => (cfg.path ? h.files().includes(cfg.path) : h.files().length > 0), "files");
const bound = await h.bind(cfg.path ?? h.files()[0], ed);
await until(() => ed.doc.length > (cfg.minLen ?? 1), "text");
out({ ready: true, len: ed.doc.length });

let streaming = false;
const tokens = [];
async function stream() {
  let n = 0;
  const [lo, hi] = cfg.lines;
  const t0 = Date.now();
  while (streaming) {
    const line = lo + ((cfg.index * 12 + n * 7) % (hi - lo));
    const pos = linePos(ed.doc, line);
    const tok = `a${cfg.index}t${n} `;
    const d = [{ from: pos, to: pos, insert: tok }];
    ed.doc = apply(ed.doc, d);
    bound.local(d);
    const every = cfg.presenceHz ? Math.max(1, Math.round(cfg.opsPerS / cfg.presenceHz)) : 10;
    if (n % every === 0) bound.presence({ anchor: pos + tok.length, head: pos + tok.length }); // agent caret badge
    tokens.push(tok);
    n++;
    const wait = t0 + (n * 1000) / cfg.opsPerS - Date.now();
    await new Promise((r) => setTimeout(r, Math.max(0, wait)));
  }
}
createInterface({ input: process.stdin }).on("line", async (l) => {
  if (l === "go" && !streaming) { streaming = true; void stream(); }
  else if (l === "stop") { streaming = false; out({ tokens }); }
  else if (l === "exit") { await engine.dispose().catch(() => undefined); process.exit(0); }
});
