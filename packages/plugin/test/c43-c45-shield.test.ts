// Design-gate recheck of 81c02f5. C43: caret and status badges spell bidi controls in agent and member names. C45: an
// agent that creates a new CSV holding formula cells (a mounted folder fires create, not modify) gets the same
// "Formula cells from <agent>" notice as one that edits an existing CSV, within the disk peer's flush window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { badgeText } from "../src/shared/presence.ts";
import { CsvFormulaWatch } from "../src/shared/csv-watch.ts";

test("C43 badge text spells bidi controls", () => {
  assert.equal(badgeText({ capIdB64u: "x", name: "a\u202Eb", initials: "", agent: true } as never), "AI a[RLO U+202E]b");
  assert.equal(badgeText({ capIdB64u: "y", name: "Bo", initials: "B\u2066O", agent: false } as never), "B[LRI U+2066]O");
  assert.equal(badgeText({ capIdB64u: "z", name: "Claude", initials: "", agent: true } as never), "AI Claude");
});

test("C45 a new agent-created CSV with formula cells is named", () => {
  const w = new CsvFormulaWatch();
  const a = { at: 1000, room: "r", cap: "c" };
  assert.equal(w.onAgentOp("Share/new.csv", a, false), false);   // the file does not exist yet
  assert.deepEqual(w.onText("Share/new.csv", "id,v\n1,=HYPERLINK(\"http://x\")\n", 1000 + 4000), a);
});

test("C45 an edit to an existing CSV: only added formula cells count; a late flush within 15 s still counts", () => {
  const w = new CsvFormulaWatch();
  const a = { at: 0, room: "r" };
  assert.equal(w.onAgentOp("t.csv", a, true), true);
  w.setBase("t.csv", "id,v\n1,=SUM(A1)\n");
  assert.equal(w.onText("t.csv", "id,v\n1,=SUM(A1)\n2,3\n", 2000), null);
  w.onAgentOp("t.csv", { at: 10_000, room: "r" }, true);
  assert.deepEqual(w.onText("t.csv", "id,v\n1,=SUM(A1)\n2,3\n3,@cmd\n", 10_000 + 12_000), { at: 10_000, room: "r" });
  assert.equal(w.onText("u.csv", "=1\n", 0), null);              // no agent op: never named
});
