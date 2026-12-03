// Rollback per agent (UNIFIED-SPEC 3.7, AINV-10): compensating ops for the spans S of one cap in one doc. History is
// never excised; the ops land on a derived executor peer whose inputs ride in the commit message (PB re-hash).
//   text "body": every surviving char inserted by S is deleted; every char S deleted (and S did not insert) is
//     reinserted at its tombstone position, with new ids
//   map "fm": a key S wrote goes back to its entry before S when its current entry is still S's (written as the LoroMap
//     containers ingestFm keeps, so the projection shows it)
//   other kinds (CSV, records, Canvas, Base, JSON): the lines S changed in the kind's projection go back when they
//     still read as S left them, ingested through the kind (rows, lines, nodes)
//   tree "tree" (index doc): a node S moved goes back to its parent before S when it still sits where S put it, and a
//     node S created goes to the trash
import { Cursor, LoroDoc, LoroMap, type TreeID } from "loro-crdt";
import { A, cat } from "../util/bytes.js";
import { ingestFm, parseFm, projectFm, splitFm, type FmParsed } from "./fm.js";
import { ingestText, projectText } from "../disk/project.js";
import { forkHead, scratchDoc, scratchScope } from "./scratch.js";
import { vvOf } from "./vv.js";

type Fr = Array<{ peer: `${number}`; counter: number }>;
export interface RollbackSpan { peer: string; from: number; to: number }
export interface DocRollback { update: Uint8Array | null; restored: number; removed: number; untrashed: number;
  /** S-deleted text runs with no restore position, and projection hunks no longer as S left them: not rolled back */
  orphans: Array<{ peer: string; counter: number; len: number } | { hunk: string }>;
  /** changes by other peers that depend on S (taint is not tracked: these stay) */
  tainted: Array<{ peer: string; counter: number }> }
/** body-text kinds keep the char-id restore; the others roll back through their projection */
const bodyKind = (doc: LoroDoc, path: string | null) => { const k = doc.getMap("meta").get("kind"); if (k !== undefined) return k === "md" || k === "text"; return !path || !/\.(csv|tsv|jsonl|ndjson|log|canvas|base|json|ya?ml)$/i.test(path); };

function fmOf(doc: LoroDoc): FmParsed | null {
  const t = projectFm(doc); if (!t) return null;
  const sp = splitFm(t); if (!sp.fm) return null;
  const p = parseFm(sp.fm.open, sp.fm.block, sp.fm.close); return p === "invalid" ? null : p;
}
/** three-way per frontmatter key: back to `f0` where the current entry still equals `f1` */
function rollbackFm(fork: LoroDoc, f0: FmParsed | null, f1: FmParsed | null): void {
  const fc = fmOf(fork);
  const ent = (p: FmParsed | null, k: string) => p?.entries.find((e) => e.key === k);
  const keys = new Set([...(f0?.entries ?? []), ...(f1?.entries ?? [])].map((e) => e.key));
  const out: FmParsed = fc ? { ...fc, entries: [...fc.entries] } : f0 ? { ...f0, entries: [] } : { open: "---\n", close: "---\n", entries: [], trail: "" };
  let changed = false;
  for (const k of keys) {
    const e0 = ent(f0, k), e1 = ent(f1, k), ec = ent(fc, k);
    if (JSON.stringify(e0) === JSON.stringify(e1) || JSON.stringify(ec) !== JSON.stringify(e1)) continue;
    const i = out.entries.findIndex((e) => e.key === k);
    if (!e0) { if (i >= 0) out.entries.splice(i, 1); }
    else if (i >= 0) out.entries[i] = e0;
    else out.entries.splice(Math.min(f0!.entries.findIndex((e) => e.key === k), out.entries.length), 0, e0);
    changed = true;
  }
  if (changed) ingestFm(fork, !out.entries.length && out.opaque === undefined && !f0 ? null : out);
}
/** the line hunk that turns `p1` into `p0` (common prefix and suffix kept; S is rolled back one Loro change at a time,
 *  so one hunk per change), applied to `pc` where its lines and one line of context on each side still read as in
 *  `p1` at exactly one place; returns the text and the hunks missed */
