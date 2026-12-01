// SPEC 6.3: open files are never written by flush and are persisted by Obsidian's own save. When the editor view lags
// the engine (a held fence, a rAF batch), Obsidian autosaves stale text of a bound file. That save is an echo of the
// editor, not a disk edit: ingesting it would delete the remote text the view had not shown yet, for every peer
// (BUILD-3 KILL-12 Obsidian, bug 7). After unbind, the first flush writes engine text over the stale save.
import { describe, expect, it } from "vitest";
import { makeWorld, MemEditor, type Device } from "../harness/index.js";
import type { TextDelta } from "@obsidian-mp/core";

class LaggingEditor extends MemEditor {
  held: TextDelta[][] = [];
  lag = true;
  override applyRemote(changes: TextDelta[]): void { if (this.lag) this.held.push(changes); else super.applyRemote(changes); }
}

describe("bound file autosave echo (SPEC 6.3, bug 7)", () => {
  it("a stale autosave of a bound file deletes nothing; after unbind disk == engine text", async () => {
    const base = "# Note\n\nAlice paragraph.\n\nEnd.\n";
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Note.md": base }, seed: 7 });
    const [alice, bob] = w.dev as [Device, Device];
    const eng = async (d: Device) => (await d.share.read(d.path("Note.md"))).text;
    expect(await eng(bob)).toBe(base);

    const ed = new LaggingEditor(new Uint8Array(16), base);
    const b = await alice.share.bind(alice.path("Note.md"), ed);
    ed.lag = false;
    await w.settle(1500);
    // Bob's first edit (a long paragraph) reaches Alice's view; his second (a fence above her viewport) does not
    const long = "Bob wrote a long paragraph that Alice's view has already shown to her on screen. ".repeat(4) + "\n\n";
    let v = (await bob.share.read(bob.path("Note.md"))).version;
    await bob.share.agentEdit(bob.path("Note.md"), v, { newText: base.replace("End.", long + "End.") }, "direct");
    for (let i = 0; i < 40 && !ed.text().includes("Bob wrote"); i++) await w.settle(100);
    expect(ed.text()).toContain("Bob wrote");
    ed.lag = true;
    v = (await bob.share.read(bob.path("Note.md"))).version;
    await bob.share.agentEdit(bob.path("Note.md"), v, { newText: "```python\nprint(1)\n```\n" + base.replace("End.", long + "End.") }, "direct");
    await w.settle(1500);
    expect(await eng(alice)).toContain("```python");
    expect(ed.text()).not.toContain("python");
    // Obsidian autosaves the view's (stale) text about 2 s later
    alice.vfs.externalWrite(alice.path("Note.md"), ed.text());
    await w.settle(4000);
    for (const d of [alice, bob]) {
      const t = await eng(d);
      expect(t, d.name).toContain("```python\nprint(1)\n```\n");
      expect(t, d.name).toContain("Alice paragraph.");
      expect(t, d.name).toContain("Bob wrote");
    }
    // another stale save lands just before the view closes, then the view unbinds
    alice.vfs.externalWrite(alice.path("Note.md"), ed.text());
    await w.settle(100);
    b.unbind();
    await w.settle(4000);
    const final = await eng(alice);
    expect(final).toContain("```python\nprint(1)\n```\n");
    expect(await eng(bob)).toBe(final);
    expect(alice.text("Note.md")).toBe(final);
    expect(bob.text("Note.md")).toBe(final);
  });
});
