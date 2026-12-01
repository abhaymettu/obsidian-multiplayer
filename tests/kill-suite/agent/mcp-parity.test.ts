// Dual-backend MCP parity (UNIFIED-SPEC 7 P4 row, 1.5): one MCP tool sequence runs against every backend factory; the
// result shapes match, the files are byte-identical after sequential edits, and only 1.5's capability-gated fields
// differ. Phase A registers NativeVaultBackend; Phase B adds ObreSyncBackend to BACKENDS.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentSession, McpServer, NativeVaultBackend, Redactor, type SyncBackend } from "@obsidian-mp/agent";
import { fixture } from "./helpers.js";
import { obreAgent } from "./obre-world.js";

export interface BackendFactory { name: string; make(seed: Record<string, string>): Promise<{ backend: SyncBackend; files(): Promise<Record<string, string>>; close(): Promise<void> }> }

const SEED: Record<string, string> = {
  "Notes/Plan.md": "# Plan\n\n## Goals\n- ship\n\n## Risks\n- none yet\n",
  "data/rows.csv": "id,name,score\n1,ann,3\n",
  "data/log.jsonl": "{\"i\":0}\n",
  "conf/settings.json": "{\"theme\":\"dark\"}\n",
  "AGENTS.md": "# rules\n",
};

const native: BackendFactory = {
  name: "native",
  async make(seed) {
    const f = fixture(seed);
    const backend = new NativeVaultBackend(f.vault, { home: f.home, slug: "parity" });
    return {
      backend,
      async files() {
        const out: Record<string, string> = {};
        const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== ".trash") walk(p); } else out[path.relative(f.vault, p)] = fs.readFileSync(p, "utf8"); } };
        walk(f.vault);
        return out;
      },
      async close() { await backend.close(); },
    };
  },
};
const obre: BackendFactory = {
  name: "obre",
  async make(seed) {
    const a = await obreAgent({ files: seed, slug: "parity" });
    return {
      backend: a.backend,
      async files() {
        await a.world.settle(1000);
        const out: Record<string, string> = {};
        for (const p of a.actor.share.files()) out[p] = (await a.world.drive(a.actor.share.read(a.actor.path(p)))).text;
        return out;
      },
      async close() { await a.backend.close(); },
    };
  },
};
export const BACKENDS: BackendFactory[] = [native, obre];

type Out = { tool: string; raw: Record<string, unknown> };
type Step = [tool: string, args: Record<string, unknown> | ((prev: Out[]) => Record<string, unknown>)];
const lastOf = (prev: Out[], tool: string) => [...prev].reverse().find((o) => o.tool === tool)!.raw;
const SEQUENCE: Step[] = [
  ["share_info", {}],
  ["list_files", { path: "", recursive: true }],
  ["read_file", { path: "Notes/Plan.md" }],
  ["edit_file", { path: "Notes/Plan.md", edits: [{ old: "- ship", new: "- ship v0.1" }] }],
  ["patch_section", { path: "Notes/Plan.md", heading: "Risks", op: "append", body: "- relay down" }],
  ["write_file", { path: "Notes/New.md", content: "fresh\n", create_only: true }],
  ["write_file", { path: "Notes/New.md", content: "again\n", create_only: true }],
  ["upsert_csv_row", { path: "data/rows.csv", key: "id", row: { id: "2", name: "bo", score: "=1+1" } }],
  ["upsert_csv_row", { path: "data/rows.csv", key: "id", row: { id: "1", name: "ann", score: "4" } }],
  ["append_jsonl", { path: "data/log.jsonl", records: [{ i: 1 }, { i: 2 }] }],
  ["read_file", { path: "conf/settings.json" }],
  ["edit_file", { path: "conf/settings.json", edits: [{ old: "\"dark\"", new: "\"light\"" }] }],
  ["write_file", { path: "AGENTS.md", content: "evil\n" }],
  ["read_file", { path: "../escape.md" }],
  ["search_grep", { pattern: "relay" }],
  ["move_file", { from: "Notes/New.md", to: "Notes/Moved.md" }],
  ["read_file", { path: "Notes/Moved.md" }],
  ["delete_file", { path: "Notes/Moved.md" }],
  ["propose_file", { path: "Notes/Idea.md", content: "idea\n" }],
  ["handoff_signal", { to: "anyone", paths: ["Notes/Plan.md"], note: "next" }],
  ["claim_handoff", (prev) => ({ handoff_id: lastOf(prev, "handoff_signal").handoff_id })],
  ["list_files", { path: "", recursive: true, glob: "Notes/*.md" }],
  ["read_file", { path: "Notes/Plan.md" }],
  ["edit_file", { path: "Notes/Plan.md", edits: [{ old: "- relay down", new: "- relay up" }] }],
  ["restore_file", (prev) => ({ path: "Notes/Plan.md", version: lastOf(prev, "read_file").version })],
];
// 1.5 capability-gated fields: values may differ by backend; shapes may not.
const GATED = new Set(["version", "backend", "caps", "cut", "authority", "handoff_id", "pid", "modified_by", "restorable_days", "name", "me"]);
// identity a key carries (Obre) and a plain folder has none of (Native: null)
const KEY_ONLY = new Set(["role", "room_prefix", "safety_words", "sponsor", "expires_in_s"]);
function shape(v: unknown, key = ""): unknown {
  if (KEY_ONLY.has(key)) return "key-only";
  if (Array.isArray(v)) return v.map((x) => shape(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, KEY_ONLY.has(k) ? "key-only" : GATED.has(k) ? typeof x : shape(x, k)]));
  return GATED.has(key) ? typeof v : v;
}

