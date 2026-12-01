// Agent view model for the calm agent UI (UNIFIED-SPEC 4.5). No obsidian imports: unit-tested in node.
import type { AgentMode, AgentState, PolicyAgent, PolicyView } from "@obsidian-mp/core";
import { presenceIndex } from "./shared/presence";
import { spellBidi } from "./shared/shield";
import { canon, isProtected } from "../../core/src/doc/rules";

export type Scope = "owner" | "sponsor" | "viewer";
export const ROLE_LABEL: Record<AgentMode, string> = { editor: "Editor", propose: "Propose", read: "Read-only" };
/** Add agent form defaults: Propose until the owner picks Editor (LAUNCH-BAR 4, docs/quickstart.md). */
export const NEW_AGENT_DEFAULTS = { name: "Claude", mode: "propose" as AgentMode, expiry: "24h" as const };
export const STATUS_LINE: Record<AgentMode, string> = {
  editor: "Edits land live. Revoke any time.",
  propose: "Suggests edits. You accept them.",
  read: "Reads only.",
};
export const CLIENTS = ["Claude Code", "Codex", "Cursor", "OpenCode", "Folder", "Docker"] as const;
export type Client = (typeof CLIENTS)[number];
export const EXPIRY = [
  { label: "1h", s: 3600 },
  { label: "24h", s: 86400 },
  { label: "7d", s: 7 * 86400 },
  { label: "30d", s: 30 * 86400 },
  { label: "Never", s: 0 },
] as const;
export type ExpiryLabel = (typeof EXPIRY)[number]["label"];
export const ROLLBACK_WINDOWS = ["Last 10 min", "Last hour", "Since key created", "Custom"] as const;
export const WRITING_WINDOW_MS = 5000;
/** expiresAt at or past this many seconds from now reads `no expiry` (the wire has no "never", 2.1) */
const NO_EXPIRY_S = 50 * 365 * 86400;

/**
 * Expiry presets a viewer may pick: an ADMIN gets all five (Never asks once); a sponsor gets the presets that end
 * inside its own expiry (D18 ceiling). `sponsorExpiresAt` in ms since epoch, 0 = none.
 */
export function expiryPresets(isAdmin: boolean, sponsorExpiresAt: number, now: number): ExpiryLabel[] {
  return EXPIRY.filter((e) => {
    if (e.s === 0) return isAdmin;
    if (isAdmin || !sponsorExpiresAt) return true;
    return now + e.s * 1000 <= sponsorExpiresAt;
  }).map((e) => e.label);
}

/** The Add agent form's expiry choices for a share handle: presets capped by the viewer's own cert (core
 *  ownCertExpiry, unix s, 0 = none) and the preset it opens on (the default, else the longest that fits; null: none fits,
 *  so this device cannot make an agent key until its own key is renewed). */
export function agentExpiryChoices(h: { role: number; ownCertExpiry?(): number } | undefined, now: number): { presets: ExpiryLabel[]; initial: ExpiryLabel | null } {
  const own = h?.ownCertExpiry?.() ?? 0;
  const presets = expiryPresets(h?.role === 4, own * 1000, now);
  const initial = presets.includes(NEW_AGENT_DEFAULTS.expiry) ? NEW_AGENT_DEFAULTS.expiry : (presets.filter((p) => p !== "Never").at(-1) ?? null);
  return { presets, initial };
}

export function expirySeconds(label: ExpiryLabel): number {
  const e = EXPIRY.find((x) => x.label === label);
  return e ? e.s : 86400; // 0 = no expiry (core: ADMIN only, 2.1)
}

/** Who sees which controls (4.5): owner every control, sponsor its device's agents, everyone else rows only. */
export function scopeFor(agent: Pick<PolicyAgent, "sponsorCapB64u" | "capIdB64u">, handleRole: number, minted: ReadonlySet<string>, ownCaps: ReadonlySet<string>): Scope {
  if (handleRole === 4) return "owner";
  if (minted.has(agent.capIdB64u) || ownCaps.has(agent.sponsorCapB64u)) return "sponsor";
  return "viewer";
}

export function isPaused(a: Pick<PolicyAgent, "effective">, p: Pick<PolicyView, "all_agents">): boolean {
  return p.all_agents === "paused" || a.effective.state === "paused";
}

export function liveAgents(p: PolicyView): PolicyAgent[] {
  return p.agents.filter((a) => a.effective.state !== "removed");
}

export type PillState = "writing" | "idle" | "paused";

