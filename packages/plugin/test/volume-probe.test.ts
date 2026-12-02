// P0-8: the vault volume's case and NFC/NFD folding comes from a boot probe, not a platform list (Android was left
// out of caseInsensitive). Each fake adapter folds names the way its volume does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guessVolume, probeVolume } from "../src/volume-probe.ts";

function fakeVolume(fold: (p: string) => string, failWrite = false) {
  const files = new Map<string, string>();
  return {
    files,
    async write(p: string, d: string) { if (failWrite) throw new Error("EACCES"); files.set(fold(p), d); },
    async stat(p: string) { return files.has(fold(p)) ? { type: "file" } : null; },
    async remove(p: string) { files.delete(fold(p)); },
  };
}

test("Android shared storage (folds case and spelling) probes case-insensitive; the probe file is removed", async () => {
  const v = fakeVolume((p) => p.normalize("NFC").toLowerCase());
  assert.deepEqual(await probeVolume(v, ".obsidian", "a1b2c3d4"), { caseInsensitive: true, normInsensitive: true });
  assert.equal(v.files.size, 0);
});

test("ext4 is byte-exact; NTFS folds case but keeps NFC and NFD apart", async () => {
  assert.deepEqual(await probeVolume(fakeVolume((p) => p), ".obsidian", "00000000"), { caseInsensitive: false, normInsensitive: false });
  assert.deepEqual(await probeVolume(fakeVolume((p) => p.toLowerCase()), ".obsidian", "00000000"), { caseInsensitive: true, normInsensitive: false });
});

test("a failed probe gives no answer; the platform guess counts Android as case-insensitive", async () => {
  assert.equal(await probeVolume(fakeVolume((p) => p, true), ".obsidian", "00000000"), null);
  assert.equal(guessVolume({ isAndroidApp: true }).caseInsensitive, true);
  assert.deepEqual(guessVolume({}), { caseInsensitive: false, normInsensitive: false });
});
