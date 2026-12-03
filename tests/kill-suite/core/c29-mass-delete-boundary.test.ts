// C29 boundary (SPEC ADR-06): deletes on this device are held, unsent, when one 2 s batch removes
// more than max(5, ceil(10% of the share's files)). At the bound they are sent; one past it they are held.
// A single delete in a small share is always sent (a lone delete never needs Share delete or Undo).
import { describe, expect, it } from "vitest";
import { makeWorld, diskOf } from "../harness/index.js";

function vault(n: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < n; i++) files[`F/f${String(i).padStart(3, "0")}.md`] = `file ${i}\n`;
  return files;
}

async function deleteN(total: number, del: number, seed: number) {
  const files = vault(total);
  const w = await makeWorld({ files, seed });
  const [A, B] = w.dev;
  const paths = Object.keys(files).slice(0, del);
  for (const p of paths) A.vfs.externalDelete(A.path(p));
  await w.clock.advance(10_000);
  return {
    held: A.peer.alerts().includes("MASS_DELETE_HELD"),
    detached: diskOf(A.share).detached,
    left: B.share.files().length,
  };
}

describe("C29 mass-delete guard boundary (ADR-06: > max(5, ceil(0.10 * files)) in one batch)", () => {
  it("20 files: 5 deletes are sent, 6 are held", async () => {
    const at = await deleteN(20, 5, 291);
    expect(at).toEqual({ held: false, detached: null, left: 15 });
    const past = await deleteN(20, 6, 292);
    expect(past).toEqual({ held: true, detached: null, left: 20 });
  });

  it("65 files: 7 deletes (ceil(6.5)) are sent, 8 are held", async () => {
    const at = await deleteN(65, 7, 293);
    expect(at).toEqual({ held: false, detached: null, left: 58 });
    const past = await deleteN(65, 8, 294);
    expect(past).toEqual({ held: true, detached: null, left: 65 });
  });

  it("4 files: one delete (25% of the share) is sent", async () => {
    expect(await deleteN(4, 1, 295)).toEqual({ held: false, detached: null, left: 3 });
  });
});
