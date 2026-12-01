// Static guards and packaging (UNIFIED-SPEC 4.6, P4): no `obsidian` import anywhere in agent-peer; the esbuild bundle
// runs through the real bin; the unscoped shim runs the same CLI.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { AGENT_PKG, SHIM_BIN, fixture, spawnBin, tmp } from "./helpers.js";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p)); else if (/\.(m?[jt]s)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("agent-peer guards and packaging", () => {
  it("no `obsidian` import in packages/agent-peer or packages/obmp-agent", () => {
    const files = [...sources(AGENT_PKG), ...sources(path.dirname(path.dirname(SHIM_BIN)))];
    expect(files.length).toBeGreaterThan(20);
    const bad = files.filter((f) => /(from\s+|import\s*\(\s*|require\s*\(\s*)['"]obsidian(\/[^'"]*)?['"]/.test(fs.readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });

  it("the esbuild bundle runs through the real bin (help, argv guard, mcp initialize over --vault)", () => {
    const out = tmp("obmp-bundle-");
    fs.mkdirSync(path.join(out, "bin")); fs.mkdirSync(path.join(out, "dist"));
    execFileSync(process.execPath, [path.join(AGENT_PKG, "scripts", "build.mjs"), path.join(out, "dist", "obmp-agent.mjs")], { stdio: "pipe" });
    for (const f of ["obmp-agent.mjs", "guard.mjs"]) fs.copyFileSync(path.join(AGENT_PKG, "bin", f), path.join(out, "bin", f));
    fs.symlinkSync(path.join(AGENT_PKG, "node_modules"), path.join(out, "node_modules"));
    const bin = path.join(out, "bin", "obmp-agent.mjs");
    expect(execFileSync(process.execPath, [bin, "help"], { encoding: "utf8" })).toContain("mount-native");
    const f = fixture({ "a.md": "hi\n" });
    const r = execFileSync(process.execPath, [bin, "mcp", "--vault", f.vault], { input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path: "a.md" } } }) + "\n", encoding: "utf8", env: { PATH: process.env.PATH, OBMP_HOME: f.home } });
    expect(JSON.parse(r).result.structuredContent.text).toBe("hi\n");
    let code = 0;
    try { execFileSync(process.execPath, [bin, "add", "x", "#v1.AAAA"], { stdio: "pipe" }); } catch (e) { code = (e as { status: number }).status; }
    expect(code).toBe(11);
  });

  it("the unscoped obmp-agent shim runs the scoped CLI", async () => {
    const p = spawnBin(["help"], { bin: SHIM_BIN });
    expect(await p.exit).toBe(0);
    expect(p.out()).toContain("mount-native");
  });
});
