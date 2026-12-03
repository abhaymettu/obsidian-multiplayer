// Obsidian ports for the engine (SPEC 8): Vault API only, SecretStorage, IndexedDB, Blob-URL Worker
// (inside core), requestUrl/WebSocket transport.
import { type App, Notice, Platform, TFile, TFolder, normalizePath, requestUrl } from "obsidian";
import { guessVolume, type Volume } from "./volume-probe";
import { blake3 } from "@noble/hashes/blake3.js";
import { ignoredByDefault } from "@obsidian-mp/core/rules";
import type { DiskPort, HttpReq, HttpRes, KeyPort, StorePort, TransportPort } from "./api";
import { b64uDecode, b64uEncode } from "./shared/b64u";
import { openSocket } from "./shared/net";
export { browserClock, cryptoRandom } from "./shared/net";

export function h128(bytes: Uint8Array): Uint8Array {
  return blake3(bytes).subarray(0, 16);
}

function eq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function isText(path: string): boolean {
  return /\.(md|canvas|base|txt|json|css)$/i.test(path);
}

/** Private sentinel thrown inside Vault.process to abort a write (driver answer Q6). */
class Abort extends Error {}

export interface BacklinkHook {
  beforeRename(from: string): unknown;
  afterRename(ctx: unknown, from: string, to: string): Promise<void>;
}

/**
 * `editorOwns(path)`: the file is open in a bound editor. Its local edits reach the engine through the CM6 binding
 * and Obsidian's own save only persists the view (SPEC 6.3, 01 V3), so its `modify` events are not reported: a save
 * taken while remote text is still pending or held in the view (rAF batch, fence shield) would read as a local edit
 * deleting that text.
 */
