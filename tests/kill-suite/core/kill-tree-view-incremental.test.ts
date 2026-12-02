// P0-8 item 7: the share view is built from an event-fed mirror of the index tree and patched in place for plain
// creates, instead of a LoroTree.toJSON() walk per index change. Deciding check: after every step of random share work
// on 3 devices (creates incl. case and NFC collisions, nested folders, edits, deletes, file and folder renames,
// offline stretches and rejoins), each device's view equals a view rebuilt from scratch (fresh mirror from toJSON, full
// walk): same files (path and doc id), same folders, same doc -> node map. One device is case-insensitive.
import { describe, expect, it } from "vitest";
import { makeWorld } from "../harness/index.js";

type View = { files: Array<{ rel: string; id: Uint8Array }>; folders: Map<string, string>; nodes: Map<string, string>; byId: Map<string, string> };
type Inner = { view(): View; viewCache: unknown; mirror: unknown };
const hexOf = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, "0")).join("");
const shape = (v: View) => ({ files: v.files.map((f) => `${f.rel} ${hexOf(f.id)}`).sort(), folders: [...v.folders].map(([p, id]) => `${p} ${id}`).sort(), nodes: [...v.nodes].map(([d, n]) => `${d} ${n}`).sort(), byId: [...v.byId].map(([d, p]) => `${d} ${p}`).sort() });
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

describe("KILL tree view incremental (P0-8 item 7)", () => {
  for (const seed of [11, 12, 13]) it(`view == from-scratch rebuild after each of 60 random steps (seed ${seed})`, async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`F${i % 4}/s${i % 3}/n${i}.md`, `note ${i}\n`.repeat(8)]));
    const w = await makeWorld({ names: ["A", "B", "C"], files, seed, vfs: [{}, { caseInsensitive: true }, {}] });
    const r = rng(seed);
    const names = ["Note.md", "note.md", "café.md", "café.md", "x.md", "Y.md"];
    const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
    let patched = 0, rebuilt = 0;
    for (let step = 0; step < 60; step++) {
      const d = pick(w.dev);
      const live = d.vfs.paths().filter((p) => p.endsWith(".md") && p.startsWith(d.root + "/")).map((p) => p.slice(d.root.length + 1));
      const x = r();
      if (x < 0.4) d.vfs.externalWrite(d.path(`${pick(["F0", "F1", "G", "F2/s1", "H/deep/er"])}/${r() < 0.4 ? pick(names) : `k${step}.md`}`), `step ${step}\n`.repeat(4));
      else if (x < 0.55 && live.length) d.vfs.externalWrite(d.path(pick(live)), `edit ${step}\n`.repeat(4));
      else if (x < 0.65 && live.length > 10) d.vfs.externalDelete(d.path(pick(live)));
      else if (x < 0.75 && live.length) { const f = pick(live); d.vfs.externalRename(d.path(f), d.path(f.replace(/[^/]*$/, `r${step}.md`))); }
      else if (x < 0.8) { const f = pick(["F0", "F1", "F3"]); if (d.vfs.paths().some((p) => p.startsWith(d.path(f) + "/"))) d.vfs.externalRenameFolder(d.path(f), d.path(`${f}x${step}`)); }
      else if (x < 0.9) { if (d.peer.transport.offline) await d.online(); else d.offline(); }
      await w.clock.advance(1500 + Math.floor(r() * 3000));
      for (const e of w.dev) {
        const s = e.share as unknown as Inner;
        const before = s.viewCache;
        const got = shape(s.view());
        if (s.viewCache === before && before) patched++; else rebuilt++;
        s.viewCache = null; s.mirror = null;
        expect(got, `seed ${seed} step ${step} device ${e.name}`).toEqual(shape(s.view()));
      }
    }
    for (const d of w.dev) if (d.peer.transport.offline) await d.online();
    await w.clock.advance(15_000);
    for (const e of w.dev) { const s = e.share as unknown as Inner; const got = shape(s.view()); s.viewCache = null; s.mirror = null; expect(got).toEqual(shape(s.view())); }
    expect(patched).toBeGreaterThan(0);
  });

  it("a plain create patches the view in place (no rebuild); a rename rebuilds it", async () => {
    const w = await makeWorld({ names: ["A"], files: { "F/a.md": "a\n", "F/b.md": "b\n" }, seed: 3 });
    const s = w.dev[0]!.share as unknown as Inner & { docIdFor(p: string, c: boolean): Uint8Array };
    const v0 = s.view();
    s.docIdFor("F/c.md", true);
    const v1 = s.view();
    expect(v1).toBe(v0);                                        // the same object, patched
    expect(v1.files.map((f) => f.rel).sort()).toEqual(["F/a.md", "F/b.md", "F/c.md"]);
    w.dev[0]!.vfs.externalRename(w.dev[0]!.path("F/a.md"), w.dev[0]!.path("F/z.md"));
    await w.clock.advance(3000);
    const v2 = s.view();
    expect(v2).not.toBe(v1);
    expect(v2.files.map((f) => f.rel).sort()).toEqual(["F/b.md", "F/c.md", "F/z.md"]);
  });
});
