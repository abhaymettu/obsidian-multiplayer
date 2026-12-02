// KILL-05 (04 section 3, SPEC 12 FM-10 row; SPEC 4.3 items 3-4, ADR-02, ADR-03, ADR-04): 2,500-note folder and a
// 50,000-edit note on a mobile engine in a real node:worker_threads Worker.
// - Lazy mount: cold-mounting 2,500 files hydrates 0 doc bodies; the Worker's JS heap grows <= 4 MiB.
// - WASM ceiling: Loro's memory.buffer.byteLength, read at every import, eviction and 1,000 commits, never passes
//   32 MiB; after compaction and a recycle it is <= 8 MiB; opening and editing 25 notes keeps hydrated docs <= 3.
// - Wire: the compacted encrypted snapshot of the 10 KB note is <= 256 KiB (ADR-03 as raised by the driver 2026-11-30 01:45 from 128 KiB: Loro 1.19.1 full snapshot measured 139 KiB, sealed 140 KiB); no shallow snapshot (ADR-02).
// Null arm: the hydration cap off (-1) hydrates every doc at mount.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LoroDoc } from "loro-crdt";
import * as C from "../../../packages/core/src/crypto/index.js";
import { createWorkerEngine } from "@obsidian-mp/core/worker";
import type { BoundDoc, ShareHandle } from "@obsidian-mp/core";
import { FakeClock, RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, MemEditor, cryptoRng, nodeWorkerSpawner } from "../harness/index.js";

const MiB = 1024 * 1024;
const N_FILES = Number(process.env.K05_N ?? 2500), FILE_BYTES = 6000, HEAVY_EDITS = 50_000, META_ENTRIES = 5000, HEAVY_FINAL = 10 * 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(25); } return false; }
const type = (ed: MemEditor, b: BoundDoc, from: number, to: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(to); b.local([{ from, to, insert }]); };
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const WORDS = "the of and a to in is you that it he was for on are as with his they at be this have from or one had by word but not what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part".split(" ");
const prose = (r: () => number, n: number) => { let s = ""; while (s.length < n) s += WORDS[Math.floor(r() * WORDS.length)] + (r() < 0.08 ? ".\n\n" : " "); return s.slice(0, n); };
type Internal = { docs: { ensure(id: Uint8Array): Promise<void>; get(id: Uint8Array): LoroDoc; pin(id: Uint8Array): void }; docIdFor(p: string, c: boolean): Uint8Array; room: { commitCheckpoint(): Promise<boolean>; keys(e: number): C.EpochKeys; curEpoch: number; coversSeq: bigint; head: { seq: bigint }; o: { roomId: Uint8Array } } };
const inner = (s: ShareHandle) => s as unknown as Internal;

/** 50,000 edits on the note: typing bursts, word and paragraph deletes, 5,000 metadata entries set then deleted. */
function heavyHistory(doc: LoroDoc, r: () => number) {
  const t = doc.getText("body"), fm = doc.getMap("fm");
  let edits = 0;
  const textEdits = HEAVY_EDITS - 2 * META_ENTRIES;
  while (edits < textEdits) {
    const len = t.length;
    if (len > HEAVY_FINAL + 600 && r() < 0.5) { const n = 200 + Math.floor(r() * 400); t.delete(Math.floor(r() * (len - n)), n); edits++; }   // paragraph delete
    else if (len > 50 && r() < 0.15) { const n = 1 + Math.floor(r() * 12); t.delete(Math.floor(r() * (len - n)), n); edits++; }               // word delete
    else { let at = Math.floor(r() * (len + 1)); const burst = prose(r, 10 + Math.floor(r() * 70)); for (const ch of burst) { if (edits >= textEdits) break; t.insert(at++, ch); edits++; } }
    doc.commit();
  }
  for (let i = 0; i < META_ENTRIES; i += 50) { for (let j = i; j < i + 50; j++) fm.set(`k${j}`, `value-${j}`); doc.commit(); for (let j = i; j < i + 50; j++) fm.delete(`k${j}`); doc.commit(); edits += 100; }
  if (t.length > HEAVY_FINAL) { t.delete(HEAVY_FINAL, t.length - HEAVY_FINAL); doc.commit(); }
  return edits;
}

