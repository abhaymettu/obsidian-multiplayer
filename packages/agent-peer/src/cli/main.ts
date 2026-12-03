// CLI `obmp-agent` (UNIFIED-SPEC 4.3). main() runs the argv secret guard before anything else (S1, exit 11), then
// routes every output stream through the redactor. Exit codes follow the one table in errors.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentError, asAgentError, err } from "../errors.js";
import type { Mutants } from "../mutants.js";
import { Redactor, installStdioRedaction } from "../redact.js";
import { argvGuard, checkAlias, keyPath, listAliases, loadAliasKey, loadKeyFile, obmpHome, removeAlias, storeKey } from "../keystore.js";
import { NativeVaultBackend } from "../backend/native.js";
import type { SyncBackend } from "../backend/types.js";
import { AgentSession } from "../session.js";
import { McpServer, eventJson, serveStdio } from "../mcp/server.js";
import { doctor } from "./doctor.js";
import { mountNative, mountObre } from "../mount.js";
import { parseInvite } from "../../../core/src/crypto/obre1.js";

export interface CliIO { stdout: (s: string) => void; stderr: (s: string) => void; stdin: () => Promise<string>; stdinStream?: NodeJS.ReadableStream; env: NodeJS.ProcessEnv; cwd: string }
export interface CliHooks { mutant?: Mutants; backendFor?: (alias: string, key: string, o?: { dir?: string; relay?: string; slug?: string; onKey?: (k: string) => void }) => Promise<SyncBackend>; onSocket?: () => void; installStdio?: boolean }

const BOOL = new Set(["json", "recursive", "regex", "ignore-case", "if-unchanged", "create-only", "stdin", "once", "from-env", "daemon", "steer-unverified", "all", "i", "online"]);
interface Args { _: string[]; f: Record<string, string | true> }
function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], f: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) { out.f[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2);
      if (BOOL.has(k) || i + 1 >= argv.length) out.f[k] = true; else out.f[k] = argv[++i];
    } else if (a === "-C") out.f.context = argv[++i];
    else if (a === "-i") out.f["ignore-case"] = true;
    else out._.push(a);
  }
  return out;
}

