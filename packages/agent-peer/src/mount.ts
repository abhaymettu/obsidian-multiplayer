// `obmp-agent mount-native <vault_dir>` (UNIFIED-SPEC 3.5 rules that apply without a relay, 1.4): set protected files
// a-w on disk, keep doing so for new ones, and stream the vault's events as NDJSON. Temp-file staging is absorbed by
// the backend's watcher (STAGING_RE), echoes are classified by hash.
import { AR2_LIST, HANDOFFS, protectedVerdict } from "./convention/protected.js";
import { ignoredByDefault } from "./convention/ignore.js";
import type { BackendEvent, SyncBackend } from "./backend/types.js";
import type { NativeVaultBackend } from "./backend/native.js";
import type { Mutants } from "./mutants.js";

export async function lockProtected(b: NativeVaultBackend, mutant: Mutants = {}): Promise<string[]> {
  if (mutant.allowAgentProtectedPaths) return [];
  const pol = await b.policy();
  const ents = await b.jail.list("", true);
  const locked: string[] = [];
  for (const e of ents) {
    if (e.type !== "file" || e.path === HANDOFFS) continue;
    if (protectedVerdict(e.path, pol.slug, pol.protected.slice(AR2_LIST.length)).protected) { await b.jail.chmod(e.path, 0o444); locked.push(e.path); }
  }
  return locked;
}

export async function mountNative(b: NativeVaultBackend, o: { once?: boolean; emit: (ev: BackendEvent | Record<string, unknown>) => void; mutant?: Mutants; signal?: AbortSignal }): Promise<number> {
  const locked = await lockProtected(b, o.mutant);
  o.emit({ type: "mounted", backend: "native", root: b.jail.root, protected_locked: locked.length });
  if (o.once) { await b.close(); return 0; }
  const stop = () => void b.close();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  o.signal?.addEventListener("abort", stop);
  const pol = await b.policy();
  for await (const raw of b.watch()) {
    const ev = unignored(raw);
    if (!ev) continue;
    if (ev.type === "file" && ev.op !== "delete" && protectedVerdict(ev.path, pol.slug, pol.protected.slice(AR2_LIST.length)).protected && ev.path !== HANDOFFS) await b.jail.chmod(ev.path, 0o444).catch(() => undefined);
    o.emit(ev);
  }
  return 0;
}

/** `obmp-agent mount <alias> <dir>`: the engine keeps `dir` in sync with the share (NodeDiskPort); this streams the
 *  share's events as NDJSON until SIGINT or SIGTERM, then flushes and leaves. */
export async function mountObre(b: SyncBackend, o: { once?: boolean; emit: (ev: BackendEvent | Record<string, unknown>) => void; dir: string; signal?: AbortSignal }): Promise<number> {
  const id = await b.identity();
  o.emit({ type: "mounted", backend: b.kind, root: o.dir, room_prefix: id.roomPrefix ?? null, mode: id.mode });
  if (o.once) { await b.awaitDurable([]).catch(() => undefined); await b.close(); return 0; }
  const stop = () => void b.close();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  o.signal?.addEventListener("abort", stop);
  for await (const raw of b.watch()) { const ev = unignored(raw); if (ev) o.emit(ev); }
  return 0;
}

/** Paths on the default ignore list (keys, .env, credentials) never reach the agent's event stream: an event for one is
 *  dropped (steer events from a note under .git/ or .obsidian/ too, design-gate C34/C35), a rename onto one reads as a
 *  delete of the old path, and a rename off one as a create. */
export function unignored(ev: BackendEvent): BackendEvent | null {
  if (ev.type === "steer") return ignoredByDefault(ev.path) ? null : ev;
  if (ev.type !== "file") return ev;
  if (!ignoredByDefault(ev.path)) return ev.op === "rename" && ev.oldPath && ignoredByDefault(ev.oldPath) ? { ...ev, op: "create", oldPath: undefined } : ev;
  if (ev.op === "rename" && ev.oldPath && !ignoredByDefault(ev.oldPath)) return { ...ev, op: "delete", path: ev.oldPath, oldPath: undefined };
  return null;
}
