// Secret redaction (UNIFIED-SPEC 4.2, AINV-03). Two matchers:
//  (a) every registered secret literal in each encoding: the full key text, its raw `#` fragment, the bare `v1.`
//      token, the `%23`-encoded fragment, and the base64url (43 chars) and hex (64 chars) of `link_seed` and of
//      the in-memory `K_epoch`; no length floor;
//  (b) a generic matcher for unregistered `v1.`, `i1.`, `p1.` tokens of at least 200 characters.
// `f1.` version tokens are never redacted.
import { parseInvite } from "../../core/src/crypto/obre1.js";
import type { Mutants } from "./mutants.js";

export const REDACTED = "[REDACTED]";
const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
const b64uOf = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const b64Of = (b: Uint8Array) => Buffer.from(b).toString("base64");
const GENERIC = /(?:%23|#)?(?:v1|i1|p1)\.[A-Za-z0-9_-]{200,}/g;
const VERSION = /f1\.[A-Za-z0-9_-]+/g;

export class Redactor {
  private lits = new Set<string>();
  private sorted: string[] = [];
  private readonly mutant: Mutants;
  constructor(mutant: Mutants = {}) { this.mutant = mutant; }

  private add(s: string) { if (s.length >= 8 && !this.lits.has(s)) { this.lits.add(s); this.sorted = [...this.lits].sort((a, b) => b.length - a.length); } }

  registerBytes(b: Uint8Array) {
    const h = hexOf(b);
    this.add(h); this.add(h.toUpperCase()); this.add(b64uOf(b)); this.add(b64Of(b)); this.add(b64Of(b).replace(/=+$/, ""));
  }

  /** Register a key or link text: every encoding of it and of the secrets it carries. */
  registerKey(text: string) {
    const t = text.trim();
    if (!t) return;
    this.add(t);
    const hash = t.indexOf("#");
    const frag = hash >= 0 ? t.slice(hash + 1) : t;
    this.add(frag); this.add("#" + frag); this.add("%23" + frag); this.add(encodeURIComponent(frag)); this.add(encodeURIComponent(t));
    const m = /^(v1|i1|p1)\.(.+)$/.exec(frag);
    if (m) {
      this.add(m[2]);
      try {
        const inv = parseInvite(frag);
        this.registerBytes(inv.body.kEpoch);
        if (inv.body.linkSeed && inv.body.linkSeed.some((b) => b !== 0)) this.registerBytes(inv.body.linkSeed);
      } catch { /* not a decodable OBRE-1 link: literals above still match */ }
    }
  }

  redact(s: string): string {
    let out = s;
    if (this.mutant.redactVersionTokens) out = out.replace(VERSION, REDACTED);
    for (const l of this.sorted) if (out.includes(l)) out = out.split(l).join(REDACTED);
    out = out.replace(GENERIC, REDACTED);
    return out;
  }
  /** True when `s` still holds a registered literal (used by doctor and tests). */
  leaks(s: string): boolean { for (const l of this.sorted) if (s.includes(l)) return true; GENERIC.lastIndex = 0; return GENERIC.test(s); }
}

/** Route every stdout and stderr write through the redactor (S-rules: every log, stdout, stderr and MCP path). */
export function installStdioRedaction(r: Redactor, mutant: Mutants = {}) {
  if (mutant.unredactedLogger) return;
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream) as (c: unknown, e?: unknown, cb?: unknown) => boolean;
    (stream as unknown as { write: typeof orig }).write = (chunk: unknown, enc?: unknown, cb?: unknown) => {
      const s = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      return orig(r.redact(s), typeof enc === "function" ? undefined : enc, typeof enc === "function" ? enc : cb);
    };
  }
}

/** File logger; every line passes the redactor unless the `unredactedLogger` mutant is set. */
export class Logger {
  private readonly r: Redactor;
  private readonly sink: (line: string) => void;
  private readonly mutant: Mutants;
  constructor(r: Redactor, sink: (line: string) => void, mutant: Mutants = {}) { this.r = r; this.sink = sink; this.mutant = mutant; }
  log(level: "debug" | "info" | "warning" | "error", msg: string) {
    const line = `${new Date().toISOString()} ${level} ${msg}\n`;
    this.sink(this.mutant.unredactedLogger ? line : this.r.redact(line));
  }
}
