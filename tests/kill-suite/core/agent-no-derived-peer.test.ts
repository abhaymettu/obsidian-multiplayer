// C9 (P4 CHECK): repair and redelete entries ride derived peers (5.14), and an agent's entries must sit on peers bound
// to its own cap (PB, agents never use derived peers). An agent with a disk that ingests a file whose result a person's
// stamp already holds must not write the repair itself: every receiver would refuse it as ERR_PEER_UNBOUND.
// Scenario: Bob types in Note.md through an editor and Alice's engine flushes it to her disk and stamps it. The agent's inbound frames
// are held, so the agent ingests the same bytes from Obsidian Sync on its older base and sends that batch. Then the
// held frames arrive.
import { describe, expect, it } from "vitest";
import { MemEditor } from "../harness/index.js";
import { agentWorld, textOf } from "./akill-world.js";

const disk = async (v: { read(p: string): Promise<Uint8Array | null> }, p: string) => { const b = await v.read(p); return b ? new TextDecoder().decode(b) : null; };
const NOTE = "# Note\n\nalpha line\nbeta line\n";

describe("C9: agent keys never write repair or redelete entries", () => {
  it("an agent's redundant disk batch is not repaired under a derived peer by the agent: no ERR_PEER_UNBOUND", async () => {
    const w = await agentWorld({ files: { "Note.md": NOTE }, seed: 91 });
    const k = await w.drive(w.alice.share.makeAgentKey({ name: "Disky", slug: "disky" }));
    const ag = await w.agent(k.key, "disky", { disk: true });
    await w.settle(3000);
    expect(await disk(ag.vfs!, ag.path("Note.md"))).toBe(NOTE);
    const held: Array<() => void> = [];
    ag.transport.inLag = (deliver) => { held.push(deliver); };
    const ed = new MemEditor(new Uint8Array(16)); const bd = await w.bob.share.bind(w.bob.path("Note.md"), ed);
    for (let t = 0; t < 3000 && ed.text() !== NOTE; t += 50) await w.clock.advance(50);
    const at = NOTE.indexOf("alpha line") + "alpha line".length, ins = ", edited by Bob";
    ed.doc = ed.doc.slice(0, at) + ins + ed.doc.slice(at); bd.local([{ from: at, to: at, insert: ins }]);
    const edited = NOTE.slice(0, at) + ins + NOTE.slice(at);
    await w.settle(3000);
    expect(await disk(w.alice.vfs!, w.alice.path("Note.md"))).toBe(edited);
    ag.vfs!.externalWrite(ag.path("Note.md"), edited);
    await w.settle(3000);
    ag.transport.inLag = null; for (const d of held.splice(0)) d();
    await w.settle(8000);
    for (const a of w.actors) expect(a.alerts("ERR_PEER_UNBOUND"), a.name).toEqual([]);
    expect(await textOf(w.alice, "Note.md")).toBe(edited);
    expect(await textOf(ag, "Note.md")).toBe(edited);
  });
});
