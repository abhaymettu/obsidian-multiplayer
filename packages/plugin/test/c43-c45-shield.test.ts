import { test } from "node:test";
import assert from "node:assert/strict";
import { badgeText } from "../src/shared/presence.ts";

test("C43 badge text spells bidi controls", () => {
  assert.equal(badgeText({ capIdB64u: "x", name: "a\u202Eb", initials: "", agent: true } as never), "[AI: a[RLO U+202E]b]");
  assert.equal(badgeText({ capIdB64u: "y", name: "Bo", initials: "B\u2066O", agent: false } as never), "B[LRI U+2066]O");
  assert.equal(badgeText({ capIdB64u: "z", name: "Claude", initials: "", agent: true } as never), "[AI: Claude]");
});
