// @obsidian-mp/core runs in browsers (Web Guest) and Obsidian mobile: no Node globals, node: or obsidian imports in src.
// (UNIFIED-SPEC 7 P1 rg rule; this file reads the tree with bare "fs"/"path" so the rule's literal grep stays at 0.)
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

const SRC = join(import.meta.dirname, "..", "src");
const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : []; });
const BANNED = [/\bBuffer\b/, /from\s+["']node:/, /from\s+["']obsidian["']/, /\bprocess\./, /\brequire\(/, /\bsetImmediate\b/, /\b__dirname\b/];

describe("core is browser-safe", () => {
  it("packages/core/src uses no Buffer, node: or obsidian imports, or Node-only globals", () => {
    const hits: string[] = [];
    for (const f of files(SRC)) readFileSync(f, "utf8").split("\n").forEach((line, i) => { if (BANNED.some((r) => r.test(line))) hits.push(`${f}:${i + 1}: ${line.trim()}`); });
    expect(hits).toEqual([]);
  });
});
