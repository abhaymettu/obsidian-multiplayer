// R6 (BUILD-1 design-gate 04:03, engine.ts bind): bind() read and wrote doc.getText("body") only, so a note with
// frontmatter bound in an editor lost its YAML from the view, and offsets typed in the editor landed in the body
// shifted by the frontmatter length. Pass: the editor shows the file as the disk does; body typing, remote body
// edits and a frontmatter value edit all keep the projection and the editor equal; a frontmatter block that does
// not parse stays in the editor only (3.4) and remote body edits land after it.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

const FILE = "---\ntitle: Plan\ntags:\n  - a\n---\n# Body\nline one\n";
describe("bind keeps frontmatter (R6)", () => {
  it("editor = projection through local, remote and frontmatter edits", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 931, { name: "alice" });
    const sa = await alice.engine.createShare("notes/p.md", "note"); await clock.advance(200);
    const v0 = await sa.read("notes/p.md");
    await sa.agentEdit("notes/p.md", v0.version, { newText: FILE }, "direct"); await clock.advance(300);
    expect((await sa.read("notes/p.md")).text).toBe(FILE);
    const bob = makePeer(relay, clock, 932, { name: "bob" });
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/p.md"); await clock.advance(1000);
    expect((await sb.read("b/p.md")).text).toBe(FILE);

    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/p.md", ea);
    expect(ea.text()).toBe(FILE);                                   // before: "# Body\nline one\n"
    // typing at the end of the body (editor offsets include the frontmatter)
    { const at = ea.doc.length; ba.local([{ from: at, to: at, insert: "line two\n" }]); ea.doc += "line two\n"; }
    await clock.advance(300);
    expect((await sa.read("notes/p.md")).text).toBe(FILE + "line two\n");
    expect((await sb.read("b/p.md")).text).toBe(FILE + "line two\n");
    // a remote body edit lands after the frontmatter in Alice's editor
    { const v = await sb.read("b/p.md"); await sb.agentEdit("b/p.md", v.version, { newText: v.text.replace("line one", "line ONE") }, "direct"); }
    await clock.advance(1000);
    expect(ea.text()).toBe((await sa.read("notes/p.md")).text);
    expect(ea.text()).toContain("title: Plan\n");
    expect(ea.text()).toContain("line ONE");
    // a frontmatter value edit in the editor reaches the CRDT as frontmatter, and Bob
    { const at = ea.doc.indexOf("Plan"); ba.local([{ from: at, to: at + 4, insert: "Roadmap" }]); ea.doc = ea.doc.slice(0, at) + "Roadmap" + ea.doc.slice(at + 4); }
    await clock.advance(1000);
    expect((await sa.read("notes/p.md")).text).toBe(ea.text());
    expect((await sb.read("b/p.md")).text).toContain("title: Roadmap\n");
    // a block that does not parse stays in the editor; a remote body edit still lands after it
    { const at = ea.doc.indexOf("title:"); ba.local([{ from: at, to: at, insert: "bad: [\n" }]); ea.doc = ea.doc.slice(0, at) + "bad: [\n" + ea.doc.slice(at); }
    await clock.advance(300);
    expect((await sb.read("b/p.md")).text).not.toContain("bad: [");
    { const v = await sb.read("b/p.md"); await sb.agentEdit("b/p.md", v.version, { newText: v.text + "from bob\n" }, "direct"); }
    await clock.advance(1000);
    expect(ea.text()).toContain("bad: [\n");
    expect(ea.text().endsWith("from bob\n")).toBe(true);
    expect(alice.alerts()).toEqual([]);
    ba.unbind();
  });
});
