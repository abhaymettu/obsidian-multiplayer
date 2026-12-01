// KILL-10 core half (04 section 3, SPEC 12 FM-05 row; SPEC 6.8, 5.12). Alice and Bob share 25 notes (LongSpec.md
// 64 KB) and 5 PNGs (diagram.png 120 KB, valid PNG header).
// 1. Bob's write of LongSpec.md tears at 4,096 bytes and the process dies before the intent clears; Bob boots cold,
//    sees the WRITING intent, restores the full text from the CRDT (torn bytes to the attic), sends 0 deletes.
// 2. Alice adds a folder of 20 notes; Bob's network holds Note17.md's body op (and everything after it) for 10 s
//    after the tree arrived, while Bob edits another new note (a branch fork in the race window). Bob never writes a
//    0-byte Note17.md, never calls it Synced, and has the full 2 KB on disk at +10 s.
// 3. Alice replaces diagram.png; Bob's three downloads come back HTTP 400 with 36 error bytes, HTTP 200 with the
//    same 36 bytes, and the real object with one bit flipped. Each fails a check in memory, diagram.png keeps its old
//    bytes, Bob broadcasts no hash of his own; the fourth download lands the new image.
import { describe, expect, it } from "vitest";
import { scenario } from "./arms/kill-10-crash-cas.js";

describe("KILL-10 mid-write crash, 0-byte unmaterialized sync, CAS poisoning (core)", () => {
  it("torn write restored from the CRDT, no 0-byte or Synced placeholder, 3 poisoned downloads rejected", () => scenario(), 120_000);
});
