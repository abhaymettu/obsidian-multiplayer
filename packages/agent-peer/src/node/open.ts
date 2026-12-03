// `obmp-agent mount <alias> <dir>`, `mcp <alias>` and `<alias>:<path>` commands over a real relay (UNIFIED-SPEC 1.3,
// 3.5): one core Engine per alias with Node ports, its state under OBMP_HOME/obre/<alias>/ (0700), the share mounted
// onto `dir` (or the alias's own cache folder) through the jailed NodeDiskPort.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { claimLink, createEngine } from "../../../core/src/engine.js";
import type { Engine, ShareHandle } from "../../../core/src/ports.js";
import { parseInvite } from "../../../core/src/crypto/obre1.js";
import { decodeCapCert } from "../../../core/src/wire/index.js";
import { b64u } from "../../../core/src/util/bytes.js";
import { ObreSyncBackend } from "../backend/obre.js";
import { err } from "../errors.js";
import { keyPath, loadAliasKey, storeKey } from "../keystore.js";
import type { Mutants } from "../mutants.js";
import { NodeDiskPort, nodeClock, nodeKeyPort, nodeRandom, nodeStorePort, nodeTransport } from "./ports.js";
import { setTimeout, clearTimeout } from "node:timers";

export const DEFAULT_RELAY = "https://mp-relay.abhaymettu.com";
export const wsBase = (url: string) => url.trim().replace(/^http(s?):/, "ws$1:").replace(/\/+$/, "");
const ROOT = "share";

export interface ObreOpen { backend: ObreSyncBackend; engine: Engine; share: ShareHandle; disk: NodeDiskPort; dir: string; dispose(): Promise<void> }

export async function openObre(o: { alias: string; key: string; home: string; slug: string; relay?: string; dir?: string; mutant?: Mutants; onSocket?: () => void; joinTimeoutMs?: number; onKey?: (k: string) => void }): Promise<ObreOpen> {
  let inv;
  try { inv = parseInvite(o.key); } catch { throw err("KEY_REJECTED", "not an Obsidian Multiplayer key (expected a link with #v1. or an i1. invite)"); }
  const leaf = decodeCapCert(inv.body.certs[0]);
  const now = Math.floor(Date.now() / 1000);
  if (leaf.expiresAt !== 0n && Number(leaf.expiresAt) <= now) throw err("KEY_EXPIRED", `key ${o.alias} expired ${new Date(Number(leaf.expiresAt) * 1000).toISOString()}; ask the sponsor for a new one`);
  // engine state is per (alias, folder): a share's saved docs must never meet a different folder, where every file it
  // remembers would look deleted. One-shot commands and mcp share the alias's cache folder.
  const aliasDir = path.join(o.home, "obre", o.alias);
  fs.mkdirSync(aliasDir, { recursive: true, mode: 0o700 }); fs.chmodSync(aliasDir, 0o700);
  const dir = path.resolve(o.dir ?? path.join(aliasDir, "cache"));
  fs.mkdirSync(dir, { recursive: true });
  const state = path.join(aliasDir, o.dir ? "mount-" + createHash("sha256").update(fs.realpathSync(dir)).digest("hex").slice(0, 16) : "cache-state");
  const unlock = acquireStateLock(state);
  try { rebuildIfDiverged(state, dir, o.dir !== undefined); } catch (e) { unlock(); throw e; }
  const disk = new NodeDiskPort(dir, ROOT);
  const transport = nodeTransport({ onSocket: o.onSocket });
  const engine = createEngine({
    disk, transport, keys: nodeKeyPort(path.join(state, "keys")), store: nodeStorePort(path.join(state, "store")),
    clock: nodeClock, random: nodeRandom, platform: "node", relayUrl: wsBase(o.relay || DEFAULT_RELAY), deviceName: o.slug, agent: o.slug,
  });
  const dispose = async () => { await engine.dispose().catch(() => undefined); unlock(); };
  let share: ShareHandle;
  try {
    share = await engine.mountShare(await openedKey(o, transport), ROOT);
    if (share.state === "offline") await engine.resume();   // a share restored from saved state reconnects on resume (as the plugin's start)
    await waitLive(engine, share, o.joinTimeoutMs ?? 20_000, o.relay || DEFAULT_RELAY);
  } catch (e) {
    await dispose();
    const m = (e as Error).message ?? String(e);
    if ((e as { code?: string }).code) throw e;
    if (/revoked/i.test(m)) throw err("KEY_REVOKED", `key ${o.alias} was revoked; ask the sponsor for a new one`);
    throw err("OFFLINE", `could not join through ${new URL(wsBase(o.relay || DEFAULT_RELAY).replace(/^ws/, "http")).host}: ${m}`);
  }
  const backend = new ObreSyncBackend({
    engine, share, root: ROOT, slug: o.slug, capIdB64u: b64u(leaf.capId), expiresAt: leaf.expiresAt, mutant: o.mutant,
    onDiverged: (detail) => { try { fs.writeFileSync(path.join(state, DIVERGED_MARK), detail + "\n", { mode: 0o600 }); } catch { /* the in-process refusal still holds */ } },
    files: { rename: (a, b) => disk.rename(`${ROOT}/${a}`, `${ROOT}/${b}`), trash: (p) => disk.trash(`${ROOT}/${p}`), exists: (p) => disk.exists(`${ROOT}/${p}`) },
  });
  const close = backend.close.bind(backend);
  // leave only after every local change is sequenced (bounded), so a one-shot write is never stranded in the outbox
  backend.close = async () => { await close(); await Promise.race([share.awaitAck().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000).unref())]); await dispose(); };
  return { backend, engine, share, disk, dir, dispose };
}