export function vaultDiskPort(
  app: App,
  hook?: BacklinkHook,
  editorOwns: (path: string) => boolean = () => false,
  roots: () => string[] = () => [],
  volume: Volume = guessVolume(Platform),
): DiskPort {
  const vault = app.vault;
  // Defence in depth (core validates tree names too): every path core hands over must stay a share root or strictly
  // under one, before and after normalizePath; "..", a leading "/" or "\\", NUL and anything outside are refused.
  const inShare = (raw: string): string => {
    const p = normalizePath(raw);
    const bad = !raw || raw.includes("\0") || /^[/\\]/.test(raw) || raw.split(/[/\\]/).some((s) => s === "..") || p.split("/").some((s) => s === "..");
    if (bad || !roots().some((r) => r !== "" && (p === r || p.startsWith(r + "/")))) throw new Error(`obsidian-multiplayer: path outside every share root refused: ${JSON.stringify(raw)}`);
    return p;
  };
  const ensureFolder = async (path: string) => {
    const dir = path.split("/").slice(0, -1).join("/");
    if (!dir || vault.getAbstractFileByPath(dir)) return;
    await ensureFolder(dir);
    await vault.createFolder(dir).catch(() => undefined);
  };
  return {
    caseInsensitive: volume.caseInsensitive,   // P0-8: from the boot probe (volume-probe.ts), Android included
    normInsensitive: volume.normInsensitive,
    illegalChars: Platform.isWin ? /[<>:"/\\|?*\0]/ : /[\0/]/,
    async list(prefix) {
      const p = inShare(prefix);
      return vault
        .getFiles()
        .filter((f) => (f.path === p || f.path.startsWith(p + "/")) && !ignoredByDefault(f.path))   // C35: every agent holds the room key
        .map((f) => ({ path: f.path, size: f.stat.size, mtimeNs: BigInt(Math.round(f.stat.mtime)) * 1_000_000n }));
    },
    async exists(path) {
      const p = inShare(path);
      return !!vault.getAbstractFileByPath(p) || (await vault.adapter.exists(p).catch(() => false));
    },
    async read(path) {
      const f = vault.getAbstractFileByPath(inShare(path));
      if (!(f instanceof TFile)) return null;
      return new Uint8Array(await vault.readBinary(f));
    },
    async process(path, expect, next) {
      const p = inShare(path);
      const f = vault.getAbstractFileByPath(p);
      if (!f) {
        if (expect) return "moved";
        await ensureFolder(p);
        if (isText(p)) {
          let s: string;
          try {
            s = dec.decode(next);
          } catch {
            await vault.createBinary(p, next.slice().buffer);
            return "written";
          }
          await vault.create(p, s);
        } else await vault.createBinary(p, next.slice().buffer);
        return "written";
      }
      if (!(f instanceof TFile) || !expect) return "moved";
      if (isText(p)) {
        let s: string | null;
        try {
          s = dec.decode(next);
        } catch {
          s = null;
        }
        if (s != null) {
          const text = s;
          try {
            await vault.process(f, (cur) => {
              if (!eq(h128(enc.encode(cur)), expect)) throw new Abort();
              return text;
            });
            return "written";
          } catch (e) {
            if (e instanceof Abort) return "moved";
            throw e;
          }
        }
      }
      const cur = new Uint8Array(await vault.readBinary(f));
      if (!eq(h128(cur), expect)) return "moved";
      await vault.modifyBinary(f, next.slice().buffer);
      return "written";
    },
    async rename(from, to) {
      const src = inShare(from);
      const dst = inShare(to);
      const f = vault.getAbstractFileByPath(src);
      if (!f) return;
      const ctx = hook?.beforeRename(f.path);
      await ensureFolder(dst);
      await vault.rename(f, dst); // Vault.rename only: no link-update modal (01 V4)
      await hook?.afterRename(ctx, from, dst);
    },
    async trash(path) {
      const f = vault.getAbstractFileByPath(inShare(path));
      if (f) await app.fileManager.trashFile(f);   // the user's deleted-files setting decides where it goes
    },
    watch(cb) {
      // C35: default-ignored files (keys, .env*, credentials) never enter a share; a rename across the line is a
      // delete of the old name or a create of the new one
      const hid = ignoredByDefault;
      const refs = [
        vault.on("create", (f) => f instanceof TFile && !hid(f.path) && cb({ kind: "create", path: f.path })),
        vault.on("modify", (f) => f instanceof TFile && !hid(f.path) && !editorOwns(f.path) && cb({ kind: "modify", path: f.path })),
        vault.on("delete", (f) => !hid(f.path) && cb({ kind: "delete", path: f.path })),
        vault.on("rename", (f, oldPath) => {
          if (hid(f.path)) { if (!hid(oldPath)) cb({ kind: "delete", path: oldPath }); }
          else if (hid(oldPath)) { if (f instanceof TFile) cb({ kind: "create", path: f.path }); }
          else cb({ kind: "rename", path: f.path, oldPath });
        }),
      ];
      return () => refs.forEach((r) => vault.offref(r));
    },
  };
}

interface SecretStorageLike {
  setSecret(id: string, secret: string): void | Promise<void>;
  getSecret(id: string): string | null | Promise<string | null>;
}

/** KeyPort: app.secretStorage (1.11.4+), fallback vault-scoped localStorage. Never data.json (K1). */
export function obsidianKeyPort(app: App): KeyPort {
  const ss = (app as unknown as { secretStorage?: SecretStorageLike }).secretStorage;
  const id = (name: string) => "obmp-" + name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return {
    async get(name) {
      let v: string | null = null;
      if (ss) v = (await ss.getSecret(id(name))) ?? null;
      if (v == null) v = (app.loadLocalStorage(id(name)) as string | null) ?? null;
      return v == null || v === "" ? null : b64uDecode(v);
    },
    async set(name, value) {
      const s = b64uEncode(value);
      if (ss) {
        await ss.setSecret(id(name), s);
        return;
      }
      app.saveLocalStorage(id(name), s);
    },
  };
}

/** StorePort on IndexedDB `obmp-<vault id>`, one object store, self-healing on InvalidStateError (FM-13). */
export function idbStorePort(dbName: string, idb: IDBFactory = indexedDB): StorePort & { close(): void } {
  let dbp: Promise<IDBDatabase> | null = null;
  const open = () =>
    (dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = idb.open(dbName, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => {
        const db = r.result;
        db.onclose = () => {
          if (dbp) dbp = null;
        };
        db.onversionchange = () => {
          db.close();
          dbp = null;
        };
        resolve(db);
      };
      r.onerror = () => reject(r.error ?? new Error("IndexedDB open failed"));
    }));
  const k = (store: string, key: string) => `${store}/${key}`;
  const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const attempt = async () => {
      const db = await open();
      return new Promise<T>((resolve, reject) => {
        const tx = db.transaction("kv", mode);
        const req = f(tx.objectStore("kv"));
        req.onsuccess = () => resolve(req.result as T);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
    };
    try {
      return await attempt();
    } catch (e) {
      const n = (e as DOMException)?.name;
      if (n !== "InvalidStateError" && n !== "TransactionInactiveError") throw e;
      dbp = null;
      return attempt();
    }
  };
  return {
    async get(store, key) {
      const v = await run<ArrayBuffer | Uint8Array | undefined>("readonly", (s) => s.get(k(store, key)));
      return v == null ? null : v instanceof Uint8Array ? v : new Uint8Array(v);
    },
    async put(store, key, v) {
      await run("readwrite", (s) => s.put(v.slice(), k(store, key)));
    },
    async del(store, key) {
      await run("readwrite", (s) => s.delete(k(store, key)));
    },
    async reopen() {
      const old = dbp;
      dbp = null;
      try {
        (await old)?.close();
      } catch {
        /* already closed */
      }
      await open();
    },
    close() {
      void dbp?.then((d) => d.close());
      dbp = null;
    },
  };
}

export function obsidianTransport(): TransportPort {
  return {
    open: openSocket,
    async http(req: HttpReq): Promise<HttpRes> {
      const r = await requestUrl({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body ? req.body.slice().buffer : undefined,
        contentType: req.headers["Content-Type"] ?? req.headers["content-type"],
        throw: false,
      });
      return { status: r.status, headers: r.headers, body: new Uint8Array(r.arrayBuffer) };
    },
  };
}

export function notify(msg: string): void {
  new Notice(msg);
}

export { TFolder };
