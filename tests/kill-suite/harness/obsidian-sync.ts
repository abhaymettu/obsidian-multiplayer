// Obsidian Sync simulator (04 KILL-01 setup, 01 S1): a second writer between two vaults. Markdown merges with
// diff-match-patch against each device's last synced version; every other file is last writer wins. Each upload and
// each download waits a seeded 50..600 ms. Writes reach the vault as external writes (watch events, like the real
// app), so the CRDT engine on each device sees them exactly as it would see Obsidian Sync.
import DiffMatchPatch from "diff-match-patch";
import type { FakeClock } from "./clock.js";
import type { VirtualFS } from "./vfs.js";

export interface SyncSide { vfs: VirtualFS; root: string }
const TD = new TextDecoder(), TE = new TextEncoder();

export class ObsidianSyncSim {
  private dmp = new DiffMatchPatch();
  /** server copy per share-relative path */
  server = new Map<string, Uint8Array>();
  /** per side: the server version this side last synced with */
  private base: Array<Map<string, Uint8Array>> = [new Map(), new Map()];
  private offs: Array<() => void> = [];
  stats = { uploads: 0, downloads: 0, merges: 0, writes: 0 };
  /** every write the simulator made, per side: [time, rel] */
  log: Array<{ side: number; rel: string; t: number; kind: "download" | "merge" }> = [];
  private clock: FakeClock; private sides: [SyncSide, SyncSide]; private rnd: () => number; private jitter: [number, number];
  constructor(clock: FakeClock, sides: [SyncSide, SyncSide], rnd: () => number, jitter: [number, number] = [50, 600]) { this.clock = clock; this.sides = sides; this.rnd = rnd; this.jitter = jitter; }

  private delay() { return this.jitter[0] + Math.floor(this.rnd() * (this.jitter[1] - this.jitter[0] + 1)); }
  /** Obsidian Sync skips every file or folder whose name starts with "." (P0-5: why the .obmp-canary never crossed) */
  private rel(side: number, path: string) { const r = this.sides[side]!.root + "/"; if (!path.startsWith(r)) return null; const rel = path.slice(r.length); return this.dotFiles || !rel.split("/").some((g) => g.startsWith(".")) ? rel : null; }
  /** null arm only: carry dot-files too (what the 0.1.x canary design assumed Sync did) */
  dotFiles = false;
  private abs(side: number, rel: string) { return `${this.sides[side]!.root}/${rel}`; }
  private same(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) { return !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]); }

  /** Seed both sides as already in sync (Sync ran before the plugin), then watch both vaults. */
  async start() {
    for (let s = 0; s < 2; s++) {
      const side = this.sides[s]!;
      for (const f of await side.vfs.list(side.root + "/")) {
        const rel = this.rel(s, f.path); if (rel === null) continue; const b = (await side.vfs.read(f.path))!;
        if (!this.server.has(rel)) this.server.set(rel, b);
        if (this.same(this.server.get(rel), b)) this.base[s]!.set(rel, b);
      }
      this.offs.push(side.vfs.watch((ev) => {
        if (ev.kind !== "create" && ev.kind !== "modify") return;
        const rel = this.rel(s, ev.path); if (rel === null) return;
        this.clock.setTimeout(() => { void this.upload(s, rel); }, this.delay());
      }));
    }
    // files one side has and the other lacks: Sync carries them on its first cycle
    for (const rel of this.server.keys()) for (let s = 0; s < 2; s++) if (!this.base[s]!.has(rel)) this.clock.setTimeout(() => { void this.download(s, rel); }, this.delay());
  }
  stop() { for (const f of this.offs) f(); this.offs = []; }

  private merge(rel: string, base: Uint8Array | undefined, mine: Uint8Array, theirs: Uint8Array): Uint8Array {
    if (!/\.md$/i.test(rel) || !base) return mine;                         // last writer wins
    this.stats.merges++;
    const [out] = this.dmp.patch_apply(this.dmp.patch_make(TD.decode(base), TD.decode(mine)), TD.decode(theirs));
    return TE.encode(out);
  }
  private async upload(s: number, rel: string) {
    const side = this.sides[s]!;
    const cur = await side.vfs.read(this.abs(s, rel)); if (!cur) return;
    const srv = this.server.get(rel), base = this.base[s]!.get(rel);
    if (this.same(cur, srv)) { this.base[s]!.set(rel, cur); return; }
    if (this.same(cur, base)) return;                                        // nothing new on this side
    this.stats.uploads++;
    const next = srv && !this.same(base, srv) ? this.merge(rel, base, cur, srv) : cur;
    this.server.set(rel, next);
    this.base[s]!.set(rel, next);
    if (!this.same(next, cur)) { side.vfs.externalWrite(this.abs(s, rel), next); this.stats.writes++; this.log.push({ side: s, rel, t: this.clock.now(), kind: "merge" }); }
    const o = 1 - s;
    this.clock.setTimeout(() => { void this.download(o, rel); }, this.delay());
  }
  private async download(s: number, rel: string) {
    const side = this.sides[s]!;
    const srv = this.server.get(rel); if (!srv) return;
    const cur = await side.vfs.read(this.abs(s, rel)), base = this.base[s]!.get(rel);
    if (this.same(cur, srv)) { this.base[s]!.set(rel, srv); return; }
    this.stats.downloads++;
    if (!cur || this.same(cur, base) || !/\.md$/i.test(rel)) {
      // unchanged here since the last sync (or LWW): take the server copy
      if (cur && !this.same(cur, base) && !/\.md$/i.test(rel)) return;     // a newer local LWW write uploads itself
      this.base[s]!.set(rel, srv);
      side.vfs.externalWrite(this.abs(s, rel), srv); this.stats.writes++; this.log.push({ side: s, rel, t: this.clock.now(), kind: "download" });
      return;
    }
    // local edits since the last sync: merge them onto the server copy, write, and upload the result
    const merged = this.merge(rel, base, cur, srv);
    this.base[s]!.set(rel, srv);
    side.vfs.externalWrite(this.abs(s, rel), merged); this.stats.writes++; this.log.push({ side: s, rel, t: this.clock.now(), kind: "merge" });
  }
}