const DIVERGED_MARK = "DIVERGED";

/** B5: an unopened Editor key is a single-use link. The first use of an alias opens it once, and the opened key (real
 *  kEpoch and link seed) replaces the stored one, so mount, one-shot commands and mcp (each its own engine state) all
 *  reuse it. When the box is already spent: a concurrent first use may have stored the opened key; otherwise the
 *  original key goes to mountShare, which returns a share restored from saved state and refuses a fresh one. */
async function openedKey(o: { alias: string; key: string; home: string; relay?: string; onKey?: (k: string) => void }, t: ReturnType<typeof nodeTransport>): Promise<string> {
  const stored = () => { try { return loadAliasKey(o.home, o.alias); } catch { return null; } };
  let key: string;
  try { key = await claimLink(t, wsBase(o.relay || DEFAULT_RELAY), o.key); } catch { const now = stored(); return now && now !== o.key ? (o.onKey?.(now), now) : o.key; }
  if (key !== o.key) {
    o.onKey?.(key);
    if (fs.existsSync(keyPath(o.home, o.alias)) && stored() === o.key) storeKey(o.home, o.alias, key, true);
  }
  return key;
}

/** C8 (SPEC 2.6): a replica the room refused an own entry from rebuilds from the room (checkpoint plus accepted log):
 *  its saved engine state goes, and with it the refused change and the replica peer. The cache folder is only a
 *  mirror of that state and is emptied too. A mounted folder is the person's own: it is never emptied here, so the
 *  open is refused until they move it aside. Device keys stay. */
export function rebuildIfDiverged(state: string, dir: string, mounted: boolean): void {
  const mark = path.join(state, DIVERGED_MARK);
  if (!fs.existsSync(mark)) return;
  const why = fs.readFileSync(mark, "utf8").trim();
  if (mounted) throw err("DIVERGED", `the room refused this agent's own change (${why}); move ${dir} aside and mount the key again into an empty folder`);
  fs.rmSync(path.join(state, "store"), { recursive: true, force: true });
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  fs.rmSync(mark);
}

function waitLive(engine: Engine, share: ShareHandle, ms: number, relay: string): Promise<void> {
  // bootSync: the first catch-up of this engine instance (firstSync alone resolves at once for an already joined share)
  const boot = (share as unknown as { bootSync?: Promise<void> }).bootSync;
  return new Promise((resolve, reject) => {
    boot?.then(() => { done(); resolve(); }, (e: unknown) => { done(); reject(e instanceof Error ? e : new Error(String(e))); });
    let revoked = false;
    const offA = engine.on("alert", (e) => { if (e.type === "alert" && e.alert.roomIdB64u === share.roomIdB64u && e.alert.code === "REVOKED") revoked = true; });
    const offS = engine.on("status", (e) => {
      if (e.type !== "status" || e.roomIdB64u !== share.roomIdB64u) return;
      if (e.state === "live") { done(); resolve(); }
      else if (e.state === "detached") { done(); reject(revoked ? err("KEY_REVOKED", "this agent key was revoked; ask the sponsor for a new one") : err("OFFLINE", "the relay refused this share")); }
    });
    const t = setTimeout(() => { done(); reject(err("OFFLINE", `relay unreachable or slow: no catch-up from ${relay} within ${Math.round(ms / 1000)} s`)); }, ms);
    const done = () => { clearTimeout(t); offA(); offS(); };
  });
}

/** one owner process per state folder (4.3): an O_EXCL lock with the owner's pid; a dead owner's lock is taken over.
 *  Two processes on one replica would share its agent peer id and reuse Loro op ids. */
export function acquireStateLock(dir: string): () => void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = path.join(dir, "owner.lock");
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid })); fs.closeSync(fd);
      return () => { try { if ((JSON.parse(fs.readFileSync(p, "utf8")) as { pid?: number }).pid === process.pid) fs.unlinkSync(p); } catch { /* gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = 0;
      try { pid = Number((JSON.parse(fs.readFileSync(p, "utf8")) as { pid?: number }).pid) || 0; } catch { /* torn: treat as dead */ }
      let alive = false;
      if (pid > 0) try { process.kill(pid, 0); alive = true; } catch (k) { alive = (k as NodeJS.ErrnoException).code === "EPERM"; }
      if (alive) throw err("OWNER_BUSY", `another obmp-agent process (pid ${pid}) is the owner of this share's state; run commands through it or stop it first`);
      fs.rmSync(p, { force: true });
    }
  }
  throw err("OWNER_BUSY", "could not take the share's owner lock");
}
