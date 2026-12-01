// Version vectors read as plain Maps. The VersionVector objects are left to the JS GC: freeing them by hand right after
// toJSON() (5e1b949) made Loro panic "counter should be continuous" (change_store.rs) in a Worker's import under the
// 25,000-agentEdit AKILL-04 arm (4 of 4 runs), and the same code with the frees removed passed (bisect 2026-11-30,
// core-hardening RESULT).
import type { Frontiers, LoroDoc } from "loro-crdt";

/** The doc's oplog version vector as a Map (peer -> counter end). */
export function vvOf(doc: LoroDoc): Map<string, number> {
  return doc.oplogVersion().toJSON() as Map<string, number>;
}
/** The version vector at `fr` as a Map. */
export function vvAt(doc: LoroDoc, fr: Frontiers): Map<string, number> {
  return doc.frontiersToVV(fr).toJSON() as Map<string, number>;
}
/** Run `f` with the doc's oplog VersionVector. */
export function withVV<T>(doc: LoroDoc, f: (v: ReturnType<LoroDoc["oplogVersion"]>) => T): T {
  return f(doc.oplogVersion());
}
