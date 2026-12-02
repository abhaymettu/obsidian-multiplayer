// Regression coverage kept after agent UI subtraction: folder-share inline review uses vault-path proposal text.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as proposals from "../src/proposals-pending.ts";

test("U3 folder-share review keeps the proposal text the snapshot already carries", () => {
  const pendingFor = (proposals as Record<string, unknown>).pendingFor as ((ctrl: unknown, path: string) => Array<{ text?: string }>) | undefined;
  assert.equal(typeof pendingFor, "function", "pendingFor exported");
  const byVault: Record<string, Array<{ pidHex: string; base: never[]; text: string }>> = { "Team/plan.md": [{ pidHex: "p1", base: [], text: "proposed body" }] };
  const handle = {
    role: 4,
    proposals: (p: string) => byVault[p] ?? [],
    proposalText: (p: string, pid: string) => byVault[p]?.find((x) => x.pidHex === pid)?.text,
  };
  const ctrl = {
    recordFor: () => ({ room_id_b64u: "r", root_path: "Team" }),
    handle: () => handle,
    relPath: () => "plan.md",
    policy: () => ({ agents: [] }),
    proposalsFor: (_r: string, rel: string) => handle.proposals(`Team/${rel}`),
  };
  const out = pendingFor!(ctrl, "Team/plan.md");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.text, "proposed body");
});
