// ADR-13 / SPEC 6.5: stamps are self-verifying, H128(project(fr)) == h, on every path that acts on one (design-gate
// open R5, plain 2). A WRITE peer sends a forged stamp pairing Bob's disk batch result hash with the batch's base
// frontier; before, detectRedundant built a repair from it and Bob's own disk edit was reverted.
import { describe, expect, it } from "vitest";
import { diskBatches } from "../../../packages/core/src/disk/repair.js";
import { unhex } from "../../../packages/core/src/util/bytes.js";
import { makeWorld } from "../harness/index.js";
import type { LoroDoc } from "loro-crdt";

const NOTE = "# Note\n\nalpha line\nbeta line\n";
type DP = { onStamp(id: Uint8Array, h: Uint8Array, fr: Array<[bigint, number]>, dev: Uint8Array, own: boolean): void; h: { doc(id: Uint8Array): LoroDoc } };

describe("forged stamp", () => {
  it("a stamp whose frontier does not project to its hash is ignored: Bob's disk edit stays on both sides", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Note.md": NOTE }, seed: 71 });
    const [alice, bob] = w.dev;
    await w.clock.advance(2000);
    const edited = NOTE + "gamma line from Bob\n";
    bob.vfs.externalWrite(bob.path("Note.md"), edited);
    await w.clock.advance(3000);
    expect(alice.text("Note.md")).toBe(edited);
    const sh = bob.share as unknown as { disk: DP; docIdFor(p: string, c: boolean): Uint8Array };
    const id = sh.docIdFor(bob.path("Note.md"), false);
    const b = diskBatches(sh.disk.h.doc(id)).at(-1)!;
    sh.disk.onStamp(id, unhex(b.result), b.base, new Uint8Array(16).fill(9), false);
    await w.clock.advance(5000);
    expect(bob.text("Note.md")).toBe(edited);                        // before: reverted to NOTE
    expect(alice.text("Note.md")).toBe(edited);
  });
});
