// pnpm bench:scale (P0-8 item 7): the share's tree view at 1,000 to 10,000 notes, in a real engine (one device).
// The notes reach the engine the way a joiner gets them: one import of an index holding N file nodes in N/100
// folders (kind / name / doc_id, as Share.docIdFor writes them). Then, per size:
// - full rebuild: the view built from nothing (mirror from LoroTree.toJSON() and a full walk), what every index
//   change cost before P0-8 (toJSON + walk).
// - cold walk: the full walk over the event-fed mirror (no toJSON), what a move, rename or delete costs now.
// - local create: Share.docIdFor(path, true) (tree node, commit, outbox) then a view read (patched in place).
// - remote create: a 1-node index update from another peer (which has seen our creates) imported, then a view read.
// - meta: one file node's blob key set and committed, then a view read (the view is kept).
// - RSS after the steps.
// Wall clock per step, p50 / p95 / p99 over STEPS steps (min of 3 replicas for the two walks).
import { LoroDoc } from "loro-crdt";
import { makeWorld } from "../harness/index.js";

const SIZES = (process.env.SCALE_N ?? "1000,5000,10000").split(",").map(Number), STEPS = Number(process.env.SCALE_STEPS ?? 200);
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };
const b64u = (u: Uint8Array) => Buffer.from(u).toString("base64url");
const did = (i: number, salt: number) => { const u = new Uint8Array(16); new DataView(u.buffer).setUint32(0, i); new DataView(u.buffer).setUint32(4, salt); u[15] = 7; return b64u(u); };
type Inner = { view(): { files: unknown[] }; viewCache: unknown; mirror: unknown; docIdFor(p: string, c: boolean): Uint8Array; nodeOf(id: Uint8Array): { data: { set(k: string, v: unknown): void } } | undefined; docs: { index(): LoroDoc } };

async function run(n: number) {
  const w = await makeWorld({ names: ["Alice"], files: { "Home.md": "# Home\n" }, seed: 5 });
  const s = w.dev[0]!.share as unknown as Inner;
  const idx = s.docs.index();
  const remote = new LoroDoc(); remote.setPeerId(424242n);
  remote.import(idx.export({ mode: "snapshot" }));
  const rt = remote.getTree("tree");
  const folders = Array.from({ length: n / 100 }, (_, i) => { const f = rt.createNode(); f.data.set("name", `f${i}`); f.data.set("kind", "folder"); return f; });
  for (let i = 0; i < n; i++) { const f = folders[Math.floor(i / 100)]!.createNode(); f.data.set("name", `note ${i}.md`); f.data.set("kind", "file"); f.data.set("doc_id", did(i, n)); }
  remote.commit();
  const tImp = performance.now();
  idx.import(remote.export({ mode: "update", from: idx.oplogVersion() }));
  const got = s.view().files.length;
  const importMs = performance.now() - tImp;
  if (got !== n + 1) throw new Error(`view has ${got} files, want ${n + 1}`);
  const full: number[] = [], walk: number[] = [];
  for (let i = 0; i < 20; i++) {
    let a = Infinity, b = Infinity;
    for (let r = 0; r < 3; r++) {
      s.viewCache = null; s.mirror = null; let t = performance.now(); s.view(); a = Math.min(a, performance.now() - t);
      s.viewCache = null; t = performance.now(); s.view(); b = Math.min(b, performance.now() - t);
    }
    full.push(a); walk.push(b);
  }
  const local: number[] = [], rem: number[] = [], meta: number[] = [];
  for (let i = 0; i < STEPS; i++) {
    const t = performance.now();
    s.docIdFor(`f${i % (n / 100)}/new ${i}.md`, true);
    const k = s.view().files.length;
    local.push(performance.now() - t);
    if (k !== n + 2 + 2 * i) throw new Error(`local: view has ${k}`);
    remote.import(idx.export({ mode: "update", from: remote.oplogVersion() }));   // the remote peer has our creates (a concurrent tree op re-applies on import: full walk)
    const f = rt.createNode(); f.data.set("name", `remote ${i}.md`); f.data.set("kind", "file"); f.data.set("doc_id", did(1e6 + i, n)); remote.commit();
    const u = remote.export({ mode: "update", from: idx.oplogVersion() });
    const t2 = performance.now();
    idx.import(u);
    const k2 = s.view().files.length;
    rem.push(performance.now() - t2);
    if (k2 !== n + 3 + 2 * i) throw new Error(`remote: view has ${k2}`);
  }
  for (let i = 0; i < STEPS; i++) {
    const id = s.docIdFor(`f${Math.floor(i / 100)}/note ${i}.md`, false);
    const t = performance.now();
    s.nodeOf(id)!.data.set("blob", `k${i}`); idx.commit();
    s.view();
    meta.push(performance.now() - t);
  }
  const rss = process.memoryUsage().rss / 2 ** 20;
  await w.dev[0]!.peer.engine.dispose();
  remote.free();
  return { n, importMs, full, walk, local, rem, meta, rss };
}

const f = (xs: number[]) => [0.5, 0.95, 0.99].map((p) => q(xs, p).toFixed(2).padStart(7)).join(" ");
console.log(`bench:scale, ${STEPS} steps per size; ms p50 p95 p99`);
console.log("notes  | import+view ms | full rebuild (old path)   | cold walk (mirror)        | local create+view         | remote create+view        | meta+view                 | RSS MiB");
let fail = 0;
for (const n of SIZES) {
  const r = await run(n);
  console.log(`${String(n).padStart(6)} | ${r.importMs.toFixed(0).padStart(13)} | ${f(r.full)} | ${f(r.walk)} | ${f(r.local)} | ${f(r.rem)} | ${f(r.meta)} | ${r.rss.toFixed(0)}`);
  // pass: a create or meta change never pays a full rebuild (p95 of each below a quarter of the full rebuild's p50)
  const bar = q(r.full, 0.5) / 4;
  for (const [k, xs] of [["local create", r.local], ["remote create", r.rem], ["meta", r.meta]] as const) if (n >= 5000 && q(xs, 0.95) > bar) { fail++; console.log(`FAIL ${n}: ${k} p95 ${q(xs, 0.95).toFixed(2)} ms > ${bar.toFixed(2)} ms`); }
}
console.log(fail ? `bench:scale FAIL (${fail})` : "bench:scale PASS: creates and meta changes stay off the full rebuild at 5,000+ notes");
process.exitCode = fail ? 1 : 0;
