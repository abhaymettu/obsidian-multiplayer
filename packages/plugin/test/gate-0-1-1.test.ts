// Design-gate check of b77a735. C15: the palette's Pause all agents paused one owned share, so agents in the other
// owned shares kept writing. C27: Copy command on This computer named ~/.obmp/agents/<alias>.key without writing it
// (only Connect agent wrote the file). U3: in a folder share under the Worker engine the inline review asked the
// snapshot for the proposal text by share path while the snapshot keys by vault path, so the review lost its diff.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as agents from "../src/agents.ts";
import * as proposals from "../src/proposals-pending.ts";

test("C15 Pause all agents takes every owned share that holds an agent", () => {
  const f = (agents as Record<string, unknown>).ownedAgentRooms as ((rooms: string[], role: (r: string) => number | undefined, n: (r: string) => number) => string[]) | undefined;
  assert.equal(typeof f, "function", "ownedAgentRooms exported");
  const role: Record<string, number> = { a: 4, b: 4, c: 3, d: 4 };
  const n: Record<string, number> = { a: 2, b: 1, c: 5, d: 0 };
  assert.deepEqual(f!(["a", "b", "c", "d", "e"], (r) => role[r], (r) => n[r] ?? 0), ["a", "b"]);
  assert.deepEqual(f!(["c", "d"], (r) => role[r], (r) => n[r] ?? 0), []);
});

test("C27 Copy command on This computer writes the key file first and names the stored alias", () => {
  const f = (agents as Record<string, unknown>).copyCommandFor as ((client: string, runsOn: string, m: { alias: string; key: string; stored?: string }, write?: (a: string, k: string) => string) => string) | undefined;
  assert.equal(typeof f, "function", "copyCommandFor exported");
  const wrote: string[] = [];
  const write = (a: string, k: string) => (wrote.push(`${a}:${k}`), `${a}-2`);
  const m = { alias: "claude", key: "K" };
  assert.equal(f!("Claude Code", "This computer", m, write), "claude mcp add obsidian-claude-2 -- obmp-agent mcp claude-2");
  assert.equal(f!("Claude Code", "This computer", m, write), "claude mcp add obsidian-claude-2 -- obmp-agent mcp claude-2");
  assert.deepEqual(wrote, ["claude:K"], "written once, then reused");
  const e = { alias: "codex", key: "K2" };
  assert.match(f!("Codex", "Elsewhere", e, write), /^obmp-agent add codex --stdin\n/);
  assert.equal(wrote.length, 1, "Elsewhere writes nothing");
});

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
