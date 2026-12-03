// One error table for CLI `--json` and MCP (UNIFIED-SPEC 4.3, 4.4).
export const EXIT: Record<string, number> = {
  INTERNAL: 1, USAGE: 2,
  KEY_REJECTED: 3, KEY_REVOKED: 3, KEY_EXPIRED: 3, KEY_FILE_MODE: 3,
  ROLE_DENIED: 4, AGENT_MODE: 4,
  STALE_VERSION: 5,
  NOT_FOUND: 6, NOT_UNIQUE: 6, AMBIGUOUS: 6, BASE_REQUIRED: 6, READ_FIRST: 6, NEEDS_NEWER_APP: 6, HANDOFF_BLOCKED: 6, INVALID_CONTENT: 6, EXISTS: 6,
  HUMAN_EDITING: 7, OFFLINE: 8, RATE_LIMITED: 9, PROTECTED_PATH: 10, PATH_TRAVERSAL: 10, ARGV_SECRET: 11, LEAK_FOUND: 12,
  PAUSED: 13, DETACHED: 14, OWNER_BUSY: 14, DIVERGED: 14, AGENT_LOOP: 15, LEASE_LOST: 16, TIMEOUT: 124,
};

export class AgentError extends Error {
  readonly code: string; readonly exit: number; retryAfterMs?: number; version?: string;
  constructor(code: string, message: string, extra?: { retryAfterMs?: number; version?: string }) {
    super(message); this.code = code; this.exit = EXIT[code] ?? 1;
    if (extra?.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
    if (extra?.version !== undefined) this.version = extra.version;
  }
  toJSON() { return { error: { code: this.code, exit: this.exit, message: this.message, version: this.version, retry_after_ms: this.retryAfterMs } }; }
}
export const err = (code: string, message: string, extra?: { retryAfterMs?: number; version?: string }) => new AgentError(code, message, extra);
/** The `code` of a thrown value, whatever threw it. */
export const codeOf = (e: unknown): unknown => (typeof e === "object" && e !== null && "code" in e ? e.code : undefined);
export function asAgentError(e: unknown): AgentError {
  if (e instanceof AgentError) return e;
  return new AgentError("INTERNAL", e instanceof Error ? e.message : String(e));
}
