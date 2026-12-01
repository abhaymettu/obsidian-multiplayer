// Local 3-way merge for NativeVaultBackend (UNIFIED-SPEC 1.4): base = bytes the session read, theirs = current disk,
// ours = the edit applied to base. Text merges through a throwaway Loro doc (both sides diffed from base with core's
// ALGO = 1, imported into one doc), so non-overlapping edits both land and overlapping ones interleave
// deterministically (fixed peer ids). Line-atomic kinds (records, csv) map each distinct line to one private-use
// code point first, so a merge never splits or joins a line (I-REC-1).
import { LoroDoc } from "loro-crdt";
import { diffAlgo1 } from "../../../core/src/disk/algo1.js";

function applySplicesTo(doc: LoroDoc, base: string, next: string) {
  const t = doc.getText("t");
  for (const sp of diffAlgo1(base, next)) { if (sp.del) t.delete(sp.pos, sp.del); if (sp.insert) t.insert(sp.pos, sp.insert); }
  doc.commit();
}

export function mergeText(base: string, ours: string, theirs: string): string {
  if (ours === base) return theirs;
  if (theirs === base || theirs === ours) return ours;
  const d = new LoroDoc(); d.setPeerId(1n);
  d.getText("t").insert(0, base); d.commit();
  const snap = d.export({ mode: "snapshot" });
  const vBase = d.oplogVersion();
  const head = LoroDoc.fromSnapshot(snap); head.setPeerId(2n); applySplicesTo(head, base, theirs);
  const mine = LoroDoc.fromSnapshot(snap); mine.setPeerId(3n); applySplicesTo(mine, base, ours);
  head.import(mine.export({ mode: "update", from: vBase }));
  const out = head.getText("t").toString();
  d.free(); head.free(); mine.free();
  return out;
}

/** Split into lines keeping each line's terminator; the last line may have none. */
export function splitLines(s: string): string[] {
  const out: string[] = []; let st = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === "\n") { out.push(s.slice(st, i + 1)); st = i + 1; }
  if (st < s.length) out.push(s.slice(st));
  return out;
}

const PUA0 = 0xf0000, PUA_MAX = 0x10fffd - PUA0;
export function mergeLines(base: string, ours: string, theirs: string): string {
  if (ours === base) return theirs;
  if (theirs === base || theirs === ours) return ours;
  const ids = new Map<string, number>(), lines: string[] = [];
  const enc = (s: string) => {
    // A final line without its newline gets one for the merge so appends after it never fuse with it.
    const ls = splitLines(s).map((l) => (l.endsWith("\n") ? l : l + "\n"));
    let out = "";
    for (const l of ls) {
      let id = ids.get(l);
      if (id === undefined) { id = lines.length; if (id > PUA_MAX) throw new Error("too many distinct lines for a line merge"); ids.set(l, id); lines.push(l); }
      out += String.fromCodePoint(PUA0 + id);
    }
    return out;
  };
  const merged = mergeText(enc(base), enc(ours), enc(theirs));
  let out = "";
  for (const ch of merged) out += lines[ch.codePointAt(0)! - PUA0];
  const finalNl = (theirs === "" ? ours : theirs).endsWith("\n") || ours.endsWith("\n");
  return finalNl || out === "" ? out : out.slice(0, -1);
}