function srcFiles(dir: string): string[] { return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? srcFiles(p) : p.endsWith(".ts") ? [p] : []; }); }

describe("KILL-05 mobile memory ceiling (core)", () => {
  it("2,500-note folder + 50,000-edit note on a mobile Worker: lazy mount, WASM <= 32 MiB, <= 8 MiB after recycle, <= 3 hydrated, compacted note <= 256 KiB", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 501, { name: "Alice", random: cryptoRng, platform: "desktop" });
    const w = nodeWorkerSpawner({ bundled: true });            // the shipped shape: one bundled script, no TS loader
    const bob = createWorkerEngine({ spawn: w.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "mobile", relayUrl: "ws://relay", deviceName: "Bob" });
    const w2 = nodeWorkerSpawner();
    const carol = createWorkerEngine({ spawn: w2.spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: cryptoRng, platform: "mobile", relayUrl: "ws://relay", deviceName: "Carol", hydrationCap: -1 });
    const log: Record<string, unknown> = {};
    const bobAlerts: string[] = [];
    bob.on("alert", (e) => { if (e.type === "alert") { bobAlerts.push(e.alert.code); if (bobAlerts.length <= 5) console.log("bob alert", e.alert.code, e.alert.detail); } });
    const memMax: number[] = [];
    try {
      // ---- setup: Alice's folder, 2,500 notes (15 MB) and HeavyLog.md with 50,000 edits ----
      const r = rng(5);
      const t0 = Date.now();
      const sa = await a.engine.createShare("v/big", "folder");
      let total = 0;
      for (let i = 0; i < N_FILES; i++) { const txt = prose(r, FILE_BYTES); total += txt.length; await sa.agentEdit(`v/big/n${String(i).padStart(4, "0")}.md`, [], { newText: txt }, "direct"); if (i % 500 === 499) console.log("setup", i + 1, Date.now() - t0, "ms"); }
      const heavyPath = "v/big/HeavyLog.md";
      await sa.agentEdit(heavyPath, [], { newText: "" }, "direct");
      const heavyId = inner(sa).docIdFor(heavyPath, false);
      await inner(sa).docs.ensure(heavyId); inner(sa).docs.pin(heavyId);
      const hdoc = inner(sa).docs.get(heavyId);
      const edits = heavyHistory(hdoc, r);
      expect(edits).toBe(HEAVY_EDITS);
      const heavyText = hdoc.getText("body").toString();
      expect(heavyText.length).toBe(HEAVY_FINAL);
      expect(total).toBeGreaterThanOrEqual(N_FILES * FILE_BYTES);
      log.setupMs = Date.now() - t0;

      // a tiny note share starts Bob's Worker so the heap baseline has Loro and the engine loaded
      const tiny = await a.engine.createShare("n/tiny.md", "note");
      await tiny.agentEdit("n/tiny.md", [], { newText: "tiny" }, "direct");
      await bob.mountShare(await tiny.makeLink(3), "m/tiny.md");
      await sleep(1500);
      const heap0 = await w.heap(); const spaces0 = w.spaces();
      const snapDir = process.env.K05_SNAP;                       // diagnosis: heap snapshots before and after the mount
      if (snapDir) await w.snapshot(join(snapDir, "k05-heap0.heapsnapshot"));

      const T0 = Date.now(); const phaseS: Record<string, number> = {}; log.phaseS = phaseS; const ph = (k: string) => { phaseS[k] = Math.round((Date.now() - T0) / 1000); console.log("phase", k, Date.now() - T0, "ms"); };
      // ---- fault 1: cold-mount the 2,500-file folder in mobile mode ----
      const t1 = Date.now();
      const sb = await bob.mountShare(await sa.makeLink(3), "m/big");
      let lastLog = 0;
      expect(await until(() => { if (Date.now() - lastLog > 5000) { lastLog = Date.now(); console.log("mount", Date.now() - t1, "ms files", sb.files().length, sb.state); } return sb.files().length === N_FILES + 1 && sb.state === "live"; }, 180000)).toBe(true);
      await sleep(2500);                                          // persist debounce: pending updates spill to StorePort
      const s1 = (await bob.stats())!;
      const heap1 = await w.heap(); const spaces1 = w.spaces();
      if (snapDir) await w.snapshot(join(snapDir, "k05-heap1.heapsnapshot"));
      log.mountMs = Date.now() - t1;
      log.mount = { hydrated: s1.docs!.hot, cold: s1.docs!.cold, hydrations: s1.docs!.hydrations, heapDeltaMiB: +((heap1 - heap0) / MiB).toFixed(2), heldKiB: Math.round(s1.docs!.heldBytes / 1024), wasmMiB: +((s1.mem ?? 0) / MiB).toFixed(2), wasmMaxMiB: +(s1.memMax / MiB).toFixed(2), spaceDeltaKiB: Object.fromEntries(Object.keys(spaces1).map((k) => [k, Math.round(((spaces1[k] ?? 0) - (spaces0[k] ?? 0)) / 1024)]).filter(([, v]) => v !== 0)) };
      memMax.push(s1.memMax);
      if (snapDir) writeFileSync(join(snapDir, "mount.json"), JSON.stringify(log.mount));
      expect(s1.docs!.hot).toBe(0);                               // 0 doc bodies hydrated (the tiny share's note is cold too)
      expect(s1.docs!.hydrations).toBe(0);
      expect(heap1 - heap0).toBeLessThanOrEqual(4 * MiB);

      ph("mounted");
      // ---- fault 2: open HeavyLog, 500 live remote ops, compaction, recycle ----
      const eb = new MemEditor(new Uint8Array(16));
      const bh = await sb.bind("m/big/HeavyLog.md", eb);
      expect(await until(() => eb.text() === heavyText, 60000)).toBe(true);
      const ea = new MemEditor(new Uint8Array(16));
      const ba = await sa.bind(heavyPath, ea);
      for (let i = 0; i < 500; i++) { const at = Math.floor(r() * (ea.text().length + 1)); type(ea, ba, at, at, WORDS[i % WORDS.length]! + " "); if (i % 50 === 49) await sleep(5); }
      expect(await until(() => eb.text() === ea.text(), 60000)).toBe(true);
      const s2 = (await bob.stats())!; memMax.push(s2.memMax);
      log.heavy = { warmMs: +s2.warmMs.toFixed(1), impMaxMs: +s2.impMaxMs.toFixed(1) };   // SPEC 4.3 item 5 margin under 300 ms
      ph("heavy-synced");
      const room = inner(sa).room;
      const ckpt = await room.commitCheckpoint();
      await sleep(500);
      // the compacted encrypted snapshot of the note: full snapshot (ADR-02) sealed as a checkpoint blob (5.11)
      const snap = hdoc.export({ mode: "snapshot" });
      const sealed = C.sealCheckpointBlob(room.keys(room.curEpoch), room.o.roomId, new Uint8Array(16).fill(7), C.encodeBundle([[heavyId, snap]]), new Uint8Array(24).fill(9));
      // the election may already have committed one (500 ops pass COMPACT_SEQS): what matters is that one is active
      expect(await until(() => room.coversSeq > 0n, 30000), `no active checkpoint (commitCheckpoint ${ckpt})`).toBe(true);
      log.compact = { checkpointCommitted: ckpt, coversSeq: Number(room.coversSeq), headSeq: Number(room.head.seq), snapshotKiB: +(snap.length / 1024).toFixed(1), sealedKiB: +(sealed.length / 1024).toFixed(1) };
      expect(sealed.length, "ADR-03 wire bound").toBeLessThanOrEqual(256 * 1024);
      ph("compacted");
      const gen0 = w.spawned();
      await bob.recycle();
      expect(w.spawned()).toBe(gen0 + 1);
      expect(await until(() => eb.text() === ea.text(), 30000)).toBe(true);   // the bound view came back on the new Worker
      await sleep(500);
      const s3 = (await bob.stats())!;
      log.afterRecycle = { wasmMiB: +((s3.mem ?? 0) / MiB).toFixed(2), hydrated: s3.docs!.hot, wasmMaxBeforeMiB: +(Math.max(...memMax) / MiB).toFixed(2) };
      memMax.push(s3.memMax);
      expect(s3.mem!).toBeLessThanOrEqual(8 * MiB);

      ph("recycled");
      // ---- open and edit 25 other notes in turn, HeavyLog still bound ----
      let maxHot = 0;
      for (let i = 0; i < 25; i++) {
        const p = `m/big/n${String((i * 97) % N_FILES).padStart(4, "0")}.md`;
        const ed = new MemEditor(new Uint8Array(16));
        const b = await sb.bind(p, ed);
        expect(await until(() => ed.text().length === FILE_BYTES, 20000), `note ${p}: ${ed.text().length} of ${FILE_BYTES} chars, alerts ${JSON.stringify(bobAlerts)}`).toBe(true);
        type(ed, b, 0, 0, `bob ${i} `);
        await sleep(30);
        b.unbind();
        const st = (await bob.stats())!; maxHot = Math.max(maxHot, st.docs!.hot, st.docs!.maxHot); memMax.push(st.memMax);
      }
      const want = (await sa.read(`v/big/n${String((24 * 97) % N_FILES).padStart(4, "0")}.md`)).text;
      expect(await until(async () => (await sa.read(`v/big/n${String((24 * 97) % N_FILES).padStart(4, "0")}.md`)).text.startsWith("bob 24 "), 20000)).toBe(true);
      void want;
      const s4 = (await bob.stats())!; memMax.push(s4.memMax);
      log.open25 = { maxHydrated: maxHot, evictions: s4.docs!.evictions, wasmMiB: +((s4.mem ?? 0) / MiB).toFixed(2) };
      log.wasmMaxMiB = +(Math.max(...memMax) / MiB).toFixed(2);
      expect(maxHot).toBeLessThanOrEqual(3);
      expect(Math.max(...memMax)).toBeLessThanOrEqual(32 * MiB);
      bh.unbind();

      ph("open25");
      // ---- ADR-02: production code never makes a shallow snapshot ----
      const shallow = srcFiles(join(__dirname, "../../../packages/core/src")).filter((f) => /shallow-snapshot/.test(readFileSync(f, "utf8")));
      expect(shallow).toEqual([]);

      // ---- null arm: the same mount with the hydration cap off loads every doc ----
      const sc = await carol.mountShare(await sa.makeLink(3), "c/big");
      // without the cap every doc loads: either > 3 hydrated, or the mobile WASM budget forces a recycle (at N = 2,500 the
      // Worker recycles before the mount goes live); both show the property failing
      let nullHot = 0;
      expect(await until(async () => { if (w2.spawned() > 1) return true; const h = (await Promise.race([carol.stats().catch(() => null), sleep(5000).then(() => null)]))?.docs?.hot ?? 0; nullHot = Math.max(nullHot, h); return nullHot > 3; }, 120000), `null arm: ${sc.files().length} files, ${sc.state}`).toBe(true);
      ph("null-arm");
      // a cap-off Worker that recycled is busy loading every doc again (and recycles again): its stats call can wait
      // behind that work for minutes, so it is read with a bound and the recycle count stands on its own
      const sn = await Promise.race([carol.stats().catch(() => null), sleep(5000).then(() => null)]);
      log.nullArm = { hydratedSeen: nullHot, hydrated: sn?.docs?.hot ?? null, wasmMiB: sn ? +((sn.mem ?? 0) / MiB).toFixed(2) : null, wasmMaxMiB: sn ? +(sn.memMax / MiB).toFixed(2) : null, recycles: w2.spawned() - 1 };
      expect(Math.max(nullHot, sn?.docs?.hot ?? 0) > 3 || w2.spawned() > 1).toBe(true);
    } finally {
      console.log("KILL-05", JSON.stringify(log));
      await bob.dispose().catch(() => undefined); await carol.dispose().catch(() => undefined); await a.engine.dispose().catch(() => undefined);
      for (const t of [...w.threads, ...w2.threads]) await t.terminate();
    }
  }, Number(process.env.K05_TIMEOUT_MS ?? 600_000));
});