export async function main(argv: string[], io: CliIO, hooks: CliHooks = {}): Promise<number> {
  const mutant = hooks.mutant ?? {};
  const redactor = new Redactor(mutant);
  const onKey = (k: string) => redactor.registerKey(k);   // B5: the opened key carries the link seed
  const json = argv.includes("--json");
  const fail = (e: unknown): number => {
    const a = asAgentError(e);
    io.stderr(redactor.redact(json ? JSON.stringify(a.toJSON()) + "\n" : `obmp-agent: ${a.code}: ${a.message}\n`));
    return a.exit;
  };
  try { argvGuard(argv, mutant); } catch (e) { return fail(e); }   // S1: before parsing, key loading or any socket
  if (hooks.installStdio) installStdioRedaction(redactor, mutant);
  const env = io.env;
  const home = obmpHome(env);
  const args = parseArgs(argv);
  const [cmd, ...rest] = args._;
  const out = (v: unknown) => io.stdout(redactor.redact((typeof v === "string" ? v : JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? String(x) : x))) + "\n"));
  try {
    // register every stored key and any key file in the environment, so no output path can carry them
    for (const a of listAliases(home)) { try { redactor.registerKey(loadAliasKey(home, a)); } catch { /* mode errors surface when used */ } }
    if (env.OBMP_KEY_FILE) { try { redactor.registerKey(loadKeyFile(env.OBMP_KEY_FILE)); } catch { /* reported on use */ } }
    if (env.OBMP_KEY) redactor.registerKey(env.OBMP_KEY);

    const slug = String(args.f.as ?? env.OBMP_AGENT ?? "agent");
    const relayOf = () => (typeof args.f.relay === "string" ? args.f.relay : env.OBMP_RELAY) || undefined;
    const openSession = async (target?: string): Promise<{ s: AgentSession; rel?: string }> => {
      const vault = (args.f.vault as string | undefined) ?? env.OBMP_VAULT;
      if (vault) return { s: new AgentSession(new NativeVaultBackend(path.resolve(io.cwd, vault), { home, slug, mutant }), { mutant }), rel: target };
      const m = target ? /^([a-z0-9][a-z0-9_-]{0,63}):(.*)$/.exec(target) : null;
      if (!m) throw err("USAGE", "address a file as <alias>:<path>, or pass --vault <dir> for a plain vault folder");
      const key = loadAliasKey(home, m[1]);
      redactor.registerKey(key);
      if (!hooks.backendFor) throw err("OFFLINE", "the relay backend is not wired in this build; use --vault for a plain vault folder");
      hooks.onSocket?.();
      return { s: new AgentSession(await hooks.backendFor(m[1], key, { relay: relayOf(), slug, onKey }), { mutant }), rel: m[2] };
    };
    const content = async (): Promise<string> => {
      if (typeof args.f.file === "string") return fs.readFileSync(path.resolve(io.cwd, args.f.file), "utf8");
      if (typeof args.f.content === "string") return args.f.content;
      return io.stdin();
    };
    // spec 3.6: a write to an existing file names the version it was based on; the CLI never reads on the agent's behalf
    const noBase = async (s: { readFile(p: string): Promise<unknown> }, rel: string) => {
      const exists = await s.readFile(rel).then(() => true, (e) => { if ((e as { code?: string })?.code === "NOT_FOUND") return false; throw e; });
      if (exists) throw err("READ_FIRST", `${rel} exists: pass --base <version> from \`obmp-agent read\``);
    };
    const wopts = () => ({ base: args.f.base as string | undefined, ifUnchanged: args.f["if-unchanged"] === true, createOnly: args.f["create-only"] === true, onHumanFocus: args.f["on-human-focus"] as "error" | "propose" | undefined });

    switch (cmd) {
      case "add": {
        const alias = rest[0]; if (!alias) throw err("USAGE", "add <alias> (--stdin | --from-file <path> | --from-env)");
        let key: string;
        if (typeof args.f["from-file"] === "string") key = loadKeyFile(path.resolve(io.cwd, args.f["from-file"]));
        else if (args.f["from-env"]) { key = env.OBMP_KEY ?? ""; if (!key) throw err("USAGE", "OBMP_KEY is empty"); }
        else key = (await io.stdin()).trim();
        redactor.registerKey(key);
        let info: Record<string, unknown> = {};
        try { const inv = parseInvite(key); info = { role: inv.body.role, epoch: inv.body.epoch, kind: inv.kind }; }
        catch { throw err("KEY_REJECTED", "not an Obsidian Multiplayer key (expected a link with #v1. or an i1. invite)"); }
        storeKey(home, alias, key);
        out({ alias, stored: path.join(home, "agents", `${alias}.key`), ...info });
        return 0;
      }
      case "list": out({ aliases: listAliases(home) }); return 0;
      case "remove": { if (!rest[0]) throw err("USAGE", "remove <alias>"); removeAlias(home, rest[0]); out({ removed: rest[0] }); return 0; }
      case "status": {
        const aliases = rest[0] ? [rest[0]] : listAliases(home);
        const st = aliases.map((a) => { try { loadAliasKey(home, a); return { alias: a, key: "ok" }; } catch (e) { return { alias: a, key: asAgentError(e).code }; } });
        if (rest[0] && st[0]?.key !== "ok") throw err(String(st[0].key), `alias ${rest[0]}: ${st[0].key}`);
        out({ home, aliases: st });
        return 0;
      }
      case "doctor": {
        const v = (args.f.vault as string | undefined) ?? env.OBMP_VAULT;
        const r = await doctor({ home, env, cwd: io.cwd, redactor, vault: v ? path.resolve(io.cwd, v) : undefined, relay: relayOf(), online: args.f.online === true });
        out(r);
        return r.leaks.length ? 12 : 0;
      }
      case "mount-native": {
        const dir = rest[0]; if (!dir) throw err("USAGE", "mount-native <vault_dir>");
        const b = new NativeVaultBackend(path.resolve(io.cwd, dir), { home, slug, mutant });
        return await mountNative(b, { once: args.f.once === true, emit: (ev) => out(eventJson(ev)), mutant });
      }
      case "setup": {
        const client = rest[0], alias = rest[1];
        const vault = args.f.vault as string | undefined;
        if (!client || (!alias && !vault)) throw err("USAGE", "setup <claude|codex|cursor|opencode|folder|docker> <alias> (or --vault <dir>)");
        if (alias) checkAlias(alias);
        out(setupLines(client, alias, vault ? path.resolve(io.cwd, vault) : undefined, home));
        return 0;
      }
      case "mount": {
        const alias = rest[0], dir = rest[1];
        if (!alias || !dir) throw err("USAGE", "mount <alias> <dir>");
        checkAlias(alias);
        const key = loadAliasKey(home, alias);
        redactor.registerKey(key);
        if (!hooks.backendFor) throw err("OFFLINE", "the relay backend is not wired in this build; use mount-native <vault_dir> for a plain vault folder");
        hooks.onSocket?.();
        const b = await hooks.backendFor(alias, key, { dir: path.resolve(io.cwd, dir), relay: relayOf(), slug, onKey });
        return await mountObre(b, { once: args.f.once === true, emit: (ev) => out(eventJson(ev)), dir: path.resolve(io.cwd, dir) });
      }
      case "mcp": {
        const sessions = new Map<string, AgentSession>();
        const vault = (args.f.vault as string | undefined) ?? env.OBMP_VAULT;
        if (vault) sessions.set(path.basename(path.resolve(io.cwd, vault)), (await openSession()).s);
        for (const a of rest) sessions.set(a, (await openSession(`${a}:`)).s);
        if (!sessions.size && env.OBMP_KEY_FILE) {   // container form: the key arrives by file mount only
          const key = loadKeyFile(env.OBMP_KEY_FILE);
          redactor.registerKey(key);
          if (!hooks.backendFor) throw err("OFFLINE", "the relay backend is not wired in this build; use --vault for a plain vault folder");
          hooks.onSocket?.();
          sessions.set("share", new AgentSession(await hooks.backendFor("share", key, { relay: relayOf(), slug, onKey }), { mutant }));
        }
        if (!sessions.size) throw err("USAGE", "mcp <alias> [...] or mcp --vault <dir>");
        for (const s of sessions.values()) s.start();
        const server = new McpServer(sessions, { redactor, send: (l) => io.stdout(l + "\n"), mutant });
        await serveStdio(server, io.stdinStream ?? process.stdin);
        for (const s of sessions.values()) await s.close();
        return 0;
      }
    }

    // file commands
    const target = rest[0];
    const needTarget = () => { if (!target) throw err("USAGE", `${cmd} needs a path`); };
    switch (cmd) {
      case "ls": {
        const { s, rel } = await openSession(target ?? (args.f.vault ? "" : undefined));
        out({ entries: await s.listFiles(rel ?? "", { recursive: args.f.recursive === true, glob: args.f.glob as string }) }); await s.close(); return 0;
      }
      case "read": {
        needTarget(); const { s, rel } = await openSession(target);
        const r = await s.readFile(rel!, args.f.at as string | undefined);
        if (json) out(r); else { io.stdout(redactor.redact(r.text ?? r.base64 ?? "")); io.stderr(`version ${r.version}\n`); }
        await s.close(); return 0;
      }
      case "grep": {
        const pattern = rest[0]; if (!pattern) throw err("USAGE", "grep <pattern> [<alias>:<dir>]");
        const { s, rel } = await openSession(rest[1] ?? (args.f.vault ? "" : undefined));
        out(await s.searchGrep(pattern, { path: rel || undefined, regex: args.f.regex === true, icase: args.f["ignore-case"] === true, context: Number(args.f.context ?? 0), max: Number(args.f.max ?? 2000) }));
        await s.close(); return 0;
      }
      case "write": { needTarget(); const { s, rel } = await openSession(target); const o = wopts(); if (!o.base) { await noBase(s, rel!); o.createOnly = true; } out(await s.write(rel!, { full: await content() }, o)); await s.close(); return 0; }
      case "edit": {
        needTarget(); const { s, rel } = await openSession(target);
        if (typeof args.f.old !== "string" || typeof args.f.new !== "string") throw err("USAGE", "edit <path> --old <text> --new <text> [--all]");
        const o = wopts(); if (!o.base) { await noBase(s, rel!); throw err("NOT_FOUND", `no such file: ${rel}`); }
        out(await s.write(rel!, { replace: [{ old: args.f.old, new: args.f.new, all: args.f.all === true }] }, o)); await s.close(); return 0;
      }
      case "patch-section": {
        needTarget(); const { s, rel } = await openSession(target);
        const o = wopts(); if (!o.base) { await noBase(s, rel!); throw err("NOT_FOUND", `no such file: ${rel}`); }
        out(await s.write(rel!, { section: { heading: String(args.f.heading), op: (args.f.op as "replace") ?? "replace", body: args.f.op === "delete" ? "" : await content() } }, o)); await s.close(); return 0;
      }
      case "append": {
        needTarget(); const { s, rel } = await openSession(target);
        const lines = (await content()).split("\n").filter((l) => l.trim() !== "");
        out(await s.appendJsonl(rel!, lines)); await s.close(); return 0;
      }
      case "csv-upsert": {
        needTarget(); const { s, rel } = await openSession(target);
        out(await s.write(rel!, { csvUpsert: { key: String(args.f.key), row: JSON.parse(await content()) as Record<string, string> | string[] } })); await s.close(); return 0;
      }
      case "propose": {
        needTarget(); const { s, rel } = await openSession(target);
        const exists = await s.readFile(rel!).then(() => true, () => false);
        out(exists ? await s.proposeEdit(rel!, { full: await content() }) : await s.proposeFile(rel!, await content())); await s.close(); return 0;
      }
      case "mv": { needTarget(); const { s, rel } = await openSession(target); const to = rest[1]?.replace(/^[a-z0-9][a-z0-9_-]{0,63}:/, ""); if (!to) throw err("USAGE", "mv <from> <to>"); out(await s.moveFile(rel!, to)); await s.close(); return 0; }
      case "rm": { needTarget(); const { s, rel } = await openSession(target); out(await s.deleteFile(rel!)); await s.close(); return 0; }
      case "restore": { needTarget(); const { s, rel } = await openSession(target); if (typeof args.f.to !== "string") throw err("USAGE", "restore <path> --to <version>"); out(await s.restoreFile(rel!, args.f.to)); await s.close(); return 0; }
      case "presence": { needTarget(); const { s, rel } = await openSession(target); out(await s.setPresence(rel!)); await s.close(); return 0; }
      case "watch": case "wait": {
        const { s } = await openSession(target ?? (args.f.vault ? "" : undefined));
        s.start();
        const timeout = args.f.timeout !== undefined ? Number(args.f.timeout) * 1000 : cmd === "wait" ? 60_000 : Infinity;
        const deadline = Date.now() + timeout;
        let cursor: string | undefined;
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) { await s.close(); if (cmd === "wait") throw err("TIMEOUT", "no matching event before --timeout"); return 0; }
          const r = await s.watchEvents({ cursor, origin: (args.f.origin as "human" | "any") ?? "human", steerUnverified: args.f["steer-unverified"] === true, timeoutMs: Math.min(left, 25_000) });
          cursor = r.cursor;
          for (const ev of r.events) {
            if (cmd === "wait") {
              if (typeof args.f.path === "string" && !("path" in ev && ev.path === args.f.path)) continue;
              if (typeof args.f["handoff-to"] === "string" && !(ev.type === "handoff" && ev.line.to === args.f["handoff-to"])) continue;
              out(eventJson(ev)); await s.close(); return 0;
            }
            out(eventJson(ev));
          }
        }
      }
      case "handoff": {
        const { s } = await openSession(target ?? (args.f.vault ? "" : undefined));
        const paths = typeof args.f.paths === "string" ? args.f.paths.split(",").map((p) => p.trim().replace(/^[a-z0-9][a-z0-9_-]{0,63}:/, "")).filter(Boolean) : [];
        out(await s.handoffSignal({ to: args.f.to as string, paths, note: args.f.note as string })); await s.close(); return 0;
      }
      case "claim": case "renew": {
        const id = String(args.f.id ?? rest[0] ?? ""); if (!id) throw err("USAGE", `${cmd} --id <handoff_id>`);
        const { s } = await openSession(rest[1] ?? (args.f.vault ? "" : undefined));
        if (cmd === "claim") out(await s.claimHandoff(id, args.f.lease !== undefined ? Number(args.f.lease) : undefined));
        else { await s.claimHandoff(id).catch(() => undefined); out(await s.renewClaim(id)); }
        await s.close(); return 0;
      }
      case undefined: case "help": case "--help":
        out("obmp-agent <add|list|remove|status|setup|mount|mount-native|mcp|ls|read|grep|write|edit|patch-section|append|csv-upsert|propose|mv|rm|watch|wait|presence|handoff|claim|renew|restore|doctor> ...");
        return cmd ? 0 : 2;
      default: throw err("USAGE", `unknown command ${cmd}`);
    }
  } catch (e) {
    if (e instanceof AgentError || e instanceof Error) return fail(e);
    return fail(e);
  }
}