export function pillState(p: PolicyView, lastOpAt: ReadonlyMap<string, number>, now: number): PillState | null {
  const live = liveAgents(p);
  if (!live.length) return null;
  if (live.every((a) => isPaused(a, p))) return "paused";
  return live.some((a) => !isPaused(a, p) && now - (lastOpAt.get(a.capIdB64u) ?? -Infinity) < WRITING_WINDOW_MS) ? "writing" : "idle";
}

export function pillText(n: number, s: PillState): string {
  return `${n} ${n === 1 ? "agent" : "agents"} · ${s}`;
}

export function expiryText(expiresAtS: number, nowMs: number): string {
  if (!expiresAtS) return "no expiry";
  const left = expiresAtS - nowMs / 1000;
  if (left >= NO_EXPIRY_S) return "no expiry";
  if (left <= 0) return "Expired";
  if (left < 3600) return `${Math.max(1, Math.round(left / 60))}m`;
  if (left < 2 * 86400) return `${Math.round(left / 3600)}h`;
  return `${Math.round(left / 86400)}d`;
}

/** the rollback result's count line: "1 file", "2 files", then Revoked when it revoked first */
export function rollbackCounts(res: { docs: number; revoked?: boolean; orphans?: unknown[]; tainted?: unknown[] }): string[] {
  const n = (k: number, one: string) => `${k} ${k === 1 ? one : `${one}s`}`;
  const out = [n(res.docs, "file")];
  if (res.revoked) out.push("Revoked");
  out.push(n(res.orphans?.length ?? 0, "orphan"), `${res.tainted?.length ?? 0} tainted`);
  return out;
}

export interface Activity { path?: string; online: boolean; lastOpAt?: number; lastSeenAt?: number }

