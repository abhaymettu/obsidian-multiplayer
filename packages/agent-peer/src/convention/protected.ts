// AR2 protected paths (UNIFIED-SPEC 2.5.2): the fixed contract list plus owner globs (`protected_extra`).
// Matching on the canonical path (NFC, simple case fold); a path is protected when it or any ancestor matches.
import { CONFIG_DIR } from "@obsidian-mp/core/rules";
import { foldPath } from "../ports/path.js";

export const AR2_LIST = [
  "**/AGENTS.md", "**/CLAUDE.md", "**/GEMINI.md", "**/SKILL.md",
  "**/.cursorrules", "**/.windsurfrules", "**/copilot-instructions.md", "**/.mcp.json",
  ".agents/**",
  `**/${CONFIG_DIR}/**`, "**/.github/**", "**/.claude/**", "**/.codex/**", "**/.cursor/**", "**/.vscode/**",
];
export const HANDOFFS = ".agents/handoffs.jsonl";

export function globToRegExp(glob: string): RegExp {
  const g = foldPath(glob);
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
const AR2_RE = AR2_LIST.map(globToRegExp);

export type ProtectVerdict = { protected: false } | { protected: true; appendOnly?: boolean; rule: string };

/**
 * Agent write check for path `p` (already validated). Exceptions (root-anchored): append-only on
 * `.agents/handoffs.jsonl`; anything under `.agents/proposals/<own-slug>/` that is not itself protected (C32); creating `.agents`, `.agents/proposals`,
 * `.agents/proposals/<own-slug>` folders.
 */
export function protectedVerdict(p: string, slug: string, extra: string[] = []): ProtectVerdict {
  const f = foldPath(p);
  if (f === HANDOFFS) return { protected: true, appendOnly: true, rule: ".agents/** (append-only ledger)" };
  const own = `.agents/proposals/${foldPath(slug)}`;
  // C32: the own subtree lifts `.agents/**` only; the path inside it is judged like any other (AGENTS.md stays protected)
  if (f === own) return { protected: false };
  if (f.startsWith(own + "/")) {
    // the fixed list only (owner globs guard live paths, not proposals); no nested own subtree, no ledger append
    const v = protectedVerdict(f.slice(own.length + 1), "\u0000");
    return v.protected ? { protected: true, rule: v.rule } : { protected: false };
  }
  const extraRe = extra.map((g) => [g, globToRegExp(g)] as const);
  const parts = f.split("/");
  for (let k = parts.length; k >= 1; k--) {
    const pre = parts.slice(0, k).join("/");
    for (let i = 0; i < AR2_RE.length; i++) if (AR2_RE[i].test(pre)) return { protected: true, rule: AR2_LIST[i] };
    for (const [g, re] of extraRe) if (re.test(pre)) return { protected: true, rule: g };
  }
  return { protected: false };
}
/**
 * Where a proposal of `rel` is stored on disk (C32, C35): `.agents/proposals/<slug>/<rel>`, an instruction file as
 * `<name>.proposed` so no harness loads it; null when even that stays protected (agent-config folders).
 */
export function proposalTarget(rel: string, slug: string): string | null {
  const plain = `.agents/proposals/${slug}/${rel}`;
  if (!protectedVerdict(plain, slug).protected) return plain;
  return protectedVerdict(plain + ".proposed", slug).protected ? null : plain + ".proposed";
}
/** Folders an agent may create under `.agents` (2.5.2 exceptions). */
export function agentCreatableFolder(p: string, slug: string): boolean {
  const f = foldPath(p);
  return f === ".agents" || f === ".agents/proposals" || f === `.agents/proposals/${foldPath(slug)}`;
}
