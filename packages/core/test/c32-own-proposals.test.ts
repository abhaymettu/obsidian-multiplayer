// C32 (SECURITY.md Agents): an agent never writes an instruction file. Its own proposals subtree is an exception to
// `.agents/**`, not to the instruction-file names: `.agents/proposals/<slug>/AGENTS.md` would sit on disk as a live
// instruction file in every mount folder.
import { describe, expect, it } from "vitest";
import { judgeAR2, type Effect } from "../src/doc/rules.js";

const create = (path: string): Effect => ({ kind: "create", path, node: "file", role: "new" });

describe("C32 AR2 own proposals subtree", () => {
  it("refuses instruction-file names and agent-config folders inside the agent's own proposals", () => {
    for (const p of ["AGENTS.md", "sub/CLAUDE.md", "SKILL.md", ".mcp.json", ".cursorrules", ".claude/settings.json", ".github/workflows/x.yml"])
      expect(judgeAR2([create(`.agents/proposals/rogue/${p}`)], "rogue"), p).not.toBeNull();
  });
  it("still allows plain files and the .proposed form", () => {
    for (const p of ["notes.md", "deep/plan.md", "AGENTS.md.proposed", "sub/SKILL.md.proposed"])
      expect(judgeAR2([create(`.agents/proposals/rogue/${p}`)], "rogue"), p).toBeNull();
    expect(judgeAR2([create(".agents/proposals/other/notes.md")], "rogue")).not.toBeNull();
  });
});
