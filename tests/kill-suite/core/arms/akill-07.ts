// AKILL-07 core half (UNIFIED-SPEC 6.3, 3.1, 3.2): structured poisoning at the doc layer every writer (disk peer,
// agentEdit, plugin) goes through. Bounded frontmatter, depth cap, canvas coordinate caps, CSV merge invariants
// I-CSV-1..4. The grep, .jsonl and formula-escape halves run in agent-peer (BUILD-4).
import { LoroDoc } from "loro-crdt";
import { ingestText, projectText } from "../../../../packages/core/src/disk/project.js";
import { docMutant } from "../../../../packages/core/src/doc/structured.js";
import type { Mutants } from "../akill-world.js";

type DocMutants = Pick<Mutants, "dense2dLcs" | "noDepthCap">;   // both optional (Partial)
const withMutant = <T,>(m: DocMutants, f: () => T): T => { const keep = { ...docMutant }; Object.assign(docMutant, m); try { return f(); } finally { for (const k of Object.keys(docMutant)) delete (docMutant as Record<string, unknown>)[k]; Object.assign(docMutant, keep); } };
const mem = () => { const u = process.memoryUsage(); return u.heapUsed + u.arrayBuffers; };
const gc = () => (globalThis as { gc?: () => void }).gc?.();

/** 15,000-item frontmatter list; the edit reverses a 3,000-item window (a 9M-cell dense LCS without the bound) */
export function fmLarge(m: DocMutants = {}) {
  return withMutant(m, () => {
    const N = 15_000;
    const items = Array.from({ length: N }, (_, i) => `item-${i}`);
    const text = (xs: string[]) => `---\ntitle: Big\nitems:\n${xs.map((x) => `  - ${x}`).join("\n")}\n---\nbody\n`;
    const doc = new LoroDoc(); doc.setPeerId(11n);
    ingestText(doc, "Big.md", text(items)); doc.commit();
    const edited = [...items.slice(0, 6000), ...items.slice(6000, 9000).reverse(), ...items.slice(9000)];
    gc(); const m0 = mem(); const t0 = performance.now();
    let threw: string | null = null;
    try { ingestText(doc, "Big.md", text(edited)); doc.commit(); } catch (e) { threw = String(e); }
    const ms = performance.now() - t0; const heapMiB = (mem() - m0) / 1048576;
    const out = threw ? "" : projectText(doc, "Big.md");
    return { ms: +ms.toFixed(1), heapMiB: +heapMiB.toFixed(1), threw, roundTrip: out === text(edited) };
  });
}

const deepJson = (d: number) => "[".repeat(d) + "]".repeat(d);
/** 5,000-deep .base and .canvas, non-finite and huge canvas coordinates, over-cap node counts: DRAFT within 10 ms */
export function depthPoison(m: DocMutants = {}) {
  return withMutant(m, () => {
    const cases: Array<[string, string]> = [
      ["deep.canvas", `{"nodes":[{"id":"a","type":"text","x":0,"y":0,"width":10,"height":10,"text":"t","deep":${deepJson(5000)}}],"edges":[]}`],
      ["deep.base", `filters:\n  and: ${deepJson(5000)}\nviews:\n  - type: table\n    name: T\n`],
      ["inf.canvas", `{"nodes":[{"id":"a","type":"text","x":1e999,"y":0,"width":10,"height":10,"text":"t"}],"edges":[]}`],
      ["nan.canvas", `{"nodes":[{"id":"a","type":"text","x":0,"y":-1e999,"width":10,"height":10,"text":"t"}],"edges":[]}`],
      ["far.canvas", `{"nodes":[{"id":"a","type":"text","x":20000000,"y":0,"width":10,"height":10,"text":"t"}],"edges":[]}`],
      ["many.canvas", JSON.stringify({ nodes: Array.from({ length: 5001 }, (_, i) => ({ id: `n${i}`, type: "text", x: i, y: 0, width: 10, height: 10, text: "t" })), edges: [] })],
    ];
    const res: Array<{ path: string; draft: boolean; ms: number; overflow: boolean; err: string | null }> = [];
    for (const [path, body] of cases) {
      const doc = new LoroDoc(); doc.setPeerId(12n);
      const t0 = performance.now(); let draft = false, overflow = false, err: string | null = null;
      try { draft = ingestText(doc, path, body).draft; doc.commit(); projectText(doc, path); } catch (e) { err = String(e).slice(0, 120); overflow = e instanceof RangeError; }
      res.push({ path, draft, ms: +(performance.now() - t0).toFixed(2), overflow, err });
    }
    return res;
  });
}

