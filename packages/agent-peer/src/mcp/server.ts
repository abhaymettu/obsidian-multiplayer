// MCP server `obmp-agent mcp` (UNIFIED-SPEC 4.4): JSON-RPC 2.0 over stdio, one JSON message per line. Server name
// `obsidian-multiplayer`; tools follow the live mode (`notifications/tools/list_changed` on a change); errors use the
// CLI `--json` codes; every outgoing line passes the redactor.
import { AgentError, asAgentError, err } from "../errors.js";
import type { Mutants } from "../mutants.js";
import type { Redactor } from "../redact.js";
import type { Edit, Mode } from "../backend/types.js";
import { AgentSession, toolsForMode } from "../session.js";
import { HANDOFFS } from "../convention/protected.js";
import { setTimeout, clearTimeout } from "node:timers";
import { CONFIG_DIR } from "@obsidian-mp/core/rules";

export const SERVER_NAME = "obsidian-multiplayer";
export const INSTRUCTIONS = [
  "Read AGENTS.md (and any .agents/skills/*/SKILL.md it points to) before you start.",
  "Writes merge with other people's and agents' edits; they are never refused for being concurrent.",
  "Pass base_version from your last read_file so your edit merges from what you saw.",
  `Never write protected files (AGENTS.md, CLAUDE.md, SKILL.md, .agents/, ${CONFIG_DIR}/ and the rest of share_info.protected).`,
  "Hand work to another agent with handoff_signal; take work with claim_handoff and keep it with renew_claim.",
  "Obey steer events: frontmatter agent: pause or stop, checklist changes and > [!agent] callouts from people.",
].join("\n");

const S = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: { share: { type: "string", description: "share alias when several are mounted" }, ...props }, required, additionalProperties: false });
const str = { type: "string" }, bool = { type: "boolean" }, int = { type: "integer" };
const writeOpts = { base_version: str, if_unchanged: bool, on_human_focus: { type: "string", enum: ["error", "propose"] } };

export const TOOL_DEFS: Record<string, { description: string; inputSchema: unknown; readOnly?: boolean }> = {
  share_info: { description: "Share name, backend, capabilities, mode, state, protected paths and your agent slug.", inputSchema: S({}), readOnly: true },
  list_files: { description: "List files with version and modified_by.", inputSchema: S({ path: str, recursive: bool, glob: str }), readOnly: true },
  read_file: { description: "Read a file; returns text (or base64) and its version.", inputSchema: S({ path: str, at: str }, ["path"]), readOnly: true },
  search_grep: { description: "Search files with a linear-time matcher (250 ms budget).", inputSchema: S({ pattern: str, path: str, regex: bool, ignore_case: bool, context: int, max: int }, ["pattern"]), readOnly: true },
  get_presence: { description: "Who is where in the share.", inputSchema: S({}), readOnly: true },
  set_presence: { description: "Set your caret or selection.", inputSchema: S({ path: str, anchor: int, head: int }, ["path"]) },
  watch_events: { description: "Long-poll file, steer, handoff, presence and policy events after a cursor (up to 25 s). Default origin human.", inputSchema: S({ cursor: str, origin: { type: "string", enum: ["human", "any"] }, steer_unverified: bool, timeout_ms: int }), readOnly: true },
  write_file: { description: "Write a whole file; merges with concurrent edits from base_version.", inputSchema: S({ path: str, content: str, create_only: bool, ...writeOpts }, ["path", "content"]) },
  edit_file: { description: "Replace exact strings (each old string must be unique unless all is set).", inputSchema: S({ path: str, edits: { type: "array", items: { type: "object", properties: { old: str, new: str, all: bool }, required: ["old", "new"] } }, ...writeOpts }, ["path", "edits"]) },
  patch_section: { description: "Replace, append to, prepend to or delete the Markdown section under a heading.", inputSchema: S({ path: str, heading: str, op: { type: "string", enum: ["replace", "append", "prepend", "delete"] }, body: str, ...writeOpts }, ["path", "heading", "op"]) },
  append_jsonl: { description: "Append records to a .jsonl file; each record is validated as one JSON value.", inputSchema: S({ path: str, records: { type: "array" } }, ["path", "records"]) },
  upsert_csv_row: { description: "Insert or update one CSV row, matched by the value it carries in the column named key.", inputSchema: S({ path: str, key: str, row: { type: ["object", "array"] } }, ["path", "key", "row"]) },
  restore_file: { description: "Restore a file to an earlier version as a new commit.", inputSchema: S({ path: str, version: str }, ["path", "version"]) },
  move_file: { description: "Move or rename a file.", inputSchema: S({ from: str, to: str }, ["from", "to"]) },
  delete_file: { description: "Delete a file to the share trash.", inputSchema: S({ path: str }, ["path"]) },
  propose_edit: { description: "Propose an edit for a person to accept, instead of applying it.", inputSchema: S({ path: str, base_version: str, content: str, edits: { type: "array" } }, ["path"]) },
  propose_file: { description: "Propose a new file under .agents/proposals/<your slug>/.", inputSchema: S({ path: str, content: str }, ["path", "content"]) },
  handoff_signal: { description: "Offer work to another agent (or close a held handoff with event done or release).", inputSchema: S({ to: str, paths: { type: "array", items: str }, note: str, event: { type: "string", enum: ["offer", "done", "release"] }, handoff_id: str }) },
  claim_handoff: { description: "Claim an offered handoff; returns won, authority, winner and fence.", inputSchema: S({ handoff_id: str, lease_ms: int }, ["handoff_id"]) },
  renew_claim: { description: "Renew the lease on a held handoff (every lease_ms / 3).", inputSchema: S({ handoff_id: str }, ["handoff_id"]) },
};

