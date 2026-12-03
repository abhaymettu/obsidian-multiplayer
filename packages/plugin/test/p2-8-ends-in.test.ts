// P2-8: a link row shows the time it has left, not the day it was made. Links expire 24 h after minting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { endsIn } from "../src/links.ts";

const H = 3600_000, M = 60_000;

test("hours left, rounded down", () => {
  assert.equal(endsIn(0, 0), "Ends in 24 h");
  assert.equal(endsIn(0, 18 * H + 20 * M), "Ends in 5 h");
  assert.equal(endsIn(0, 23 * H), "Ends in 1 h");
});

test("under an hour: minutes, rounded up, never 0", () => {
  assert.equal(endsIn(0, 23 * H + 20 * M), "Ends in 40 min");
  assert.equal(endsIn(0, 24 * H - 10_000), "Ends in 1 min");
  assert.equal(endsIn(0, 25 * H), "Renewed");   // past 24 h only a renewed Edit link is listed (design-gate U7)
});