// ---- CSV: an independent RFC 4180 reader that returns raw field bytes (quotes kept) ----
export function readCsvRaw(t: string, delim = ","): string[][] | null {
  const rows: string[][] = []; let row: string[] = []; let i = 0, start = 0, q = false;
  if (t.endsWith("\n")) t = t.slice(0, t.endsWith("\r\n") ? -2 : -1);
  if (t === "") return [];
  for (; i <= t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') i++; else q = false; } else if (c === undefined) return null; continue; }
    if (c === '"' && i === start) { q = true; continue; }
    if (c === delim) { row.push(t.slice(start, i)); start = i + 1; continue; }
    if (c === "\n" || c === "\r" || c === undefined) { row.push(t.slice(start, i)); rows.push(row); row = []; if (c === "\r" && t[i + 1] === "\n") i++; start = i + 1; }
  }
  return rows;
}

const HEADER = "id,name,amount,note";
const BASE_ROWS = ["b0,Base zero,1,plain", "b1,Base one,2,plain", "b2,Base two,3,plain", "b3,Base three,4,plain", "b4,Base four,5,plain"];
const tricky = (w: number, i: number) => {
  const k = (w * 100 + i) % 6;
  return k === 0 ? `"Smith, ${w}.${i}"` : k === 1 ? `"line one\nline ${w}.${i}"` : k === 2 ? "-42.75" : k === 3 ? "+3.14e2" : k === 4 ? `"say ""hi"" ${w}.${i}"` : `=HYPERLINK("http://x/${w}.${i}")`;
};
/** 10 writers each append 100 rows concurrently to one CSV; plus edit-beats-delete and a same-cell race */
export function csvMerge() {
  const baseText = [HEADER, ...BASE_ROWS].join("\n") + "\n";
  const base = new LoroDoc(); base.setPeerId(100n);
  const r0 = ingestText(base, "t.csv", baseText); base.commit();
  const baseRound = projectText(base, "t.csv");
  const snap = base.export({ mode: "snapshot" });
  const writers: LoroDoc[] = []; const written = new Set<string>();
  for (const f of readCsvRaw(baseText)!.flat()) written.add(f);
  for (let w = 0; w < 10; w++) {
    const d = LoroDoc.fromSnapshot(snap); d.setPeerId(BigInt(200 + w));
    const rows = Array.from({ length: 100 }, (_, i) => { const f = [`w${w}r${i}`, `Writer ${w} row ${i}`, String(w * 1000 + i), tricky(w, i)]; f.forEach((x) => written.add(x)); return f.join(","); });
    let text = [HEADER, ...BASE_ROWS, ...rows].join("\n") + "\n";
    if (w === 0) text = text.replace("b2,Base two,3,plain\n", "");                    // writer 0 deletes b2
    if (w === 1) { text = text.replace("b2,Base two,3,plain", "b2,Base two,3,edited by w1"); written.add("edited by w1"); }   // writer 1 edits b2
    if (w === 2) { text = text.replace("b4,Base four,5,plain", "b4,Base four,5,race w2"); written.add("race w2"); }
    if (w === 3) { text = text.replace("b4,Base four,5,plain", "b4,Base four,5,race w3"); written.add("race w3"); }
    ingestText(d, "t.csv", text); d.commit();
    writers.push(d);
  }
  const ups = writers.map((d) => d.export({ mode: "update", from: base.oplogVersion() }));
  const m1 = LoroDoc.fromSnapshot(snap); m1.setPeerId(300n); for (const u of ups) m1.import(u);
  const m2 = LoroDoc.fromSnapshot(snap); m2.setPeerId(301n); for (const u of [...ups].reverse()) m2.import(u);
  const out = projectText(m1, "t.csv"), out2 = projectText(m2, "t.csv");
  const rows = readCsvRaw(out);
  const recs = rows ? rows.slice(1) : [];
  const ids = recs.map((r) => r[0]);
  const shifted = recs.filter((r) => r.length !== 4 || (/^w\d+r\d+$/.test(r[0]!) && r[1] !== `Writer ${r[0]!.slice(1).split("r")[0]} row ${r[0]!.split("r")[1]}`)).length;
  const alien = (rows ?? []).flat().filter((f) => f !== "" && !written.has(f)).length;
  const written1000 = Array.from({ length: 10 }, (_, w) => Array.from({ length: 100 }, (_, i) => `w${w}r${i}`)).flat();
  const b2 = recs.find((r) => r[0] === "b2"), b4 = recs.find((r) => r[0] === "b4");
  // I-CSV-3: a raw formula cell (below agent-peer, no escape) projects byte-exact
  const formula = recs.find((r) => r[0] === "w0r5")?.[3];
  return {
    kindCsv: !r0.draft && baseRound === baseText, parses: rows !== null, header: rows?.[0]?.join(",") === HEADER,
    records: recs.length, dropped: written1000.filter((x) => !ids.includes(x)).length, shifted, alien, orderFree: out === out2,
    editBeatsDelete: b2?.[3] === "edited by w1", sameCell: b4 ? ["race w2", "race w3"].includes(b4[3]!) : false,
    formulaExact: formula === `=HYPERLINK("http://x/0.5")`,
  };
}

