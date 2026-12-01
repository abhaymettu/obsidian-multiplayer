// Scratch import (UNIFIED-SPEC 2.4, 2.5.1): import an entry into a fork of the accepted state, read every change it
// adds (peer, counter range, commit message), discard the fork. The accepted doc is never touched, so an import rule
// can reject the entry before it commits.
import { LoroDoc, decodeImportBlobMeta } from "loro-crdt";
import { forkHead, scratchDoc, scratchScope } from "./scratch.js";

export interface Span { peer: bigint; counter: number; len: number; message?: string }
export interface Scratch {
  /** every span the entry advances, from the blob header (stateless: needs no accepted state) */
  spans: Array<{ peer: bigint; from: number; to: number }>;
  /** the changes inside those spans, read from the fork; `null` when the fork left the entry pending (deps missing) */
  changes: Span[] | null;
  /** the blob failed to decode (header or body): the decoder's quarantine owns it, not an import rule */
  error?: boolean;
}

/** The spans an update advances, from its header alone: per peer [start, end) of the partial version vectors. */
export function headerSpans(update: Uint8Array): Array<{ peer: bigint; from: number; to: number }> {
  return metaSpans(decodeImportBlobMeta(update, false));
}

/** headerSpans of an already decoded header (the room decodes each remote entry's header once) */
export function metaSpans(m: ReturnType<typeof decodeImportBlobMeta>): Array<{ peer: bigint; from: number; to: number }> {
  const st = m.partialStartVersionVector.toJSON() as Map<string, number>, en = m.partialEndVersionVector.toJSON() as Map<string, number>;
  const out: Array<{ peer: bigint; from: number; to: number }> = [];
  for (const [p, e] of en) { const s = st.get(p) ?? 0; if (e > s) out.push({ peer: BigInt(p), from: s, to: e }); }
  return out;
}

/** Read the changes `updates` add on top of `base` (a fork; `base` itself is unchanged). One fork for the whole list:
 *  catch-up batches are judged in sequence order, each entry against the accepted state plus the entries before it.
 *  `keep(i, s)` decides entry i after reading it; a rejected entry is not left in the fork (the fork is rebuilt from
 *  the accepted entries so far), so later entries are judged without it. */
export function scratchJudge(base: LoroDoc, updates: Uint8Array[], keep: (i: number, s: Scratch, fork: LoroDoc) => boolean): boolean[] {
  // the fork and every handle `keep` takes from it are freed at the end (doc/scratch.ts: a live handle holds its fork)
  return scratchScope(() => judgeIn(base, updates, keep));
}
function judgeIn(base: LoroDoc, updates: Uint8Array[], keep: (i: number, s: Scratch, fork: LoroDoc) => boolean): boolean[] {
  let fork = scratchDoc(forkHead(base));
  const accepted: Uint8Array[] = [];
  const out: boolean[] = [];
  try {
    for (let i = 0; i < updates.length; i++) {
      const u = updates[i]!;
      let spans: Scratch["spans"] = [], error = false;
      try { spans = headerSpans(u); } catch { error = true; }
      const before = fork.oplogVersion().toJSON() as Map<string, number>;   // the VersionVector is adopted with the fork
      let changes: Span[] | null = error ? null : [];
      if (!error) try {
        const st = fork.import(u);
        if (st.pending) changes = null;
      } catch { changes = null; error = true; }
      if (changes) {
        for (const sp of spans) {
          let c = Math.max(sp.from, before.get(String(sp.peer)) ?? 0);
          while (c < sp.to) {
            const ch = fork.getChangeAt({ peer: String(sp.peer) as `${number}`, counter: c });
            if (!ch) { changes = null; break; }
            const start = Math.max(ch.counter, c), end = Math.min(ch.counter + ch.length, sp.to);
            changes.push({ peer: sp.peer, counter: start, len: end - start, message: ch.message ?? undefined });
            c = end;
          }
          if (!changes) break;
        }
      }
      const ok = keep(i, { spans, changes, error }, fork);
      out.push(ok);
      if (ok) accepted.push(u);
      else { fork.free(); fork = scratchDoc(forkHead(base)); if (accepted.length) fork.importBatch(accepted); }
    }
  } finally { fork.free(); }
  return out;
}

/** One entry: `scratchJudge` of a single update. */
export function scratchInspect(base: LoroDoc, update: Uint8Array): Scratch {
  let r: Scratch = { spans: [], changes: null };
  scratchJudge(base, [update], (_i, s) => { r = s; return true; });
  return r;
}
