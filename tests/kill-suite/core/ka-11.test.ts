// KA11 (02 5.4, 1.6; SPEC 4.6): a stale device after a trim epoch. Bob edits offline; Alice edits and issues a trim
// epoch. Bob's anchor precedes the trim: the relay answers ERROR 10 ANCHOR_PRUNED and Bob rejoins as a disk peer
// (base = last synced text, ours = local text, replayed onto the relay state). 0 bytes lost on either side.
import { describe, expect, it } from "vitest";
import * as C from "@obsidian-mp/core/crypto";
import { makeWorld } from "../harness/index.js";

const P = ["Para one.", "Para two.", "Para three.", "Para four."];
const doc = (f: (p: string, i: number) => string) => P.map(f).join("\n\n") + "\n";

describe("KA11 stale device after a trim epoch", () => {
  it("ANCHOR_PRUNED, disk-peer rejoin merges both sides, 0 bytes lost", async () => {
    const w = await makeWorld({ files: { "Doc.md": doc((p) => p), "Other.md": "untouched\n" } });
    const [A, B] = w.dev;
    B.offline(); await w.clock.advance(100);
    B.vfs.externalWrite(B.path("Doc.md"), doc((p, i) => (i === 0 ? p + " Bob offline." : p)));
    B.vfs.externalWrite(B.path("Fresh.md"), "bob created this offline\n");
    await w.clock.advance(1000);
    A.vfs.externalWrite(A.path("Doc.md"), doc((p, i) => (i === 2 ? p + " Alice online." : p)));
    await w.clock.advance(1000);
    await (A.share as unknown as { rotateWith(r: Uint8Array[], ext?: Uint8Array): Promise<void> }).rotateWith([], C.trimTlv(new Uint8Array(0)));
    await w.clock.advance(500);
    // the trim checkpoint (ADMIN commit, VERIFIED at once) so the room stays joinable past the trim
    const roomA = (A.share as unknown as { room: { commitCheckpoint(): Promise<boolean>; coversSeq: bigint } }).room;
    if (roomA.coversSeq === 0n) expect(await roomA.commitCheckpoint()).toBe(true);
    await w.clock.advance(500);
    await B.online(); await w.settle(8000);
    const want = doc((p, i) => (i === 0 ? p + " Bob offline." : i === 2 ? p + " Alice online." : p));
    expect(B.peer.alerts()).toContain("ANCHOR_PRUNED");
    expect(B.peer.alerts()).not.toContain("REJOIN_CONFLICT");
    expect(B.text("Doc.md")).toBe(want);
    expect(A.text("Doc.md")).toBe(want);
    expect(A.text("Fresh.md")).toBe("bob created this offline\n");
    expect(B.text("Other.md")).toBe("untouched\n");
    expect(B.share.state).toBe("live");
  });
});