function reverseLines(p1: string, p0: string, pc: string): { text: string; missed: number } {
  if (pc === p1) return { text: p0, missed: 0 };
  const L = (t: string) => t.match(/[^\n]*\n|[^\n]+/g) ?? [""];
  const a = L(p1), b = L(p0), c = L(pc);
  let pre = 0; while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0; while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ctxB = a.slice(Math.max(0, pre - 1), pre), gone = a.slice(pre, a.length - suf), ctxA = a.slice(a.length - suf, a.length - suf + 1), ins = b.slice(pre, b.length - suf);
  const pat = [...ctxB, ...gone, ...ctxA];
  let hit = -1, n = 0;
  for (let i = 0; i + pat.length <= c.length; i++) if (pat.every((l, j) => c[i + j] === l)) { hit = i; n++; }
  if (n !== 1) return { text: pc, missed: 1 };
  c.splice(hit + ctxB.length, gone.length, ...ins);
  return { text: c.join(""), missed: 0 };
}


const varint = (v: bigint): Uint8Array => { const out: number[] = []; do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Uint8Array.of(...out); };
/** Offset of char id (peer, counter) of "body" in `doc`: its position, or its tombstone position when deleted. */
function offsetOfId(doc: LoroDoc, peer: bigint, counter: number): number | undefined {
  let c: Cursor | undefined;
  try {
    const zz = (counter << 1) ^ (counter >> 31);
    c = Cursor.decode(cat(Uint8Array.of(1), varint(peer), varint(BigInt(zz >>> 0)), Uint8Array.of(0, 4), A("body"), Uint8Array.of(0, 1, 0)));
    const r = doc.getCursorPos(c);
    return r && typeof r.offset === "number" ? r.offset : undefined;
  } catch { return undefined; } finally { c?.free(); }
}
/** id key of every char of "body", in order */
function charIds(doc: LoroDoc): string[] {
  const t = doc.getText("body"), n = t.length, out: string[] = new Array<string>(n);
  for (let i = 0; i < n; i++) { const c = t.getCursor(i, 0); const p = c?.pos(); out[i] = p ? `${p.counter}@${p.peer}` : ""; c?.free(); }
  return out;
}
const inS = (S: RollbackSpan[], key: string) => { const [c, p] = key.split("@"); const k = Number(c); return S.some((s) => s.peer === p && k >= s.from && k < s.to); };

/** the Loro changes inside the spans: (deps, last id) of each */
function changesOf(doc: LoroDoc, S: RollbackSpan[]): Array<{ deps: Fr; last: Fr }> {
  const out: Array<{ deps: Fr; last: Fr }> = [];
  for (const s of S) {
    let c = s.from;
    while (c < s.to) {
      const ch = doc.getChangeAt({ peer: s.peer as `${number}`, counter: c }); if (!ch) break;
      const end = ch.counter + ch.length;
      out.push({ deps: ch.deps, last: [{ peer: s.peer as `${number}`, counter: end - 1 }] });
      c = end;
    }
  }
  return out;
}

export function rollbackDoc(doc: LoroDoc, S: RollbackSpan[], executor: () => { peer: bigint; message: string }, path: string | null = null): DocRollback {
  return scratchScope(() => rollbackIn(doc, S, executor, path));   // forks and their handles freed (doc/scratch.ts)
}
function rollbackIn(doc: LoroDoc, S: RollbackSpan[], executor: () => { peer: bigint; message: string }, path: string | null): DocRollback {
  const res: DocRollback = { update: null, restored: 0, removed: 0, untrashed: 0, orphans: [], tainted: [] };
  const changes = changesOf(doc, S);
  if (!changes.length) return res;
  res.tainted = taintOf(doc, S);
  const body = bodyKind(doc, path);
  const ex = executor();
  const fork = scratchDoc(forkHead(doc)); fork.setPeerId(ex.peer);
  try {
    // ---- text: reinsert what S deleted, at the tombstone, then delete what S inserted that survives ----
    // C40: newest change first, so a key, hunk or node S changed twice goes back past every S state; the text runs
    // keep oldest-first order for their reinsertion below
    const perChange: Array<Array<{ peer: bigint; counter: number; text: string }>> = changes.map(() => []);
    for (let ci = changes.length - 1; ci >= 0; ci--) {
      const ch = changes[ci], runs = perChange[ci];
      const before = scratchDoc(doc.forkAt(ch.deps)), after = scratchDoc(doc.forkAt(ch.last));
      try {
        if (body) {
          const ids0 = charIds(before), ids1 = new Set(charIds(after)), t0 = before.getText("body").toString();
          let run: { peer: bigint; counter: number; text: string } | null = null;
          for (let i = 0; i < ids0.length; i++) {
            const k = ids0[i], gone = k !== "" && !ids1.has(k) && !inS(S, k);
            if (gone) { if (!run) { const [c, p] = k.split("@"); run = { peer: BigInt(p), counter: Number(c), text: "" }; } run.text += t0[i]; }
            else if (run) { runs.push(run); run = null; }
          }
          if (run) runs.push(run);
          // frontmatter: entries S wrote, back as LoroMap containers
          const f0 = fmOf(before), f1 = fmOf(after);
          if (JSON.stringify(f0) !== JSON.stringify(f1)) rollbackFm(fork, f0, f1);
        } else if (path) {
          const p0 = projectText(before, path), p1 = projectText(after, path);
          if (p0 !== p1) {
            const r = reverseLines(p1, p0, projectText(fork, path));
            for (let i = 0; i < r.missed; i++) res.orphans.push({ hunk: path });
            if (!ingestText(fork, path, r.text).draft) res.restored++;
          }
        }
        // tree: nodes S moved or created
        rollbackTree(before, after, fork, res);
      } finally { before.free(); after.free(); }
    }
    const runs = perChange.flat();
    const t = fork.getText("body");
    for (const r of runs) {
      const at = offsetOfId(fork, r.peer, r.counter); if (at === undefined) { res.orphans.push({ peer: String(r.peer), counter: r.counter, len: r.text.length }); continue; }
      t.insert(Math.min(at, t.length), r.text); res.restored++;
    }
    const ids = body ? charIds(fork) : [];
    for (let i = ids.length - 1; i >= 0;) {
      if (!ids[i] || !inS(S, ids[i])) { i--; continue; }
      let j = i; while (j > 0 && ids[j - 1] && inS(S, ids[j - 1])) j--;
      t.delete(j, i - j + 1); res.removed++; i = j - 1;
    }
    fork.commit({ message: ex.message });
    const vv = doc.oplogVersion();
    const u = fork.export({ mode: "update", from: vv });
    const own = vvOf(fork).get(String(ex.peer)) ?? 0;
    res.update = own > ((vv.toJSON() as Map<string, number>).get(String(ex.peer)) ?? 0) ? u : null;
  } finally { fork.free(); }
  return res;
}

