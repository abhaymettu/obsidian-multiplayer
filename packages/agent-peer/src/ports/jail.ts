// AINV-01 (3): every file operation of agent-peer runs inside one share root. Each component of a path is
// `lstat`ed and a symlink anywhere on the way is refused; the final open uses O_NOFOLLOW, and the opened inode is
// compared with the `lstat` result, so a symlink swapped in between is caught. Symlinks inside a share are listed
// as `symlink` and never followed or synced.
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { err } from "../errors.js";
import type { Mutants } from "../mutants.js";
import { validateRelPath } from "./path.js";

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;

export interface JailEntry { path: string; type: "file" | "folder" | "symlink"; size: number; mtimeNs: bigint }

export class VaultJail {
  readonly root: string;
  private readonly mutant: Mutants;
  constructor(root: string, mutant: Mutants = {}) {
    this.root = fs.realpathSync(root);
    this.mutant = mutant;
  }

  rel(p: string, o?: { allowRoot?: boolean }): string {
    if (this.mutant.noPathJail) return p.replace(/^\/+/, "");
    return validateRelPath(p, o);
  }
  abs(rel: string): string {
    const a = path.join(this.root, rel);
    if (!this.mutant.noPathJail && a !== this.root && !a.startsWith(this.root + path.sep)) throw err("PATH_TRAVERSAL", "path leaves the share root");
    return a;
  }

