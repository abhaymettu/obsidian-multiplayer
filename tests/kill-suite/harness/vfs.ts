// Virtual file system implementing DiskPort (SPEC 13 harness): case folding, illegal characters, async watch
// events for every write (plugin or external), CAS process() that returns "moved" on hash mismatch, torn writes.
import type { DiskPort } from "@obsidian-mp/core";
import { H128 as h128 } from "@obsidian-mp/core/crypto";

const H128 = h128;
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
type Ev = { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string };

export interface VfsOptions { caseInsensitive?: boolean; illegalChars?: RegExp; now?: () => number }

export class VirtualFS implements DiskPort {
  readonly caseInsensitive: boolean;
  readonly illegalChars: RegExp;
  files = new Map<string, { path: string; bytes: Uint8Array; mtimeNs: bigint }>();
  trashed: Array<{ path: string; bytes: Uint8Array }> = [];
  listeners = new Set<(ev: Ev) => void>();
  /** counters of calls that change disk, by origin */
  stats = { process: 0, written: 0, moved: 0, rename: 0, trash: 0, external: 0 };
  log: Array<{ op: string; path: string; t: number }> = [];
  private tear = new Map<string, number>();
  private tick = 0n;
  private now: () => number;
  constructor(o: VfsOptions = {}) {
    this.caseInsensitive = o.caseInsensitive ?? false;
    this.illegalChars = o.illegalChars ?? /[\u0000]/;
    this.now = o.now ?? (() => 0);
  }
  key(path: string) { const n = path.normalize("NFC"); return this.caseInsensitive ? n.toLowerCase() : path; }
  private emit(ev: Ev) { queueMicrotask(() => { for (const l of [...this.listeners]) l(ev); }); }
  private check(path: string) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (this.illegalChars.test(name)) throw new Error(`illegal file name: ${path}`);
  }
  private put(path: string, bytes: Uint8Array): "create" | "modify" {
    this.check(path);
    const k = this.key(path); const had = this.files.get(k);
    this.files.set(k, { path: had ? had.path : path, bytes: bytes.slice(), mtimeNs: ++this.tick });
    return had ? "modify" : "create";
  }

  // ---------- DiskPort ----------
  async list(prefix: string) {
    const out: Array<{ path: string; size: number; mtimeNs: bigint }> = [];
    const kp = this.caseInsensitive ? prefix.normalize("NFC").toLowerCase() : prefix;
    for (const [k, f] of this.files) if (k.startsWith(kp)) out.push({ path: f.path, size: f.bytes.length, mtimeNs: f.mtimeNs });
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }
  async read(path: string) { return this.files.get(this.key(path))?.bytes.slice() ?? null; }
  async process(path: string, expectH128: Uint8Array | null, next: Uint8Array): Promise<"written" | "moved"> {
    this.stats.process++;
    const cur = this.files.get(this.key(path));
    if (expectH128 === null ? cur !== undefined : !cur || !eq(H128(cur.bytes), expectH128)) { this.stats.moved++; return "moved"; }
    const n = this.tear.get(this.key(path));
    if (n !== undefined) {
      this.tear.delete(this.key(path));
      this.put(path, next.slice(0, n));
      throw new Error(`torn write at ${n} bytes (crash)`);
    }
    const kind = this.put(path, next);
    this.stats.written++; this.log.push({ op: "write", path, t: this.now() });
    this.emit({ kind, path });
    return "written";
  }
  async rename(from: string, to: string) {
    const f = this.files.get(this.key(from)); if (!f) throw new Error(`rename: no such file ${from}`);
    this.check(to);
    if (this.files.has(this.key(to)) && this.key(to) !== this.key(from)) throw new Error(`rename: destination exists ${to}`);
    this.files.delete(this.key(from));
    this.files.set(this.key(to), { path: to, bytes: f.bytes, mtimeNs: ++this.tick });
    this.stats.rename++; this.log.push({ op: "rename", path: `${from} -> ${to}`, t: this.now() });
    this.emit({ kind: "rename", path: to, oldPath: from });
  }
  async trash(path: string) {
    const f = this.files.get(this.key(path)); if (!f) return;
    this.files.delete(this.key(path)); this.trashed.push({ path: f.path, bytes: f.bytes });
    this.stats.trash++; this.log.push({ op: "trash", path, t: this.now() });
    this.emit({ kind: "delete", path: f.path });
  }
  watch(cb: (ev: Ev) => void) { this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }

  // ---------- test controls (another program writing the vault) ----------
  externalWrite(path: string, bytes: Uint8Array | string) {
    const b = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
    const kind = this.put(path, b); this.stats.external++; this.log.push({ op: "ext-write", path, t: this.now() });
    this.emit({ kind, path });
  }
  externalDelete(path: string) {
    const f = this.files.get(this.key(path)); if (!f) return;
    this.files.delete(this.key(path)); this.stats.external++; this.log.push({ op: "ext-delete", path, t: this.now() });
    this.emit({ kind: "delete", path: f.path });
  }
  externalRename(from: string, to: string) {
    const f = this.files.get(this.key(from)); if (!f) return;
    this.files.delete(this.key(from)); this.files.set(this.key(to), { path: to, bytes: f.bytes, mtimeNs: ++this.tick });
    this.stats.external++; this.emit({ kind: "rename", path: to, oldPath: from });
  }
  /** A folder rename (Obsidian: one rename event for the folder, then one per descendant file, each with oldPath). */
  externalRenameFolder(from: string, to: string) {
    const pre = this.key(from + "/");
    const moved = [...this.files.entries()].filter(([k]) => k.startsWith(pre)).map(([, f]) => f);
    const dest = (p: string) => to + p.slice(from.length);
    for (const f of moved) { this.files.delete(this.key(f.path)); this.files.set(this.key(dest(f.path)), { path: dest(f.path), bytes: f.bytes, mtimeNs: ++this.tick }); }
    this.stats.external++; this.log.push({ op: "ext-rename-folder", path: `${from} -> ${to}`, t: this.now() });
    this.emit({ kind: "rename", path: to, oldPath: from });
    for (const f of moved) this.emit({ kind: "rename", path: dest(f.path), oldPath: f.path });
  }
  /** Silent write (no watch event), e.g. a change made while the app was closed. */
  offlineWrite(path: string, bytes: Uint8Array | string) { this.put(path, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes); }
  offlineDelete(path: string) { this.files.delete(this.key(path)); }
  /** Next process() on `path` writes only the first n bytes and throws (crash mid-write). */
  tearNext(path: string, n: number) { this.tear.set(this.key(path), n); }
  text(path: string): string | null { const f = this.files.get(this.key(path)); return f ? new TextDecoder().decode(f.bytes) : null; }
  paths(): string[] { return [...this.files.values()].map((f) => f.path).sort(); }
}