type Json = Record<string, unknown>;
export interface McpServerOptions { redactor: Redactor; send: (line: string) => void; mutant?: Mutants; defaultShare?: string }

export class McpServer {
  private readonly sessions: Map<string, AgentSession>;
  private readonly o: McpServerOptions;
  private subs = new Set<string>();
  private lastMode = new Map<string, Mode>();
  logLevel = "warning";
  constructor(sessions: Map<string, AgentSession>, o: McpServerOptions) {
    this.sessions = sessions; this.o = o;
    for (const [name, s] of sessions) {
      s.onPolicy = (p) => {
        const prev = this.lastMode.get(name);
        if (prev !== undefined && prev !== p.mode) this.notify("notifications/tools/list_changed", {});
        this.lastMode.set(name, p.mode);
        this.notify("notifications/message", { level: "warning", logger: SERVER_NAME, data: `${name}: ${p.state === "paused" ? "paused" : "mode " + p.mode}` });
      };
    }
  }

  private send(obj: unknown) { this.o.send(this.o.redactor.redact(JSON.stringify(obj))); }
  notify(method: string, params: Json) { this.send({ jsonrpc: "2.0", method, params }); }

  private session(share?: unknown): AgentSession {
    const name = typeof share === "string" ? share : this.o.defaultShare ?? [...this.sessions.keys()][0];
    const s = this.sessions.get(name);
    if (!s) throw err("NOT_FOUND", `no mounted share ${String(share)}`);
    return s;
  }
  private async mode(): Promise<Mode> {
    const order: Mode[] = ["read", "propose", "editor"];
    let best: Mode = "read";
    for (const [name, s] of this.sessions) {
      const m = (await s.backend.policy()).mode;
      this.lastMode.set(name, m);
      if (order.indexOf(m) > order.indexOf(best)) best = m;
    }
    return best;
  }

