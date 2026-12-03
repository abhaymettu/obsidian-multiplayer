// Production Node ports for the core Engine (UNIFIED-SPEC 1.3): the mount folder as a DiskPort through the O_NOFOLLOW
// jail, keys and engine state as 0600 files under OBMP_HOME, the relay over Node's global WebSocket and node:http(s).
// No native modules: Node 22+ ships WebSocket and recursive fs.watch on macOS, Linux and Windows.
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { webcrypto } from "node:crypto";
import type { ClockPort, DiskPort, HttpReq, HttpRes, KeyPort, RandomPort, Socket, StorePort, TransportPort } from "../../../core/src/ports.js";
import { H128 } from "../../../core/src/crypto/primitives.js";
import { VaultJail } from "../ports/jail.js";
import { nodeHttp } from "./http.js";
import { ignoredByDefault } from "../convention/ignore.js";
import { STAGING_RE } from "../backend/native.js";
import { setTimeout, clearTimeout } from "node:timers";

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const fileName = (s: string) => Buffer.from(s, "utf8").toString("base64url") || "_";

/** a 0700 folder of 0600 files, one per name; never world or group readable */
class FileMap {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }
  private p(k: string) { return path.join(this.dir, fileName(k)); }
  async get(k: string): Promise<Uint8Array | null> {
    try { return new Uint8Array(await fsp.readFile(this.p(k))); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  }
  async put(k: string, v: Uint8Array): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.p(k) + `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await fsp.writeFile(tmp, v, { mode: 0o600, flag: "wx" });
    await fsp.rename(tmp, this.p(k));
  }
  async del(k: string): Promise<void> { await fsp.rm(this.p(k), { force: true }); }
}

export function nodeKeyPort(dir: string): KeyPort {
  const m = new FileMap(dir);
  return { get: (n) => m.get(n), set: (n, v) => m.put(n, v) };
}
export function nodeStorePort(dir: string): StorePort {
  const maps = new Map<string, FileMap>();
  const of = (s: string) => { let m = maps.get(s); if (!m) { m = new FileMap(path.join(dir, fileName(s))); maps.set(s, m); } return m; };
  return { get: (s, k) => of(s).get(k), put: (s, k, v) => of(s).put(k, v), del: (s, k) => of(s).del(k), reopen: async () => {} };
}
// DiskPort.illegalChars: Windows refuses C0 controls (U+0000 to U+001F) and \ : * ? " < > | in names, POSIX only NUL.
// \p{Cc} also holds DEL and the C1 controls (U+007F to U+009F), which Windows allows, so the lookahead leaves them out.
const ILLEGAL_WIN32 = /(?![\x7F-\x9F])[\p{Cc}\\:*?"<>|]/u;
const ILLEGAL_POSIX = /\0/;
export const nodeClock: ClockPort = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
export const nodeRandom: RandomPort = { fill: (b) => void webcrypto.getRandomValues(b as Uint8Array<ArrayBuffer>) };

export function nodeTransport(o: { onSocket?: () => void } = {}): TransportPort {
  return {
    open(url: string): Promise<Socket> {
      const WS = typeof WebSocket === "function" ? WebSocket : undefined;
      if (!WS) return Promise.reject(new Error("this Node has no global WebSocket; obmp-agent needs Node 22 or newer"));
      o.onSocket?.();
      return new Promise((resolve, reject) => {
        const ws = new WS(url); ws.binaryType = "arraybuffer";
        const msg: Array<(f: Uint8Array) => void> = [], closed: Array<(c: number) => void> = [];
        ws.addEventListener("message", (e) => { if (typeof e.data === "string") return; const f = new Uint8Array(e.data as ArrayBuffer); for (const cb of msg) cb(f); });
        ws.addEventListener("close", (e) => { for (const cb of closed) cb(e.code); });
        const s: Socket = {
          send: (f) => ws.send(f), close: (c) => ws.close(c ?? 1000),
          onMessage: (cb) => void msg.push(cb), onClose: (cb) => void closed.push(cb),
          get open() { return ws.readyState === WS.OPEN; },
        };
        ws.addEventListener("open", () => resolve(s), { once: true });
        ws.addEventListener("error", () => reject(new Error(`relay unreachable: ${new URL(url).host}`)), { once: true });
      });
    },
    async http(req: HttpReq): Promise<HttpRes> {
      const r = await nodeHttp(req.url, { method: req.method, headers: req.headers, body: req.body });
      if (r.status >= 300 && r.status < 400) throw new Error(`relay redirected (HTTP ${r.status}); redirects are refused`);
      return r;
    },
  };
}

/**
 * The mount folder `dir` as the engine's disk, seen by the engine under the share root `prefix` ("share/Notes/a.md" is
 * `dir/Notes/a.md`). Every access goes through VaultJail (lstat each component, O_NOFOLLOW, inode compare): a symlink
 * in the folder is never followed, listed or synced. Default ignores (convention/ignore.ts: app folders, .env*, keys, credential files)
 * and our temp files never reach the engine. Deletes go to `dir/.trash/` as Obsidian's do.
 */
export class NodeDiskPort implements DiskPort {
  readonly jail: VaultJail;
  readonly caseInsensitive = process.platform === "darwin" || process.platform === "win32";
  readonly illegalChars = process.platform === "win32" ? ILLEGAL_WIN32 : ILLEGAL_POSIX;
  private known = new Map<string, string>();   // rel -> "size:mtimeNs" of the last state the engine was told about
  readonly dir: string; readonly prefix: string;
  constructor(dir: string, prefix: string) { this.dir = dir; this.prefix = prefix; this.jail = new VaultJail(dir); }

  private rel(p: string): string | null {
    if (p === this.prefix) return "";
    return p.startsWith(this.prefix + "/") ? p.slice(this.prefix.length + 1) : null;
  }
  private outer(rel: string): string { return rel ? `${this.prefix}/${rel}` : this.prefix; }
  private skip(rel: string): boolean { return ignoredByDefault(rel) || STAGING_RE.test(rel); }

  async list(prefix: string) {
    const r = this.rel(prefix.replace(/\/+$/, ""));
    if (r === null) return [];
    const ents = await this.jail.list(r, true).catch(() => []);
    const out: Array<{ path: string; size: number; mtimeNs: bigint }> = [];
    for (const e of ents) {
      if (e.type !== "file" || this.skip(e.path)) continue;
      this.known.set(e.path, `${e.size}:${e.mtimeNs}`);
      out.push({ path: this.outer(e.path), size: e.size, mtimeNs: e.mtimeNs });
    }
    return out;
  }
  async exists(p: string): Promise<boolean> {
    const r = this.rel(p.replace(/\/+$/, "")); if (r === null) return false;
    return r === "" ? fsp.stat(this.dir).then(() => true, () => false) : this.jail.exists(r).catch(() => false);
  }
  async read(p: string): Promise<Uint8Array | null> {
    const r = this.rel(p); if (r === null || this.skip(r)) return null;
    return this.jail.readFile(r).catch((e) => { if ((e as { code?: string }).code === "NOT_FOUND") return null; throw e; });
  }
  async process(p: string, expectH128: Uint8Array | null, next: Uint8Array): Promise<"written" | "moved"> {
    const r = this.rel(p); if (r === null || r === "" || this.skip(r)) throw new Error(`outside the mount: ${p}`);
    const res = await this.jail.swapWrite(r, next, (cur) => (expectH128 === null ? cur === null : cur !== null && eq(H128(cur), expectH128)));
    if (res === "stale") return "moved";
    const st = await this.jail.lstat(r); if (st) this.known.set(r, `${st.size}:${st.mtimeNs}`);
    return "written";
  }
  async rename(from: string, to: string): Promise<void> {
    const a = this.rel(from), b = this.rel(to); if (!a || !b) throw new Error(`outside the mount: ${from} -> ${to}`);
    await this.jail.rename(a, b);
    for (const k of [...this.known.keys()]) if (k === a || k.startsWith(a + "/")) { this.known.set(b + k.slice(a.length), this.known.get(k)!); this.known.delete(k); }
  }
  async trash(p: string): Promise<void> {
    const r = this.rel(p); if (!r) throw new Error(`outside the mount: ${p}`);
    let to = `.trash/${r}`;
    for (let i = 1; await this.jail.exists(to); i++) to = `.trash/${r.replace(/(\.[^./]*)?$/, ` ${i}$1`)}`;
    await this.jail.rename(r, to);
    for (const k of [...this.known.keys()]) if (k === r || k.startsWith(r + "/")) this.known.delete(k);
  }

  watch(cb: (ev: { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string }) => void): () => void {
    const timers = new Map<string, NodeJS.Timeout>();
    let stopped = false;
    const settle = async (rel: string) => {
      if (stopped || this.skip(rel)) return;
      const st = await this.jail.lstat(rel).catch(() => null);
      if (st?.isFile()) {
        const sig = `${st.size}:${st.mtimeNs}`, had = this.known.get(rel);
        if (had === sig) return;
        this.known.set(rel, sig);
        cb({ kind: had === undefined ? "create" : "modify", path: this.outer(rel) });
      } else if (st?.isDirectory()) {
        for (const e of await this.jail.list(rel, true).catch(() => [])) if (e.type === "file") await settle(e.path);
      } else if (!st) {
        for (const k of [...this.known.keys()]) if (k === rel || k.startsWith(rel + "/")) { this.known.delete(k); cb({ kind: "delete", path: this.outer(k) }); }
      }   // a symlink: never followed, never synced
    };
    const w = fs.watch(this.jail.root, { recursive: true }, (_t, name) => {
      if (stopped || !name) return;
      const rel = String(name).split(path.sep).join("/").normalize("NFC");
      clearTimeout(timers.get(rel));
      timers.set(rel, setTimeout(() => { timers.delete(rel); void settle(rel); }, 40));
    });
    w.on("error", () => undefined);
    return () => { stopped = true; w.close(); for (const t of timers.values()) clearTimeout(t); timers.clear(); };
  }
}
