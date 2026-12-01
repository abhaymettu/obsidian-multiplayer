// Design-gate check of 0.1.2 (9d84ce0, e8dcaaa). U5: the inline review diffed a note over ~500 lines as delete-all +
// insert-all (the LCS cap) and showed its first 40 rows, so a one-line proposal in a long note showed none of the change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lineDiff } from "../src/proposals-diff.ts";

test("U5 a one-line proposal in a 2,000-line note diffs as that one line", () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
  const cur = lines.join("\n");
  const next = lines.map((l, i) => (i === 1500 ? "line 1500, edited" : l)).join("\n");
  const rows = lineDiff(cur, next);
  const changed = rows.filter((r) => r.op !== " ");
  assert.deepEqual(changed, [{ op: "-", text: "line 1500" }, { op: "+", text: "line 1500, edited" }]);
  assert.equal(rows.length, 2001, "every unchanged line stays a context row");
});

test("U5 an insertion near the top and a deletion near the end of a long note both show", () => {
  const lines = Array.from({ length: 1200 }, (_, i) => `l${i}`);
  const next = [...lines.slice(0, 3), "new", ...lines.slice(3, 1100), ...lines.slice(1101)];
  const changed = lineDiff(lines.join("\n"), next.join("\n")).filter((r) => r.op !== " ");
  assert.deepEqual(changed, [{ op: "+", text: "new" }, { op: "-", text: "l1100" }]);
});

test("U5 lineDiff rebuilds both sides on mixed edits (old rows = cur, new rows = next)", () => {
  const cases: Array<[string, string]> = [
    ["a\nb\nc", "a\nx\nc"],
    ["", "one\ntwo"],
    ["one\ntwo", ""],
    ["a\nb\nc\nd\ne\nf", "b\nc\nX\ne\nf\ng"],
    ["x\ny\nx\ny\nz", "y\nx\ny\nx\nz\nq"],
  ];
  for (let s = 1; s <= 40; s++) {
    const r = (n: number) => Array.from({ length: n }, (_, i) => "abcde"[(i * 7 + s * 13) % 5]!).join("\n");
    cases.push([r(10 + (s % 7)), r(8 + (s % 5)) + "\nq"]);
  }
  for (const [cur, next] of cases) {
    const rows = lineDiff(cur, next);
    assert.equal(rows.filter((r) => r.op !== "+").map((r) => r.text).join("\n"), cur, `old side of ${JSON.stringify([cur, next])}`);
    assert.equal(rows.filter((r) => r.op !== "-").map((r) => r.text).join("\n"), next, `new side of ${JSON.stringify([cur, next])}`);
  }
});

test("U5 a rewrite of a huge note past the search cap still returns at once, both sides intact", () => {
  const cur = Array.from({ length: 20_000 }, (_, i) => `a${i}`).join("\n");
  const next = Array.from({ length: 20_000 }, (_, i) => `b${i}`).join("\n");
  const t = performance.now();
  const rows = lineDiff(cur, next);
  assert.ok(performance.now() - t < 200, `took ${performance.now() - t} ms`);
  assert.equal(rows.filter((r) => r.op !== "+").map((r) => r.text).join("\n"), cur);
  assert.equal(rows.filter((r) => r.op !== "-").map((r) => r.text).join("\n"), next);
});

// C5: the Join dialog mounts a link under a folder; a note share learns its kind at first sync and the engine moves it
// to <folder>/<name>.md. The plugin's share record must follow, or it binds and shares the folder path.
test("C5 a note share joined into a folder takes the engine's note path", async () => {
  const mod = (await import("../src/share-roots.ts").catch(() => ({}))) as Record<string, unknown>;
  const f = mod.reconcileRoots as ((recs: Array<{ room_id_b64u: string; root_path: string }>, rootOf: (room: string) => string | undefined) => Array<{ room_id_b64u: string; root_path: string }> | null) | undefined;
  assert.equal(typeof f, "function", "reconcileRoots exported");
  const recs = [{ room_id_b64u: "a", root_path: "Shared" }, { room_id_b64u: "b", root_path: "Team" }, { room_id_b64u: "c", root_path: "x/Plan.md" }];
  const roots: Record<string, string> = { a: "Shared/Plan.md", b: "Team", c: "x/Plan.md" };
  assert.deepEqual(f!(recs, (r) => roots[r]), [{ room_id_b64u: "a", root_path: "Shared/Plan.md" }, recs[1], recs[2]]);
  assert.equal(f!(recs.slice(1), (r) => roots[r]), null, "nothing to change");
  assert.equal(f!([{ room_id_b64u: "a", root_path: "Shared" }], () => undefined), null, "no handle yet");
  assert.equal(f!([{ room_id_b64u: "a", root_path: "Shared" }], () => "Other/Plan.md"), null, "only a note inside its own folder");
  assert.equal(f!([{ room_id_b64u: "a", root_path: "Shared" }], () => "Shared/Sub"), null, "folder paths are never taken");
});

// U1: the op log stamped each agent op with the time it arrived, so ops caught up after hours offline read as "just
// now" and Rollback's time windows took the wrong range. The core op event now carries the relay's sequencing time.
test("U1 an agent op is logged at its sequencing time, not its arrival", async () => {
  const agents = (await import("../src/agents.ts")) as Record<string, unknown>;
  const f = agents.opTime as ((op: { tsMs?: number }, now: number) => number) | undefined;
  assert.equal(typeof f, "function", "opTime exported");
  const now = 10_000_000;
  assert.equal(f!({ tsMs: now - 7_200_000 }, now), now - 7_200_000, "caught-up op keeps its time");
  assert.equal(f!({}, now), now, "no time on the event: arrival");
  assert.equal(f!({ tsMs: now + 60_000 }, now), now, "a relay clock ahead of ours never puts an op in the future");
  const rb = agents.rollbackFromSeq as (w: string, log: Array<{ seq: number; at: number }>, now: number, c?: number) => number;
  const log = [{ seq: 5, at: f!({ tsMs: now - 7_200_000 }, now) }, { seq: 9, at: f!({ tsMs: now - 60_000 }, now) }];
  assert.equal(rb("Last 10 min", log, now), 9, "Last 10 min skips the op from two hours ago");
});