  async handleLine(line: string): Promise<void> {
    let msg: { id?: unknown; method?: string; params?: Json };
    try { msg = JSON.parse(line) as typeof msg; } catch { this.send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); return; }
    if (!msg || typeof msg.method !== "string") return;
    const isReq = msg.id !== undefined && msg.id !== null;
    try {
      const result = await this.dispatch(msg.method, msg.params ?? {});
      if (isReq) this.send({ jsonrpc: "2.0", id: msg.id, result: result ?? {} });
    } catch (e) {
      const a = asAgentError(e);
      if (isReq) this.send({ jsonrpc: "2.0", id: msg.id, error: { code: a.code === "USAGE" ? -32602 : -32000, message: a.message, data: a.toJSON().error } });
    }
  }

  private async dispatch(method: string, p: Json): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: typeof p.protocolVersion === "string" ? p.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: true }, resources: { subscribe: true, listChanged: true }, prompts: {}, logging: {} },
          serverInfo: { name: SERVER_NAME, version: "0.2.3" }, instructions: INSTRUCTIONS,
        };
      case "notifications/initialized": case "notifications/cancelled": return undefined;
      case "ping": return {};
      case "logging/setLevel": this.logLevel = String(p.level ?? "warning"); return {};
      case "tools/list": {
        const names = toolsForMode(await this.mode());
        return { tools: names.map((n) => ({ name: n, description: TOOL_DEFS[n].description, inputSchema: TOOL_DEFS[n].inputSchema, annotations: { openWorldHint: false, readOnlyHint: !!TOOL_DEFS[n].readOnly } })) };
      }
      case "tools/call": return this.callTool(String(p.name), (p.arguments ?? {}) as Json);
      case "resources/list": return { resources: await this.resources() };
      case "resources/read": {
        const { share, path } = parseUri(String(p.uri));
        const r = await this.session(share).readFile(path);
        return { contents: [{ uri: String(p.uri), mimeType: path.endsWith(".jsonl") ? "application/jsonl" : "text/markdown", text: r.text ?? "" }] };
      }
      case "resources/subscribe": this.subs.add(String(p.uri)); this.pumpSubs(); return {};
      case "resources/unsubscribe": this.subs.delete(String(p.uri)); return {};
      case "prompts/list": return { prompts: [{ name: "operating-note", description: "How to work in this share" }] };
      case "prompts/get": return { description: "How to work in this share", messages: [{ role: "user", content: { type: "text", text: INSTRUCTIONS } }] };
      default: throw new AgentError("USAGE", `unknown method ${method}`);
    }
  }

  async callTool(name: string, a: Json): Promise<unknown> {
    try {
      const def = TOOL_DEFS[name];
      if (!def) throw err("USAGE", `unknown tool ${name}`);
      const s = this.session(a.share);
      if (!this.o.mutant?.noModeRule) {
        const pol = await s.backend.policy();
        if (!toolsForMode(pol.mode).includes(name)) throw err("AGENT_MODE", `${name} is not allowed in ${pol.mode} mode`);
      }
      const out = await this.run(s, name, a);
      return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
    } catch (e) {
      const ae = asAgentError(e);
      return { content: [{ type: "text", text: JSON.stringify(ae.toJSON()) }], structuredContent: ae.toJSON(), isError: true };
    }
  }

  private async run(s: AgentSession, name: string, a: Json): Promise<Json> {
    const path = a.path as string;
    const wo = { base: a.base_version as string | undefined, ifUnchanged: a.if_unchanged as boolean | undefined, onHumanFocus: a.on_human_focus as "error" | "propose" | undefined };
    switch (name) {
      case "share_info": return await s.shareInfo();
      case "list_files": return { entries: await s.listFiles((a.path as string) ?? "", { recursive: a.recursive as boolean, glob: a.glob as string }) };
      case "read_file": return await s.readFile(path, a.at as string | undefined);
      case "search_grep": return await s.searchGrep(String(a.pattern), { path: a.path as string, regex: a.regex as boolean, icase: a.ignore_case as boolean, context: a.context as number, max: a.max as number }) as unknown as Json;
      case "get_presence": return await s.getPresence();
      case "set_presence": return await s.setPresence(path, typeof a.anchor === "number" ? { anchor: a.anchor, head: (a.head as number) ?? a.anchor } : undefined);
      case "watch_events": {
        const r = await s.watchEvents({ cursor: a.cursor as string, origin: a.origin as "human" | "any", steerUnverified: a.steer_unverified as boolean, timeoutMs: a.timeout_ms as number });
        return { events: r.events.map(eventJson), cursor: r.cursor };
      }
      case "write_file": return wr(await s.write(path, { full: String(a.content) }, { ...wo, createOnly: a.create_only as boolean }));
      case "edit_file": return wr(await s.write(path, { replace: (a.edits as Array<{ old: string; new: string; all?: boolean }>) }, wo));
      case "patch_section": return wr(await s.write(path, { section: { heading: String(a.heading), op: a.op as "replace", body: a.body as string } }, wo));
      case "append_jsonl": return wr(await s.appendJsonl(path, a.records as unknown[]));
      case "upsert_csv_row": return wr(await s.write(path, { csvUpsert: { key: String(a.key), row: a.row as Record<string, string> } }));
      case "restore_file": return wr(await s.restoreFile(path, String(a.version)));
      case "move_file": return wr(await s.moveFile(String(a.from), String(a.to)));
      case "delete_file": return await s.deleteFile(path);
      case "propose_edit": {
        const edit: Edit = typeof a.content === "string" ? { full: a.content } : { replace: (a.edits as Array<{ old: string; new: string }>) ?? [] };
        const r = await s.proposeEdit(path, edit, a.base_version as string | undefined);
        return { status: r.status, pid: r.pid, version: r.version };
      }
      case "propose_file": { const r = await s.proposeFile(path, String(a.content)); return { status: r.status, pid: r.pid, version: r.version }; }
      case "handoff_signal": return await s.handoffSignal({ to: a.to as string, paths: a.paths as string[], note: a.note as string, event: a.event as "offer", id: a.handoff_id as string });
      case "claim_handoff": return await s.claimHandoff(String(a.handoff_id), a.lease_ms as number | undefined);
      case "renew_claim": return await s.renewClaim(String(a.handoff_id));
    }
    throw err("USAGE", `unknown tool ${name}`);
  }

  private async resources() {
    const out: Array<{ uri: string; name: string; mimeType: string }> = [];
    for (const [name, s] of this.sessions) {
      const ents = await s.listFiles("", { recursive: true }).catch(() => []);
      for (const e of ents) {
        if (e.type !== "file" || e.path.startsWith(".agents/proposals/")) continue;   // C32: proposals are never resources
        if (e.path === "AGENTS.md" || e.path === HANDOFFS || /(^|\/)SKILL\.md$/.test(e.path))
          out.push({ uri: `obmp://${encodeURIComponent(name)}/${e.path}`, name: e.path, mimeType: e.path.endsWith(".jsonl") ? "application/jsonl" : "text/markdown" });
      }
    }
    return out;
  }

  private pumping = false;
  private pumpSubs() {
    if (this.pumping) return;
    this.pumping = true;
    for (const [name, s] of this.sessions) {
      void (async () => {
        let cursor: string | undefined;
        for (;;) {
          const r = await s.watchEvents({ cursor, origin: "any", timeoutMs: 25_000 }).catch(() => null);
          if (!r) return;
          cursor = r.cursor;
          for (const ev of r.events) if (ev.type === "file") {
            const uri = `obmp://${encodeURIComponent(name)}/${ev.path}`;
            if (this.subs.has(uri)) this.notify("notifications/resources/updated", { uri });
          }
        }
      })();
    }
  }
}

