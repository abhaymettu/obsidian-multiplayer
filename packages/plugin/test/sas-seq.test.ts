// The live-head safety words change with every op (PKT-2, spec 5.8): the label names the relay seq they were read at,
// so two people compare words at the same edit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { safetyLabel } from "../src/ui/safety-label.ts";

test("the safety words label carries the seq the words were read at", () => {
  assert.equal(safetyLabel("128"), "Safety words at edit 128");
  assert.equal(safetyLabel("0"), "Safety words at edit 0");
});
test("no seq yet (worker snapshot not in): the plain label", () => {
  assert.equal(safetyLabel(""), "Safety words");
});
