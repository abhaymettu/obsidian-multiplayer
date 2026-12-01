// C39 (SECURITY.md Content shield): bidi controls are shown as visible markers on file names and paths too, so a
// name like "invoice\u202Etxt.exe" cannot pose as another file. The agent row's sub line names the file an agent is
// reading or writing; it spells every bidi control.
import { test } from "node:test";
import assert from "node:assert/strict";
import { activityText } from "../src/agents.ts";

test("agent row activity spells bidi controls in the file name", () => {
  const now = 1_000_000;
  const a = { effective: { mode: "editor", state: "live" } } as never, p = { all_agents: "live" } as never;
  assert.equal(activityText(a, p, { online: true, path: "/notes/inv\u202Etxt.md", lastOpAt: now - 1000 }, now), "Writing inv[RLO U+202E]txt.md");
  assert.equal(activityText(a, p, { online: true, path: "/notes/a\u2066b.md" }, now), "Reading a[LRI U+2066]b.md");
  assert.equal(activityText(a, p, { online: true, path: "/notes/plain.md" }, now), "Reading plain.md");
});