function wr(r: { status: string; version: string; pid?: string; conflictPath?: string }): Json {
  return { status: r.status, version: r.version, ...(r.pid ? { pid: r.pid } : {}), ...(r.conflictPath ? { conflict_path: r.conflictPath } : {}) };
}
export function eventJson(ev: unknown): Json {
  return JSON.parse(JSON.stringify(ev, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v))) as Json;
}
function parseUri(uri: string): { share: string; path: string } {
  const m = /^obmp:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) throw err("USAGE", "resource uri must be obmp://<share>/<path>");
  return { share: decodeURIComponent(m[1]), path: m[2] };
}

/** stdio loop: one JSON-RPC message per line in, one per line out; requests run concurrently. On end of input the
 *  requests still running are answered first (bounded by drainMs, so a parked watch_events cannot hold the exit). */
export function serveStdio(server: McpServer, input: NodeJS.ReadableStream, drainMs = 10000): Promise<void> {
  return new Promise((resolve) => {
    let buf = "";
    const inflight = new Set<Promise<void>>();
    const handle = (l: string) => { const p = server.handleLine(l).finally(() => inflight.delete(p)); inflight.add(p); };
    input.setEncoding?.("utf8");
    input.on("data", (c: string) => {
      buf += c;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) handle(l); }
    });
    input.on("end", () => {
      if (buf.trim()) handle(buf.trim());
      let t: NodeJS.Timeout | undefined;
      void Promise.race([Promise.allSettled([...inflight]), new Promise((r) => { t = setTimeout(r, drainMs); })]).then(() => { clearTimeout(t); resolve(); });
    });
  });
}
