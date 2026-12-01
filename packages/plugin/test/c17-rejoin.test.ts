// C17 (SECURITY.md Ordering): after ERR_RELAY_ROLLBACK or ERR_RELAY_EQUIVOCATION the share stops writing to disk
// until the person chooses Rejoin. The "Paused" modal offers Rejoin for a detached share and it calls the share's
// rejoin(); a live share offers nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reasonActions } from "../src/ui/reason.ts";

test("detached share: the Paused modal offers Rejoin, and it calls rejoin()", async () => {
  let calls = 0;
  const h = { state: "detached" as const, rejoin: async () => { calls++; } };
  const acts = reasonActions({ handle: (r) => (r === "room1" ? h : undefined) }, "room1");
  assert.deepEqual(acts.map((a) => a.label), ["Rejoin"]);
  await acts[0]!.run();
  assert.equal(calls, 1);
});

test("live share or unknown room: no Rejoin", () => {
  assert.deepEqual(reasonActions({ handle: () => ({ state: "live", rejoin: async () => undefined }) }, "r"), []);
  assert.deepEqual(reasonActions({ handle: () => undefined }, "r"), []);
});
