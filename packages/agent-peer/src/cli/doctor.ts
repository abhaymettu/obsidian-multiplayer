// `obmp-agent doctor` (UNIFIED-SPEC 4.2): environment and leak checks. A leak is any stored key (every encoding the
// redactor knows) or an unregistered key-shaped token found in OBMP_HOME config, shell history, MCP client config or
// Docker env files. Exit 12 on any leak. Findings name the file, never the secret.
import * as fs from "node:fs";
import * as path from "node:path";
import type { Redactor } from "../redact.js";
import { keyPath, listAliases } from "../keystore.js";
import { parseInvite } from "../../../core/src/crypto/obre1.js";
import { decodeCapCert } from "../../../core/src/wire/index.js";
import { ignoredByDefault } from "../convention/ignore.js";
import { nodeHttp } from "../node/http.js";

export interface DoctorReport {
  leaks: Array<{ file: string; what: string }>; warnings: string[];
  keys: Array<{ alias: string; mode: string; ok: boolean; expired?: boolean; expires?: string | null }>;
  relay?: { url: string; ok: boolean; error?: string }; vault?: { path: string; symlinks: number; hidden: number };
}

export async function doctor(o: { home: string; env: NodeJS.ProcessEnv; cwd: string; redactor: Redactor; vault?: string; relay?: string; online?: boolean; fetchMs?: number }): Promise<DoctorReport> {
  const r: DoctorReport = { leaks: [], warnings: [], keys: [] };
  const userHome = o.env.HOME ?? "";
  try { if ((fs.statSync(o.home).mode & 0o077) !== 0) r.warnings.push(`OBMP_HOME ${o.home} is open to other users; chmod 700 it`); } catch { /* no home yet */ }
  for (const a of listAliases(o.home)) {
    const st = fs.statSync(keyPath(o.home, a));
    const ok = (st.mode & 0o077) === 0;
    const k: DoctorReport["keys"][number] = { alias: a, mode: (st.mode & 0o777).toString(8), ok };
    try {
      const exp = decodeCapCert(parseInvite(fs.readFileSync(keyPath(o.home, a), "utf8").trim()).body.certs[0]).expiresAt;
      k.expires = exp === 0n ? null : new Date(Number(exp) * 1000).toISOString();
      k.expired = exp !== 0n && Number(exp) * 1000 <= Date.now();
      if (k.expired) r.warnings.push(`key ${a} expired ${k.expires}; ask its sponsor for a new key, then obmp-agent remove ${a} && obmp-agent add ${a} --stdin`);
    } catch { r.warnings.push(`key ${a} does not parse as an Obsidian Multiplayer key; remove it and add it again`); }
    r.keys.push(k);
    if (!ok) r.warnings.push(`key file for ${a} is readable by others; chmod 600 it`);
  }
  if (o.online) {
    const base = (o.relay || o.env.OBMP_RELAY || "https://mp-relay.abhaymettu.com").trim().replace(/^ws(s?):/, "http$1:").replace(/\/+$/, "");
    try {
      const res = await nodeHttp(`${base}/v1/health`, { timeoutMs: o.fetchMs ?? 5000 });
      r.relay = res.status >= 200 && res.status < 300 ? { url: base, ok: true } : { url: base, ok: false, error: `relay answered HTTP ${res.status}` };
    } catch (e) { r.relay = { url: base, ok: false, error: `relay unreachable: ${(e as Error).cause ? String(((e as Error).cause as Error).message ?? (e as Error).cause) : (e as Error).message}` }; }
    if (!r.relay.ok) r.warnings.push(`${r.relay.error} (${base}); check the URL, your network, or self-host one (relay/SELF-HOST.md)`);
  }
  if (o.vault) {
    let symlinks = 0, hidden = 0;
    const walk = (abs: string, rel: string, depth: number) => {
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (ignoredByDefault(p)) { hidden++; continue; }
        if (e.isSymbolicLink()) { symlinks++; if (symlinks <= 5) r.warnings.push(`${p} is a symlink: agents never follow or sync it`); }
        else if (e.isDirectory() && depth > 0) walk(path.join(abs, e.name), p, depth - 1);
      }
    };
    walk(o.vault, "", 32);
    if (symlinks > 5) r.warnings.push(`${symlinks - 5} more symlinks are skipped the same way`);
    r.vault = { path: o.vault, symlinks, hidden };
  }
  if (o.env.OBMP_KEY) r.warnings.push("OBMP_KEY is set: the key is visible in /proc/<pid>/environ; prefer OBMP_KEY_FILE or a stored alias");
  const candidates = new Set<string>();
  const addDir = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0 && e.name !== "agents" && e.name !== "native" && e.name !== "replicas" && e.name !== "obre") addDir(p, depth - 1);
      else if (e.isFile()) candidates.add(p);
    }
  };
  addDir(o.home, 2);
  for (const f of [".bash_history", ".zsh_history", ".local/share/fish/fish_history", ".claude.json", ".cursor/mcp.json", ".codex/config.toml", ".docker/config.json"]) if (userHome) candidates.add(path.join(userHome, f));
  for (const f of [".mcp.json", ".env", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "Dockerfile", ".claude/settings.json", ".claude/settings.local.json"]) candidates.add(path.join(o.cwd, f));
  if (o.env.HISTFILE) candidates.add(o.env.HISTFILE);
  for (const f of candidates) {
    let txt: string;
    try { const st = fs.statSync(f); if (!st.isFile() || st.size > 32 * 1024 * 1024) continue; txt = fs.readFileSync(f, "utf8"); } catch { continue; }
    if (o.redactor.leaks(txt)) r.leaks.push({ file: f, what: "key material" });
  }
  return r;
}
