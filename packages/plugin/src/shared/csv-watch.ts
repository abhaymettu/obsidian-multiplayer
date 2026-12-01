// CSV formula cells written by an agent (3.3), the bookkeeping behind the plugin's "Formula cells from <agent>" notice.
// No obsidian imports. The disk peer flushes 1 to 5 s after the agent's op (up to 15 s under load); only formula cells the edit added count, so
// a person's own formulas are never blamed.
import { newFormulaCells } from "./shield";

export type AgentWrite = { at: number; room: string; cap?: string };

export class CsvFormulaWatch {
  readonly base = new Map<string, string>();
  readonly agentAt = new Map<string, AgentWrite>();
  readonly windowMs: number;
  constructor(windowMs = 15_000) { this.windowMs = windowMs; }
  static isCsv(p: string): boolean { return p.toLowerCase().endsWith(".csv"); }
  /** An agent op touched vault path `vp`. Returns true when the caller should read the file's current text as the base
   *  (then call setBase). */
  onAgentOp(vp: string, w: AgentWrite, exists: boolean): boolean {
    this.agentAt.set(vp, w);
    if (this.base.has(vp)) return false;
    this.base.set(vp, "");   // a file the agent creates starts from nothing: every formula cell in it is new (C45)
    return exists;
  }
  setBase(vp: string, text: string): void { if (this.base.get(vp) === "") this.base.set(vp, text); }
  /** The file at `path` now holds `text` (vault create or modify). Returns the agent write to name, or null. */
  onText(path: string, text: string, now: number): AgentWrite | null {
    if (!this.base.has(path)) return null;
    const prev = this.base.get(path) ?? text;
    this.base.set(path, text);
    const a = this.agentAt.get(path);
    if (!a || now - a.at > this.windowMs) return null;
    return newFormulaCells(prev, text) === 0 ? null : a;
  }
}
