// P0-4 (plugin half): the Paused modal offered Rejoin for every detached share, but Rejoin re-authenticates with the
// same cap, so after a revoke or an expired link it fails the same way. Pass: no Rejoin for REVOKED or KEY_REJECTED;
// the modal's line is the copy table's words for the last alert, never a raw detail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reasonActions, reasonLine } from "../src/ui/reason.ts";
import { COPY } from "../src/shared/copy.ts";

const detached = { state: "detached" as const, rejoin: async () => undefined };
const ctrl = (codes: string[]) => ({ handle: () => detached, alerts: codes.map((code) => ({ code, roomIdB64u: "r", detail: `raw ${code} detail` })) });

test("no Rejoin after REVOKED or KEY_REJECTED; Rejoin after a rollback detach", () => {
  assert.deepEqual(reasonActions(ctrl(["REVOKED"]), "r"), []);
  assert.deepEqual(reasonActions(ctrl(["ERR_RELAY_ROLLBACK", "KEY_REJECTED"]), "r"), []);
  assert.deepEqual(reasonActions(ctrl(["ERR_RELAY_ROLLBACK"]), "r").map((a) => a.label), ["Rejoin"]);
  assert.deepEqual(reasonActions(ctrl([]), "r").map((a) => a.label), ["Rejoin"]);
});

test("the modal line is the copy table's words for the last alert of the room", () => {
  assert.equal(reasonLine(ctrl(["REVOKED"]).alerts, "r"), COPY.REVOKED);
  assert.equal(reasonLine(ctrl(["KEY_REJECTED"]).alerts, "r"), COPY.KEY_REJECTED);
  assert.equal(reasonLine(ctrl(["ERR_RELAY_ROLLBACK"]).alerts, "r"), "This share stopped syncing to protect your notes.");
  assert.equal(reasonLine([], "r"), "This share stopped syncing to protect your notes.");
  assert.equal(reasonLine([{ code: "REVOKED", roomIdB64u: "other", detail: "" }], "r"), "This share stopped syncing to protect your notes.");
});