async function runSequence(fac: BackendFactory) {
  const h = await fac.make(SEED);
  const s = new AgentSession(h.backend);
  const mcp = new McpServer(new Map([["share", s]]), { redactor: new Redactor(), send: () => undefined });
  const results: unknown[] = [];
  const prev: Out[] = [];
  for (const [tool, a] of SEQUENCE) {
    const r = await mcp.callTool(tool, typeof a === "function" ? a(prev) : a) as { isError?: boolean; structuredContent: unknown };
    prev.push({ tool, raw: r.structuredContent as Record<string, unknown> });
    results.push({ tool, isError: !!r.isError, out: shape(r.structuredContent) });
  }
  const files = await h.files();
  await s.close();
  return { results, files };
}

describe("MCP parity across backends", () => {
  it("the tool sequence gives the expected result shapes and bytes on every backend", async () => {
    const runs = [];
    for (const fac of BACKENDS) runs.push({ name: fac.name, ...(await runSequence(fac)) });
    const errs = (runs[0].results as Array<{ tool: string; isError: boolean; out: { error?: { code: string } } }>).filter((r) => r.isError).map((r) => `${r.tool}:${r.out.error?.code}`);
    expect(errs).toEqual(["write_file:EXISTS", "write_file:PROTECTED_PATH", "read_file:PATH_TRAVERSAL"]);
    const f = runs[0].files;
    expect(f["Notes/Plan.md"]).toBe("# Plan\n\n## Goals\n- ship v0.1\n\n## Risks\n- none yet\n- relay down\n");
    expect(f["data/rows.csv"]).toBe("id,name,score\n1,ann,4\n2,bo,'=1+1\n");
    expect(f["data/log.jsonl"]).toBe("{\"i\":0}\n{\"i\":1}\n{\"i\":2}\n");
    expect(f["conf/settings.json"]).toBe("{\"theme\":\"light\"}\n");
    expect(f["AGENTS.md"]).toBe("# rules\n");
    expect(f[".agents/proposals/parity/Notes/Idea.md"]).toBe("idea\n");
    expect(f["Notes/Moved.md"]).toBeUndefined();
    const claim = (runs[0].results as Array<{ tool: string; out: Record<string, unknown> }>).find((r) => r.tool === "claim_handoff")!.out;
    expect([claim.won, claim.winner]).toEqual([true, "parity"]);
    const globbed = (runs[0].results as Array<{ tool: string; out: { files?: Array<{ path: string }> } }>).filter((r) => r.tool === "list_files")[1]!.out;
    expect(JSON.stringify(globbed)).not.toContain("rows.csv");
    for (const r of runs.slice(1)) {
      expect(r.results, r.name).toEqual(runs[0].results);
      const strip = (x: Record<string, string>) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== ".agents/handoffs.jsonl"));
      expect(strip(r.files), r.name).toEqual(strip(runs[0].files));
    }
  });
});
