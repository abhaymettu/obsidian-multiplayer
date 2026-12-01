// Film bugs (0.1.1): the rollback result counts read "1 files" / "1 orphans"; an agent that just edited from a one-shot
// CLI (no presence) read "Offline" in the Agents panel at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as agents from "../src/agents.ts";

const { activityText } = agents;
const now = 1_000_000_000_000;
const a = { effective: { state: "live" } } as never;
const pol = { all_agents: "live" } as never;

test("rollback counts are singular for one", () => {
  const counts = (agents as Record<string, unknown>).rollbackCounts as ((r: object) => string[]) | undefined;
  assert.equal(typeof counts, "function", "rollbackCounts exported");
  assert.deepEqual(counts!({ docs: 1, revoked: false, orphans: [{}], tainted: [{}] }), ["1 file", "1 orphan", "1 tainted"]);
  assert.deepEqual(counts!({ docs: 3, revoked: true, orphans: [], tainted: [] }), ["3 files", "Revoked", "0 orphans", "0 tainted"]);
  assert.deepEqual(counts!({ docs: 0, revoked: false }), ["0 files", "0 orphans", "0 tainted"]);
});

test("an agent with no presence that just wrote reads Writing, then Offline", () => {
  assert.equal(activityText(a, pol, { online: false, path: "/notes/plan.md", lastOpAt: now - 800 }, now), "Writing plan.md");
  assert.equal(activityText(a, pol, { online: false, path: "/notes/plan.md", lastOpAt: now - 60_000 }, now), "Offline");
  assert.equal(activityText(a, pol, { online: false }, now), "Offline");
  assert.equal(activityText({ effective: { state: "paused" } } as never, pol, { online: false, path: "plan.md", lastOpAt: now }, now), "Paused");
});
