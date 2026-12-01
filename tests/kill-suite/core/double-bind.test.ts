// Design-gate plain 16: Obsidian opens one note in two panes (split view), so bind() runs twice for one file. Closing
// one pane must leave the file bound (SPEC 6.3): the other pane's stale autosave is still an echo, never a disk edit
// that deletes remote text it has not shown yet.
import { describe, expect, it } from "vitest";
import { makeWorld, MemEditor, type Device } from "../harness/index.js";
import type { TextDelta } from "@obsidian-mp/core";

class LaggingEditor extends MemEditor {
  lag = false;
  override applyRemote(changes: TextDelta[]): void { if (!this.lag) super.applyRemote(changes); }
}

describe("one file bound in two panes (plain 16)", () => {
  it("unbinding pane 1 keeps pane 2 bound: its stale autosave deletes nothing", async () => {
    const base = "# Note\n\nAlice paragraph.\n";
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Note.md": base }, seed: 16 });
    const [alice, bob] = w.dev as [Device, Device];
    const eng = async (d: Device) => (await d.share.read(d.path("Note.md"))).text;
    const p1 = await alice.share.bind(alice.path("Note.md"), new MemEditor(new Uint8Array(16), base));
    const ed2 = new LaggingEditor(new Uint8Array(16), base);
    await alice.share.bind(alice.path("Note.md"), ed2);
    await w.settle(1000);
    p1.unbind();
    await w.settle(3000);
    ed2.lag = true;
    const v = (await bob.share.read(bob.path("Note.md"))).version;
    await bob.share.agentEdit(bob.path("Note.md"), v, { newText: base + "\nBob line.\n" }, "direct");
    await w.settle(1500);
    expect(await eng(alice)).toContain("Bob line.");
    alice.vfs.externalWrite(alice.path("Note.md"), ed2.text());   // pane 2 autosaves its stale view
    await w.settle(4000);
    for (const d of [alice, bob]) expect(await eng(d), d.name).toContain("Bob line.");
  });
});