/** Client setup lines (4.4, [O 2.7]): each references an alias, a vault folder or a key file mount, never key text. */
export function setupLines(client: string, alias: string | undefined, vault: string | undefined, home: string): string {
  const name = `obsidian-${alias ?? "vault"}`;
  const args = alias ? ["mcp", alias] : ["mcp", "--vault", vault!];
  const q = (s: string) => JSON.stringify(s);
  switch (client) {
    case "claude": return `claude mcp add ${name} -- obmp-agent ${args.map((a) => (/^[\w./-]+$/.test(a) ? a : q(a))).join(" ")}`;
    case "codex": return `[mcp_servers.${q(name)}]\ncommand = "obmp-agent"\nargs = [${args.map(q).join(", ")}]`;
    case "cursor": return JSON.stringify({ mcpServers: { [name]: { command: "obmp-agent", args } } }, null, 2);
    case "opencode": return JSON.stringify({ mcp: { [name]: { type: "local", command: ["obmp-agent", ...args] } } }, null, 2);
    case "folder": return alias ? `obmp-agent mount ${alias} <dir>` : `obmp-agent mount-native ${q(vault!)}`;
    case "docker": {
      if (!alias) return `docker run --rm -i -v ${q(vault!)}:/vault ghcr.io/abhaymettu/obmp-agent mcp --vault /vault`;
      return `docker run --rm -i -v ${q(keyPath(home, alias))}:/run/secrets/obmp_key:ro ghcr.io/abhaymettu/obmp-agent mcp`;
    }
  }
  throw err("USAGE", `unknown client ${client}: claude, codex, cursor, opencode, folder or docker`);
}
