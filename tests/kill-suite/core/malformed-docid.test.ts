// Design-gate plain 14: a tree node's doc_id comes from any WRITE peer. A doc_id that is not 16 bytes of strict
// base64url (SPEC 7.4: doc_id = b64u(16 random bytes)) is skipped by the projection; it never throws out of files(),
// the disk peer or any other index walk, and the rest of the share keeps syncing.
import { describe, expect, it } from "vitest";
import { makeWorld, type Device } from "../harness/index.js";

type TNode = { data: { set(k: string, v: unknown): void; get(k: string): unknown } };
type Docs = { tree(): { roots(): TNode[]; createNode(): TNode }; index(): { commit(): void } };
const docsOf = (d: Device) => (d.share as unknown as { docs: Docs }).docs;

describe("malformed doc_id from a peer (plain 14)", () => {
  it("doc_id '!!' and a 10-byte doc_id are skipped; files() works and later edits still sync", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "seed.md": "seed\n" }, seed: 14 });
    const [alice, bob] = w.dev as [Device, Device];
    const docs = docsOf(bob);
    for (const [name, did] of [["bad.md", "!!"], ["short.md", "AAAAAAAAAAAAAA"]] as const) {
      const n = docs.tree().createNode(); n.data.set("name", name); n.data.set("kind", "file"); n.data.set("doc_id", did);
    }
    docs.index().commit();
    await w.settle(3000);
    expect(() => alice.share.files()).not.toThrow();
    expect(alice.share.files()).toEqual(["seed.md"]);
    bob.vfs.externalWrite(bob.path("after.md"), "after\n");
    await w.settle(4000);
    expect(alice.text("after.md")).toBe("after\n");
    expect(alice.share.files()).toEqual(["after.md", "seed.md"]);
  });
});
