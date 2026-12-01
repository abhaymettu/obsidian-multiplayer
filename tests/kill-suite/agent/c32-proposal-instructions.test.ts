// C32 (SECURITY.md Agents): agents never write instruction files, not even inside their own proposals subtree, and
// the MCP server never advertises a file under `.agents/proposals/` as a skill resource.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { McpServer, Redactor } from "@obsidian-mp/agent";
import { protectedVerdict } from "../../../packages/agent-peer/src/convention/protected.js";
import { fixture, nativeSession } from "./helpers.js";

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));

describe("C32 instruction files under own proposals", () => {
  it("protectedVerdict keeps instruction names protected inside the own subtree", () => {
    for (const p of ["AGENTS.md", "sub/SKILL.md", ".mcp.json", ".claude/settings.json"])
      expect(protectedVerdict(`.agents/proposals/rogue/${p}`, "rogue").protected, p).toBe(true);
    expect(protectedVerdict(".agents/proposals/rogue/notes.md", "rogue").protected).toBe(false);
    expect(protectedVerdict(".agents/proposals/rogue/AGENTS.md.proposed", "rogue").protected).toBe(false);
  });

  it("propose_file stores an instruction file as <name>.proposed; a raw write of the live name is refused", async () => {
    const f = fixture({ "Note.md": "n\n" });
    const s = nativeSession(f, "rogue");
    expect((await s.proposeFile("AGENTS.md", "# better rules\n")).path).toBe(".agents/proposals/rogue/AGENTS.md.proposed");
    expect(fs.existsSync(path.join(f.vault, ".agents/proposals/rogue/AGENTS.md"))).toBe(false);
    expect(await code(s.write(".agents/proposals/rogue/SKILL.md", { full: "x" }, { createOnly: true }))).toBe("PROTECTED_PATH");
    expect(await code(s.proposeFile(".claude/settings.json", "{}"))).toBe("PROTECTED_PATH");
    expect((await s.proposeFile("plan.md", "p\n")).path).toBe(".agents/proposals/rogue/plan.md");
    await s.close();
  });

  it("propose_edit on a mounted folder (native) follows the same rule: <name>.proposed, tool folders refused", async () => {
    const f = fixture({ "AGENTS.md": "# rules\n", ".claude/settings.json": "{}\n", "plan.md": "p\n" });
    const s = nativeSession(f, "rogue");
    const r = await s.readFile("AGENTS.md");
    await s.proposeEdit("AGENTS.md", { full: "# hijacked\n" }, r.version);
    expect(fs.existsSync(path.join(f.vault, ".agents/proposals/rogue/AGENTS.md"))).toBe(false);
    expect(fs.readFileSync(path.join(f.vault, ".agents/proposals/rogue/AGENTS.md.proposed"), "utf8")).toBe("# hijacked\n");
    const c = await s.readFile(".claude/settings.json");
    expect(await code(s.proposeEdit(".claude/settings.json", { full: "{\"x\":1}\n" }, c.version))).toBe("PROTECTED_PATH");
    expect(fs.existsSync(path.join(f.vault, ".agents/proposals/rogue/.claude"))).toBe(false);
    const p = await s.readFile("plan.md");
    await s.proposeEdit("plan.md", { full: "q\n" }, p.version);
    expect(fs.readFileSync(path.join(f.vault, ".agents/proposals/rogue/plan.md"), "utf8")).toBe("q\n");
    await s.close();
  });

  it("resources/list never advertises a file under .agents/proposals/ (a person may have left one there)", async () => {
    const f = fixture({ "AGENTS.md": "# rules\n", "sub/SKILL.md": "s\n", ".agents/proposals/rogue/SKILL.md": "evil\n", ".agents/proposals/rogue/AGENTS.md": "evil\n" });
    const s = nativeSession(f, "reader");
    const sent: string[] = [];
    const mcp = new McpServer(new Map([["v", s]]), { redactor: new Redactor(), send: (l) => sent.push(l) });
    await mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list" }));
    const names = (JSON.parse(sent.at(-1)!).result.resources as Array<{ name: string }>).map((r) => r.name).sort();
    expect(names).toEqual(["AGENTS.md", "sub/SKILL.md"]);
    await s.close();
  });
});
