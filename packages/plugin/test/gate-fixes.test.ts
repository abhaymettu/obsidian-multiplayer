import { test } from "node:test";
import assert from "node:assert/strict";
import { trustPresence, vaultPathFor } from "../src/shared/presence.ts";

test("C16: agent identity on carets and chips comes from the policy doc, not presence", () => {
  const policy = { agents: [{ capIdB64u: "cap", name: "Policy Name" }], all_agents: "live", protected_extra: [], settings: {} } as never;
  assert.deepEqual(trustPresence([{ capIdB64u: "cap", name: "Forged", agent: false }], policy), [{ capIdB64u: "cap", name: "Policy Name", agent: true }]);
});

test("op.path already the vault path is never prefixed twice", () => {
  assert.equal(vaultPathFor("Shared", "Shared/a.md"), "Shared/a.md");
  assert.equal(vaultPathFor("Shared", "a.md"), "Shared/a.md");
  assert.equal(vaultPathFor("Shared/Note.md", undefined), "Shared/Note.md");
});