export function activityText(a: Pick<PolicyAgent, "effective">, p: Pick<PolicyView, "all_agents">, act: Activity, now: number): string {
  if (isPaused(a, p)) return "Paused";
  const file = act.path ? spellBidi(act.path.replace(/^\//, "").split("/").pop() ?? "") : undefined;
  // an agent without presence (a one-shot CLI edit) that just wrote is writing, not offline
  if (act.lastOpAt != null && now - act.lastOpAt < WRITING_WINDOW_MS && file) return `Writing ${file}`;
  if (!act.online) return "Offline";
  if (file) return `Reading ${file}`;
  const idle = act.lastOpAt != null ? Math.floor((now - act.lastOpAt) / 60000) : 0;
  return `Idle ${Math.max(1, idle)} min`;
}

export interface AgentRowModel {
  capIdB64u: string;
  name: string;
  slug: string;
  shape: number;
  sponsorName: string;
  mode: AgentMode;
  state: AgentState;
  paused: boolean;
  scope: Scope;
  sub: string;
  /** Read-only-minted keys need a new key to go above Read-only (role 1 cert) */
  readOnlyKey: boolean;
}

export function rowModels(o: {
  policy: PolicyView;
  handleRole: number;
  minted: ReadonlySet<string>;
  readOnlyKeys: ReadonlySet<string>;
  ownCaps: ReadonlySet<string>;
  names: ReadonlyMap<string, string>;
  activity: ReadonlyMap<string, Activity>;
  now: number;
}): AgentRowModel[] {
  return liveAgents(o.policy).map((a) => {
    const act = o.activity.get(a.capIdB64u) ?? { online: false };
    const paused = isPaused(a, o.policy);
    return {
      capIdB64u: a.capIdB64u,
      name: a.name,
      slug: a.slug,
      shape: presenceIndex(a.capIdB64u),
      sponsorName: o.names.get(a.sponsorCapB64u) ?? "member",
      mode: a.effective.mode,
      state: a.effective.state,
      paused,
      scope: scopeFor(a, o.handleRole, o.minted, o.ownCaps),
      sub: `${expiryText(a.expiresAt, o.now)} · ${activityText(a, o.policy, act, o.now)}`,
      readOnlyKey: o.readOnlyKeys.has(a.capIdB64u),
    };
  });
}

/** U1: when an agent op happened, for the op log: the relay's sequencing time when the event carries it (caught-up
 *  ops keep their own time), never later than now; else the arrival time */
export function opTime(op: { tsMs?: number }, now: number): number {
  return typeof op.tsMs === "number" && op.tsMs > 0 && op.tsMs <= now ? op.tsMs : now;
}

/** Rollback picker window to a `fromSeq` (3.7): seq of the first op from the cap at or after the window start. */
export function rollbackFromSeq(window: (typeof ROLLBACK_WINDOWS)[number], opLog: ReadonlyArray<{ seq: number; at: number }>, now: number, customMin = 30): number {
  if (window === "Since key created") return 0;
  const minutes = window === "Last 10 min" ? 10 : window === "Last hour" ? 60 : customMin;
  const start = now - minutes * 60000;
  const hit = opLog.find((o) => o.at >= start);
  return hit ? hit.seq : Number.MAX_SAFE_INTEGER;
}

export function slugify(name: string): string {
  const s = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return s || "agent";
}

/** Copy command (C27): on This computer the key file is written first, as Connect agent does, and the command names the
 *  alias stored (it can differ from the slug); `write` is absent where no key file can be written (mobile). */
export function copyCommandFor(client: Client, runsOn: "This computer" | "Elsewhere", m: { alias: string; key: string; stored?: string }, write?: (alias: string, key: string) => string): string {
  if (runsOn === "This computer" && write) m.stored ??= write(m.alias, m.key);
  return clientCommand(client, m.stored ?? m.alias, runsOn);
}

/** Pause all agents (palette, owner only): every share this device owns that holds an agent (C15) */
export function ownedAgentRooms(rooms: readonly string[], role: (room: string) => number | undefined, agentCount: (room: string) => number): string[] {
  return rooms.filter((r) => role(r) === 4 && agentCount(r) > 0);
}

/** Client setup line (4.4): references the stored alias or key file, never key text (4.2). */
export function clientCommand(client: Client, alias: string, runsOn: "This computer" | "Elsewhere"): string {
  // Mirrors `obmp-agent setup <client> <alias>` (packages/agent-peer cli/main.ts setupLines): alias, never key text.
  // This computer: the plugin already wrote ~/.obmp/agents/<alias>.key (the agent's keystore path). Elsewhere: paste
  // the copied key into `add --stdin` first.
  const add = runsOn === "Elsewhere" ? `obmp-agent add ${alias} --stdin\n` : "";
  const name = `obsidian-${alias}`;
  const args = ["mcp", alias];
  const q = (x: string) => JSON.stringify(x);
  switch (client) {
    case "Claude Code":
      return `${add}claude mcp add ${name} -- obmp-agent ${args.join(" ")}`;
    case "Codex":
      return `${add}[mcp_servers.${q(name)}]\ncommand = "obmp-agent"\nargs = [${args.map(q).join(", ")}]`;
    case "Cursor":
      return `${add}${JSON.stringify({ mcpServers: { [name]: { command: "obmp-agent", args } } }, null, 2)}`;
    case "OpenCode":
      return `${add}${JSON.stringify({ mcp: { [name]: { type: "local", command: ["obmp-agent", ...args] } } }, null, 2)}`;
    case "Folder":
      return `${add}obmp-agent mount ${alias} ./${alias}`;
    case "Docker":
      return `${add}docker run --rm -i -v "$HOME/.obmp/agents/${alias}.key":/run/secrets/obmp_key:ro ghcr.io/abhaymettu/obmp-agent mcp`;
  }
}

/** Starter files written by `Add AGENTS.md` (5.1). */
export function agentsMd(shareName: string, files: string[]): string {
  const top = [...new Set(files.map((f) => f.replace(/^\//, "").split("/")[0]).filter((f) => f && !f.startsWith(".")))].sort().slice(0, 20);
  return [
    `# ${shareName}`,
    "",
    "Goal: <one line on what this share is for>",
    "",
    "## Files",
    ...(top.length ? top.map((f) => `- \`${f}\`: <what lives here>`) : ["- <file>: <what lives here>"]),
    "- `tasks/`: one note per task",
    "- `.agents/handoffs.jsonl`: handoff ledger",
    "",
    "## Rules",
    "- Read this file first.",
    "- Read a note before you edit it; pass its version as `base_version`.",
    "- Never edit `AGENTS.md`, `CLAUDE.md` or `.agents/skills/`.",
    "- Leave the block a person is typing in alone.",
    "- Obey `agent: pause` or `stop` in a note's frontmatter.",
    "",
    "## Handoffs",
    "- Offer work with `handoff_signal`; name the files and the next agent or `anyone`.",
    "- Claim before you start; renew the lease while you work.",
    "- Append `done` with the files you changed, then stop.",
    "",
  ].join("\n");
}
export const CLAUDE_MD = "@AGENTS.md\n";

/** the subset of node fs that storeAgentKey needs (Obsidian desktop: window.require("fs")) */
export interface KeyFs {
  mkdirSync(p: string, o: { recursive: boolean; mode: number }): unknown;
  chmodSync(p: string, m: number): void;
  writeFileSync(p: string, d: string, o: { mode: number; flag: string }): void;
}
/**
 * Connect agent (4.2, AINV-03): the key goes to the agent's own keystore path $OBMP_HOME/agents/<alias>.key, mode 0600
 * in a 0700 dir, so `obmp-agent mcp <alias>` reads it with no `add` step. An alias already on disk (another share's
 * agent) is never replaced: the next free `<alias>-<n>` is used and returned, and the command is built from it.
 */
export function storeAgentKey(fs: KeyFs, path: { join(...p: string[]): string }, home: string, alias: string, key: string): string {
  const dir = path.join(home, "agents");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (let i = 1; i < 100; i++) {
    const a = i === 1 ? alias : `${alias.slice(0, 60)}-${i}`;
    const file = path.join(dir, `${a}.key`);
    try {
      fs.writeFileSync(file, key.trim() + "\n", { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as { code?: string }).code === "EEXIST") continue;
      throw e;
    }
    fs.chmodSync(file, 0o600);
    return a;
  }
  throw new Error("Copy key instead");
}

/**
 * Role menu write (2.6): a sponsor writes `sponsor.mode`; an owner caps another member's agent with `owner.mode_max`
 * (`Allow up to`); an owner's own agent (minted here) gets both layers, else effective = min(sponsor, owner) stays put.
 */
export function modeChange(cap: string, mode: AgentMode, o: { asOwner: boolean; mintedHere: boolean }): { agent: string; sponsor?: { mode: AgentMode }; owner?: { mode_max: AgentMode } } {
  if (!o.asOwner) return { agent: cap, sponsor: { mode } };
  if (o.mintedHere) return { agent: cap, sponsor: { mode }, owner: { mode_max: mode } };
  return { agent: cap, owner: { mode_max: mode } };
}

/** Protected files text: one glob per line, trimmed, no blanks or duplicates, at most 64 */
export function parseGlobs(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))].slice(0, 64);
}

/** a pick that needs a confirmation (Never): shows the previous value until confirmed; done applies exactly once */
export function pickWithConfirm<T>(prev: T, v: T, needs: (v: T) => boolean, ask: (done: (ok: boolean) => void) => void, apply: (v: T) => void): T {
  if (!needs(v)) {
    apply(v);
    return v;
  }
  let settled = false;
  ask((ok) => {
    if (settled) return;
    settled = true;
    apply(ok ? v : prev);
  });
  return prev;
}

/** vault path of an op path: core's op.path is already `<root>/<rel>` (pathForDoc) or the note's own path; a bare
 * `/<rel>` or `<rel>` is joined under the root */
export function vaultPathFor(root: string, path: string | undefined): string {
  const p = path ?? "";
  if (!p || root.endsWith(".md") || p === root) return root;
  if (p.startsWith(root + "/")) return p;
  return `${root}/${p.replace(/^\/+/, "")}`;
}

// owner glob (2.5.2 protected_extra) as obmp-agent reads it: double star then slash for any folders, star for one segment, ? for one char
export function globToRegExp(glob: string): RegExp {
  const g = canon(glob.replace(/^\/+|\/+$/g, ""));
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** bulk Accept all / Reject all never decides a proposal on a protected path (2.5.2) or one under an owner glob */
export function bulkDecidable(rels: string[], protectedExtra: string[]): string[] {
  const extra = protectedExtra.filter((x) => x.replace(/^\/+|\/+$/g, "")).map(globToRegExp);
  return rels.filter((rel) => {
    const p = rel.replace(/^\/+/, "");
    if (isProtected(p)) return false;
    const parts = canon(p).split("/");
    for (let k = parts.length; k >= 1; k--) {
      const pre = parts.slice(0, k).join("/");
      if (extra.some((re) => re.test(pre))) return false;
    }
    return true;
  });
}

/**
 * Presence is EPHEMERAL and self-described (any peer can claim a name or drop its agent flag). A cap that is an agent
 * in the policy doc is always drawn as that agent, under the policy's name; other peers keep what they sent.
 */
export function trustPresence<P extends { capIdB64u: string; name?: string; agent?: boolean }>(peers: P[], policy: PolicyView): P[] {
  const agents = new Map(policy.agents.map((a) => [a.capIdB64u, a] as const));
  return peers.map((p) => {
    const a = agents.get(p.capIdB64u);
    return a ? { ...p, agent: true, name: a.name } : p;
  });
}
