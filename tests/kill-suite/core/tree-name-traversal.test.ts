// Security (Carbon audit S1): tree node names come from any WRITE peer. A name is one path segment: "/", "\", NUL and
// control characters are escaped as %XX, "." and ".." project as %2E / %2E%2E, an empty name is not projected, and
// every disk path the engine touches stays under the share root (SPEC 7.4 projection; 02 3.5).
import { describe, expect, it } from "vitest";
import { posix } from "node:path";
import { makeWorld, type Device } from "../harness/index.js";

type TNode = { data: { set(k: string, v: unknown): void; get(k: string): unknown }; createNode(): TNode; id: string };
type Docs = { tree(): { roots(): TNode[]; createNode(): TNode }; commit?(id: Uint8Array): void; index(): { commit(): void } };
const docsOf = (d: Device) => (d.share as unknown as { docs: Docs }).docs;

describe("tree node names cannot leave the share root (S1)", () => {
  it("remote names '..', '../../.obsidian/...', 'a/b', 'C:evil', 'nul\\0x', '.', '' never write outside the root", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "seed.md": "seed\n" }, seed: 41 });
    const [alice, bob] = w.dev as [Device, Device];
    expect(alice.text("seed.md")).toBe("seed\n");
    const evil = ["..", "../../.obsidian/plugins/x/main.js", "a/b", "a\\..\\..\\b", "C:evil", "nul\u0000x", ".", "", "ctl\u0007x.md"];
    // Bob writes real files, then renames their tree nodes to the hostile names
    for (let i = 0; i < evil.length; i++) bob.vfs.externalWrite(bob.path(`f${i}.md`), `payload ${i}\n`);
    bob.vfs.externalWrite(bob.path("dir/inner.md"), "inner payload\n");
    await w.settle(4000);
    expect(alice.text("f0.md")).toBe("payload 0\n");
    const docs = docsOf(bob);
    const byName = new Map(docs.tree().roots().map((n) => [String(n.data.get("name")), n]));
    for (let i = 0; i < evil.length; i++) byName.get(`f${i}.md`)!.data.set("name", evil[i]);
    byName.get("dir")!.data.set("name", "..");
    docs.index().commit();
    await w.settle(6000);
    const root = alice.root + "/";
    const paths = [...alice.vfs.files.values()].map((f) => f.path);
    for (const p of paths) {
      expect(posix.normalize(p).startsWith(root), p).toBe(true);
      expect(p.split("/").some((s) => s === ".." || s === "." || s === ""), p).toBe(false);
      expect(/[\u0000-\u001f\\]/.test(p), JSON.stringify(p)).toBe(false);
    }
    expect(paths.some((p) => p.includes(".obsidian/"))).toBe(false);
    // the payloads still exist on Alice's disk under escaped names
    const all = paths.map((p) => alice.vfs.text(p)).join("");
    for (let i = 0; i < evil.length; i++) if (evil[i] !== "") expect(all).toContain(`payload ${i}\n`);
    expect(all).toContain("inner payload\n");
  });
});
