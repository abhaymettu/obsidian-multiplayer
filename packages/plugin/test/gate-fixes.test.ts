// design-gate 2026-11-30 12:32 (neon) serious lines, red first: C19/U2, C32, C13, C16, C35
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, readFileSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { formulaCellCount, newFormulaCells } from "../src/shared/shield.ts";
import { storeAgentKey, bulkDecidable, trustPresence, clientCommand } from "../src/agents.ts";

test("C19: Connect agent stores the key at $OBMP_HOME/agents/<alias>.key for every client, never overwriting", () => {
  const home = mkdtempSync(path.join(tmpdir(), "obmp-home-"));
  for (const c of ["Claude Code", "Codex", "Cursor", "OpenCode", "Folder", "Docker"] as const) {
    const alias = storeAgentKey(fs, path, home, "claude", "v1.KEY-" + c);
    assert.match(clientCommand(c, alias, "This computer"), new RegExp(alias));
    const f = path.join(home, "agents", `${alias}.key`);
    assert.equal(readFileSync(f, "utf8"), "v1.KEY-" + c + "\n");
    assert.equal(statSync(f).mode & 0o777, 0o600);
  }
  assert.equal(statSync(path.join(home, "agents")).mode & 0o777, 0o700);
  // first was claude, then claude-2 .. claude-6: a key of another share is never replaced
  assert.equal(readFileSync(path.join(home, "agents", "claude.key"), "utf8"), "v1.KEY-Claude Code\n");
  assert.equal(readFileSync(path.join(home, "agents", "claude-6.key"), "utf8"), "v1.KEY-Docker\n");
});

test("C32: formula cells: +1+1, -1-1, tab lead count; quoted commas and plain numbers do not", () => {
  assert.equal(formulaCellCount("+1+1\n-1-1\n\tcmd\n"), 3);
  assert.equal(formulaCellCount('a,"x, =y",b\n-42.75,+3.14e2,1e5\n'), 0);
  assert.equal(formulaCellCount('"=HYPERLINK(""http://x"")",ok\n'), 1);
  // only cells an agent op added are blamed on it
  assert.equal(newFormulaCells("a\n=1+1\n", "a\n=1+1\n@SUM(A1)\n"), 1);
  assert.equal(newFormulaCells("a\n=1+1\n", "a\n=1+1\nb\n"), 0);
});

test("C13: bulk Accept all skips protected paths (2.5.2) and protected_extra", () => {
  const files = ["/notes/a.md", "/AGENTS.md", "/sub/CLAUDE.md", "/.claude/x.md", "/.agents/proposals/c/p.md", "/secret/plan.md", "/b.md"];
  assert.deepEqual(bulkDecidable(files, ["secret"]), ["/notes/a.md", "/b.md"]);
});

test("C16: agent identity on carets and chips comes from the policy doc, not presence", () => {
  const policy = { agents: [{ capIdB64u: "A1", name: "Claude", slug: "claude", sponsorCapB64u: "S", createdAt: 0, expiresAt: 0, sponsor: { mode: "editor", state: "live" }, effective: { mode: "editor", state: "live" } }], all_agents: "live", protected_extra: [], settings: {} } as never;
  const peers = [
    { capIdB64u: "A1", name: "Alice (owner)", agent: false, initials: "AL", color: 0 },
    { capIdB64u: "H1", name: "Bob", agent: false, initials: "BO", color: 1 },
  ] as never[];
  const out = trustPresence(peers, policy) as Array<{ capIdB64u: string; name: string; agent: boolean }>;
  assert.deepEqual(out.map((p) => [p.capIdB64u, p.name, p.agent]), [["A1", "Claude", true], ["H1", "Bob", false]]);
});

