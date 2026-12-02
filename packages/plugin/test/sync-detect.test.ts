// P0-5: dual mode comes from Obsidian Sync's settings, not a dot-file canary (Sync skips dot-files).
import { test } from "node:test";
import assert from "node:assert/strict";
import { syncCovers } from "../src/sync-detect.ts";

const on = (ignoreFolders?: string[], nested = false) => ({ enabled: true, instance: nested ? { vaultId: "v1", filter: { ignoreFolders } } : { vaultId: "v1", ignoreFolders } });

test("Sync on with a remote vault covers a share unless an excluded folder holds its root", () => {
  assert.equal(syncCovers(on([]), "Team"), true);
  assert.equal(syncCovers(on(["Private"]), "Team/Notes"), true);
  assert.equal(syncCovers(on(["Team"]), "Team"), false);
  assert.equal(syncCovers(on(["Team/"]), "Team/Notes"), false);
  assert.equal(syncCovers(on(["Tea"]), "Team"), true);                     // a prefix that is not a folder
  assert.equal(syncCovers(on(["Team"], true), "Team/x.md"), false);        // older settings shape
  assert.equal(syncCovers(on(["Café"]), "Café/Notes"), false);   // NFD exclusion, NFC share root
});
test("Sync off, not installed, or no remote vault: not covered", () => {
  assert.equal(syncCovers(null, "Team"), false);
  assert.equal(syncCovers({ enabled: false, instance: { vaultId: "v1" } }, "Team"), false);
  assert.equal(syncCovers({ enabled: true, instance: { vaultId: null } }, "Team"), false);
});