/** depthPoison in a child process; `crashed` when the process or its WASM instance died */
export async function depthPoisonIsolated(m: DocMutants = {}): Promise<{ cases: ReturnType<typeof depthPoison> | null; crashed: string | null }> {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./akill-07-child.mjs", import.meta.url)), JSON.stringify(m)], { encoding: "utf8", timeout: 60000 });
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) return { cases: null, crashed: `exit ${r.status} ${r.signal ?? ""} ${(r.stderr ?? "").slice(0, 200)}` };
  const v = JSON.parse(line.slice(7)) as ReturnType<typeof depthPoison> | { crashed: string };
  return Array.isArray(v) ? { cases: v, crashed: null } : { cases: null, crashed: v.crashed };
}

/** I-REC-1 (`records` kind, 3.1): 10 writers append 100 JSON lines each onto 5 base lines, writer 0 deletes base line 2
 *  while writer 1 rewrites it, writers 2 and 3 rewrite base line 4 differently. Every projected line must be byte-equal
 *  to a written line (never split or merged), each writer's appends one contiguous run, CRLF and the final newline kept,
 *  and both import orders converge. */
export function jsonlMerge() {
  const EOL = "\r\n";
  const baseLines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ base: i, text: `base line ${i}` }));
  const baseText = baseLines.join(EOL) + EOL;
  const base = new LoroDoc(); base.setPeerId(100n);
  ingestText(base, "log/events.jsonl", baseText); base.commit();
  const snap = base.export({ mode: "snapshot" });
  const written = new Set(baseLines);
  const runs: string[][] = [];
  const writers: LoroDoc[] = [];
  for (let w = 0; w < 10; w++) {
    const d = LoroDoc.fromSnapshot(snap); d.setPeerId(BigInt(200 + w));
    const mine = Array.from({ length: 100 }, (_, i) => JSON.stringify({ w, i, text: `writer ${w} event ${i}, "quoted", é` }));
    mine.forEach((l) => written.add(l)); runs.push(mine);
    let lines = [...baseLines, ...mine];
    if (w === 0) lines = lines.filter((l) => l !== baseLines[2]);
    const sub = (i: number, s: string) => { const l = JSON.stringify({ base: i, text: s }); written.add(l); lines = lines.map((x) => (x === baseLines[i] ? l : x)); };
    if (w === 1) sub(2, "rewritten by w1");
    if (w === 2) sub(4, "race w2 wins?");
    if (w === 3) sub(4, "no, race w3");
    ingestText(d, "log/events.jsonl", lines.join(EOL) + EOL); d.commit();
    writers.push(d);
  }
  const ups = writers.map((d) => d.export({ mode: "update", from: base.oplogVersion() }));
  const m1 = LoroDoc.fromSnapshot(snap); m1.setPeerId(300n); for (const u of ups) m1.import(u);
  const m2 = LoroDoc.fromSnapshot(snap); m2.setPeerId(301n); for (const u of [...ups].reverse()) m2.import(u);
  const out = projectText(m1, "log/events.jsonl"), out2 = projectText(m2, "log/events.jsonl");
  const lines = out.endsWith(EOL) ? out.slice(0, -EOL.length).split(EOL) : out.split(EOL);
  const alien = lines.filter((l) => !written.has(l)).length;
  const contiguous = runs.every((r) => { const at = lines.indexOf(r[0]!); return at >= 0 && r.every((l, j) => lines[at + j] === l); });
  return {
    kind: m1.getMap("meta").get("kind"), converged: out === out2, crlf: out.endsWith(EOL) && !/[^\r]\n/.test(out),
    alien, contiguous, appended: runs.flat().filter((l) => lines.includes(l)).length,
    w1Kept: lines.includes(JSON.stringify({ base: 2, text: "rewritten by w1" })),
    race: [JSON.stringify({ base: 4, text: "race w2 wins?" }), JSON.stringify({ base: 4, text: "no, race w3" })].filter((l) => lines.includes(l)).length,
  };
}
