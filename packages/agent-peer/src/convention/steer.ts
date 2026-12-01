// Steering from Markdown (UNIFIED-SPEC 5.2): diff the previous and next text of a task note and emit steer events
// for frontmatter `agent`, `status`, `assignee`, checklist items, and `> [!agent]` / `> [!agent:<name>]` callouts.
// The caller decides authorship (L3): agent-written edits never steer, and a callout an agent wrote or touched is
// tainted for good.
export interface SteerDelta { field?: string; value?: string; line?: number; checked?: boolean; text?: string; target?: string; callout?: string }

const STEER_FIELDS = ["agent", "status", "assignee"];
function frontmatter(t: string): Map<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(t);
  const out = new Map<string, string>();
  if (!m) return out;
  for (const l of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*?)\s*(#.*)?$/.exec(l);
    if (kv) out.set(kv[1], kv[2].replace(/^["']|["']$/g, ""));
  }
  return out;
}
const CHECK = /^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/;
const CALLOUT = /^>\s*\[!agent(?::([A-Za-z0-9_.-]+))?\]\s*(.*)$/i;
function checklist(t: string): Map<string, { checked: boolean; line: number }> {
  const out = new Map<string, { checked: boolean; line: number }>();
  t.split(/\r?\n/).forEach((l, i) => { const m = CHECK.exec(l); if (m) out.set(m[2].trim(), { checked: m[1] !== " ", line: i + 1 }); });
  return out;
}
export function callouts(t: string): Map<string, { line: number; target?: string; text: string }> {
  const out = new Map<string, { line: number; target?: string; text: string }>();
  t.split(/\r?\n/).forEach((l, i) => { const m = CALLOUT.exec(l); if (m) out.set(l.trim(), { line: i + 1, target: m[1]?.toLowerCase(), text: m[2] }); });
  return out;
}

export function steerDiff(prev: string, next: string): SteerDelta[] {
  const out: SteerDelta[] = [];
  const a = frontmatter(prev), b = frontmatter(next);
  for (const f of STEER_FIELDS) if (b.has(f) && a.get(f) !== b.get(f)) out.push({ field: f, value: b.get(f) });
  const ca = checklist(prev), cb = checklist(next);
  for (const [text, v] of cb) { const o = ca.get(text); if (!o || o.checked !== v.checked) out.push({ line: v.line, checked: v.checked, text }); }
  const xa = callouts(prev), xb = callouts(next);
  for (const [raw, v] of xb) if (!xa.has(raw)) out.push({ line: v.line, text: v.text, target: v.target, callout: raw });
  return out;
}