test("C1/C35 (gate 13:51): op.path from core is already the vault path; vaultPathOf never prefixes the root twice", async () => {
  const { vaultPathFor } = await import("../src/agents.ts");
  assert.equal(vaultPathFor("Team", "Team/Doc-00.md"), "Team/Doc-00.md");
  assert.equal(vaultPathFor("Team", "Team/sub/a.csv"), "Team/sub/a.csv");
  assert.equal(vaultPathFor("Team", "/sub/a.csv"), "Team/sub/a.csv");
  assert.equal(vaultPathFor("Plan.md", "Plan.md"), "Plan.md");
  assert.equal(vaultPathFor("Plan.md", ""), "Plan.md");
  assert.equal(vaultPathFor("Team", "Teamwork/x.md"), "Team/Teamwork/x.md");
});

test("C11 (gate 13:51): Never asks once; confirm applies Never, cancel or Escape keeps the previous expiry", async () => {
  const { pickWithConfirm } = await import("../src/agents.ts");
  for (const ok of [true, false]) {
    let asks = 0;
    const applied: string[] = [];
    let done: ((ok: boolean) => void) | null = null;
    const shown = pickWithConfirm("24h", "Never", (v) => v === "Never", (d) => ((asks += 1), (done = d)), (v) => applied.push(v));
    assert.equal(shown, "24h");
    assert.equal(asks, 1);
    done!(ok);
    done!(ok); // a second close (Escape after a button) applies nothing more
    assert.deepEqual(applied, [ok ? "Never" : "24h"]);
  }
  const applied: string[] = [];
  assert.equal(pickWithConfirm("24h", "7d", (v) => v === "Never", () => assert.fail("no ask"), (v) => applied.push(v)), "7d");
  assert.deepEqual(applied, ["7d"]);
});

test("C27 (gate 13:51): bulk Accept/Reject all reads protected_extra as globs, like obmp-agent's protectedVerdict", async () => {
  const { bulkDecidable } = await import("../src/agents.ts");
  const rels = ["secrets/a.md", "foo.env", "sub/x.env", "ok.md", "Secrets/Deep/b.csv", "drafts", "drafts/c.md", "notes/AGENTS.md"];
  assert.deepEqual(bulkDecidable(rels, ["secrets/**", "*.env", "drafts"]), ["sub/x.env", "ok.md"]);
  assert.deepEqual(bulkDecidable(["a/b/c.json", "a/x.md"], ["**/*.json"]), ["a/x.md"]);
});

test("C19 (gate 13:51): an owner changing the role of an agent it minted writes both layers, so Propose -> Editor takes effect", async () => {
  const { modeChange } = await import("../src/agents.ts");
  assert.deepEqual(modeChange("c", "editor", { asOwner: true, mintedHere: true }), { agent: "c", sponsor: { mode: "editor" }, owner: { mode_max: "editor" } });
  assert.deepEqual(modeChange("c", "propose", { asOwner: true, mintedHere: false }), { agent: "c", owner: { mode_max: "propose" } });
  assert.deepEqual(modeChange("c", "read", { asOwner: false, mintedHere: true }), { agent: "c", sponsor: { mode: "read" } });
});

test("C29 (gate 13:51): Protected files text becomes protected_extra globs", async () => {
  const { parseGlobs, bulkDecidable } = await import("../src/agents.ts");
  const g = parseGlobs(" secrets/**\r\n\n*.env\nsecrets/**\n");
  assert.deepEqual(g, ["secrets/**", "*.env"]);
  assert.deepEqual(bulkDecidable(["secrets/k.md", "a.env", "b.md"], g), ["b.md"]);
});

test("gate 13:51 C14: every client run Elsewhere starts with obmp-agent add <alias> --stdin, Docker included", () => {
  for (const c of ["Claude Code", "Codex", "Cursor", "OpenCode", "Folder", "Docker"] as const) {
    assert.ok(clientCommand(c, "claude", "Elsewhere").startsWith("obmp-agent add claude --stdin\n"), c);
    assert.ok(!clientCommand(c, "claude", "This computer").includes("--stdin"), c);
  }
});

test("Add agent form defaults to Propose (LAUNCH-BAR 4, docs/quickstart.md)", async () => {
  const { NEW_AGENT_DEFAULTS } = await import("../src/agents.ts");
  assert.equal(NEW_AGENT_DEFAULTS?.mode, "propose");
  assert.equal(NEW_AGENT_DEFAULTS?.expiry, "24h");
});