/** changes outside S whose deps point into S */
function taintOf(doc: LoroDoc, S: RollbackSpan[]): Array<{ peer: string; counter: number }> {
  const out: Array<{ peer: string; counter: number }> = [];
  const all = doc.getAllChanges() as Map<string, Array<{ peer: string; counter: number; deps: Array<{ peer: string; counter: number }> }>>;
  for (const [peer, list] of all) for (const ch of list) {
    if (S.some((s) => s.peer === peer && ch.counter >= s.from && ch.counter < s.to)) continue;
    if (ch.deps.some((d) => inS(S, `${d.counter}@${d.peer}`))) out.push({ peer, counter: ch.counter });
  }
  return out;
}

function rollbackTree(before: LoroDoc, after: LoroDoc, fork: LoroDoc, res: DocRollback) {
  const t0 = before.getTree("tree"), t1 = after.getTree("tree"), tf = fork.getTree("tree");
  const parentOf = (tr: ReturnType<LoroDoc["getTree"]>, id: TreeID): string | null | undefined => { const n = tr.getNodeByID(id); if (!n || n.isDeleted?.()) return undefined; return n.parent()?.id ?? null; };
  const nameOf = (tr: ReturnType<LoroDoc["getTree"]>, id: TreeID) => tr.getNodeByID(id)?.data.get("name");
  const trash = () => { let n = tf.roots().find((r) => r.data.get("kind") === "trash"); if (!n) { n = tf.createNode(); n.data.set("name", "\u0000trash"); n.data.set("kind", "trash"); } return n; };
  for (const n1 of t1.getNodes({ withDeleted: false })) {
    const id = n1.id, p1 = parentOf(t1, id), p0 = t0.has(id) ? parentOf(t0, id) : undefined, pf = tf.has(id) ? parentOf(tf, id) : undefined;
    if (p0 === undefined && pf !== undefined && n1.data.get("kind") === "file") {     // created by S: to the trash
      try { tf.move(id, trash().id); res.untrashed++; } catch { /* moved away since: left */ }
      continue;
    }
    if (p0 === undefined || p0 === p1) { const nm0 = nameOf(t0, id), nm1 = nameOf(t1, id); if (nm0 !== undefined && nm0 !== nm1 && nameOf(tf, id) === nm1) tf.getNodeByID(id)?.data.set("name", nm0 as string); continue; }
    if (pf !== p1) continue;                                                         // moved again since S: left
    try { tf.move(id, (p0 ?? undefined) as TreeID | undefined); const nd = tf.getNodeByID(id); const nm0 = nameOf(t0, id); if (nd && typeof nm0 === "string") nd.data.set("name", nm0); if (nd?.data.get("trashed_from") !== undefined) nd.data.delete("trashed_from"); res.untrashed++; } catch { /* cycle or gone: left */ }
  }
}
void LoroMap;
