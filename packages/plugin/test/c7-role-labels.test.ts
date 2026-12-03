// C7 (README "Signed roles"): a person sees Editor, Propose or Read-only, never READ, COMMENT, WRITE or ADMIN.
// One mapping serves the share modal, its link and agent rows, and the Web Guest bar.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { roleLabel } from "../src/shared/roles.ts";

test("wire roles map to the design's words", () => {
  assert.equal(roleLabel(1), "Read-only");
  assert.equal(roleLabel(2), "Propose");
  assert.equal(roleLabel(3), "Editor");
  assert.equal(roleLabel(4), "Owner");
});

test("agent modes map to the same words", () => {
  assert.equal(roleLabel("editor"), "Editor");
  assert.equal(roleLabel("propose"), "Propose");
  assert.equal(roleLabel("read"), "Read-only");
});

test("anything unknown reads as the least access", () => {
  assert.equal(roleLabel(0), "Read-only");
  assert.equal(roleLabel("admin"), "Read-only");
});

test("the share modal and the Web Guest bar take their role words from roleLabel", () => {
  for (const f of ["../src/ui/share-modal.ts", "../../web-guest/src/app.ts"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(src.includes("roleLabel("), `${f} does not use roleLabel`);
    for (const w of ["\"View only\"", "\"View link\"", "\"Edit link\"", "\"READ\"", "\"WRITE\"", "\"ADMIN\""]) assert.ok(!src.includes(w), `${f} shows ${w}`);
  }
});