  /** lstat every existing component; a symlink on the way is refused. Returns the final lstat or null when absent. */
  private async walk(rel: string): Promise<fs.BigIntStats | null> {
    if (this.mutant.followSymlinks) { try { return await fsp.stat(this.abs(rel), { bigint: true }); } catch { return null; } }
    if (rel === "") return fsp.lstat(this.root, { bigint: true });
    const parts = rel.split("/");
    let cur = this.root, st: fs.BigIntStats | null = null;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]);
      try { st = await fsp.lstat(cur, { bigint: true }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
      if (st.isSymbolicLink()) throw err("PATH_TRAVERSAL", `symlink in share is never followed: ${parts.slice(0, i + 1).join("/")}`);
      if (i < parts.length - 1 && !st.isDirectory()) return null;
    }
    return st;
  }

  async exists(p: string): Promise<boolean> { return (await this.walk(this.rel(p))) !== null; }
  async lstat(p: string): Promise<fs.BigIntStats | null> { return this.walk(this.rel(p)); }

  async readFile(p: string): Promise<Uint8Array | null> {
    const rel = this.rel(p);
    const st = await this.walk(rel);
    if (!st) return null;
    if (!st.isFile()) throw err("NOT_FOUND", `not a file: ${rel}`);
    const flags = this.mutant.followSymlinks ? O_RDONLY : O_RDONLY | O_NOFOLLOW;
    let fh: fsp.FileHandle;
    try { fh = await fsp.open(this.abs(rel), flags); }
    catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (c === "ELOOP") throw err("PATH_TRAVERSAL", `symlink in share is never followed: ${rel}`);
      if (c === "ENOENT") return null;
      throw e;
    }
    try {
      const fst = await fh.stat({ bigint: true });
      if (!this.mutant.followSymlinks && (fst.ino !== st.ino || fst.dev !== st.dev)) throw err("PATH_TRAVERSAL", `file changed under the jail check: ${rel}`);
      return new Uint8Array(await fh.readFile());
    } finally { await fh.close(); }
  }

  async list(dir: string, recursive: boolean): Promise<JailEntry[]> {
    const rel = this.rel(dir, { allowRoot: true });
    const st = await this.walk(rel);
    if (!st) throw err("NOT_FOUND", `no such folder: ${rel || "/"}`);
    if (!st.isDirectory()) throw err("NOT_FOUND", `not a folder: ${rel}`);
    const out: JailEntry[] = [];
    const visit = async (r: string) => {
      const ents = await fsp.readdir(this.abs(r), { withFileTypes: true });
      for (const e of ents) {
        const child = r === "" ? e.name : `${r}/${e.name}`;
        const lst = await fsp.lstat(this.abs(child), { bigint: true });
        const type = lst.isSymbolicLink() ? "symlink" : lst.isDirectory() ? "folder" : lst.isFile() ? "file" : null;
        if (!type) continue;
        out.push({ path: child.normalize("NFC"), type, size: type === "folder" ? 0 : Number(lst.size), mtimeNs: lst.mtimeNs });   // folder size is filesystem noise
        if (type === "folder" && recursive) await visit(child);
      }
    };
    await visit(rel);
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async mkdirs(relDir: string): Promise<void> {
    if (relDir === "") return;
    const parts = relDir.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const st = await this.walk(cur);
      if (st) { if (!st.isDirectory()) throw err("PATH_TRAVERSAL", `not a folder: ${cur}`); continue; }
      try { await fsp.mkdir(this.abs(cur)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
  }

  /**
   * W1 swap write without native modules: temp file in the same directory (O_EXCL | O_NOFOLLOW), fsync, then compare
   * the target's current bytes with `expect` (null = must not exist) immediately before an atomic rename. Returns the
   * displaced bytes (null when the file was new) so the caller can keep a history copy. `check` returning false means
   * the target moved on since the caller's read: nothing is written and "stale" is returned.
   */
  /** test seam: runs between the compare and the commit of a swap write (a person writing in the race window) */
  testWindow?: () => Promise<void>;
  async swapWrite(p: string, next: Uint8Array, check: (cur: Uint8Array | null) => boolean, mode = 0o644): Promise<{ displaced: Uint8Array | null } | "stale"> {
    const rel = this.rel(p);
    const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
    await this.mkdirs(dir);
    const tmpRel = (dir ? dir + "/" : "") + `.obmp-tmp-${randomBytes(6).toString("hex")}`;
    const fh = await fsp.open(this.abs(tmpRel), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
    try { await fh.writeFile(next); await fh.sync(); } finally { await fh.close(); }
    try {
      const cur = await this.readFile(rel);
      if (!check(cur)) { await fsp.unlink(this.abs(tmpRel)); return "stale"; }
      const st = await this.walk(rel);
      if (st && st.mode !== undefined && (Number(st.mode) & 0o222) === 0) await fsp.chmod(this.abs(tmpRel), Number(st.mode) & 0o777);
      await this.testWindow?.();
      if (cur === null) {
        // a new file: link() never replaces, so a file a person created after the compare is kept
        try { await fsp.link(this.abs(tmpRel), this.abs(rel)); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") { await fsp.unlink(this.abs(tmpRel)); return "stale"; } throw e; }
        await fsp.unlink(this.abs(tmpRel));
        await this.fsyncDir(dir);
        return { displaced: null };
      }
      // existing file (spec 1.4 row, no renameat2 in Node): keep the inode we replace as an attic,
      // rename, then compare what we displaced with what we checked; a person's write in the
      // window (in place or by rename) shows up there, and we swap it back
      const atticRel = (dir ? dir + "/" : "") + `.obmp-tmp-attic-${randomBytes(6).toString("hex")}`;
      try { await fsp.link(this.abs(rel), this.abs(atticRel)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") { await fsp.unlink(this.abs(tmpRel)); return "stale"; } throw e; }
      await fsp.rename(this.abs(tmpRel), this.abs(rel));
      let displaced: Uint8Array | null = null;
      try { displaced = await this.readFile(atticRel); } catch { displaced = null; }
      if (displaced === null || !bytesEqual(displaced, cur)) {
        await fsp.rename(this.abs(atticRel), this.abs(rel));
        await this.fsyncDir(dir);
        return "stale";
      }
      await fsp.unlink(this.abs(atticRel));
      await this.fsyncDir(dir);
      return { displaced: cur };
    } catch (e) { await fsp.unlink(this.abs(tmpRel)).catch(() => {}); throw e; }
  }

  async fsyncDir(relDir: string): Promise<void> {
    try { const fh = await fsp.open(this.abs(relDir), O_RDONLY); try { await fh.sync(); } finally { await fh.close(); } } catch { /* some filesystems refuse a directory fsync */ }
  }

  async rename(from: string, to: string): Promise<void> {
    const a = this.rel(from), b = this.rel(to);
    const sa = await this.walk(a);
    if (!sa) throw err("NOT_FOUND", `no such file: ${a}`);
    if (await this.walk(b)) throw err("EXISTS", `target exists: ${b}`);
    const dir = path.posix.dirname(b) === "." ? "" : path.posix.dirname(b);
    await this.mkdirs(dir);
    await fsp.rename(this.abs(a), this.abs(b));
  }

  async unlink(p: string): Promise<void> {
    const rel = this.rel(p);
    const st = await this.walk(rel);
    if (!st) throw err("NOT_FOUND", `no such file: ${rel}`);
    await fsp.unlink(this.abs(rel));
  }

  async chmod(p: string, mode: number): Promise<void> {
    const rel = this.rel(p);
    const st = await this.walk(rel);
    if (!st) return;
    if (this.mutant.followSymlinks) { await fsp.chmod(this.abs(rel), mode); return; }
    // Same check as readFile: open without following, compare the inode with the walk, then fchmod the handle.
    let fh: fsp.FileHandle;
    try { fh = await fsp.open(this.abs(rel), O_RDONLY | O_NOFOLLOW); }
    catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (c === "ELOOP") throw err("PATH_TRAVERSAL", `symlink in share is never followed: ${rel}`);
      if (c === "ENOENT") return;
      throw e;
    }
    try {
      const fst = await fh.stat({ bigint: true });
      if (fst.ino !== st.ino || fst.dev !== st.dev) throw err("PATH_TRAVERSAL", `file changed under the jail check: ${rel}`);
      await fh.chmod(mode);
    } finally { await fh.close(); }
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
