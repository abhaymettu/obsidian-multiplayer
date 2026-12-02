// P0-8 trap 6 (CARBON-SYSTEMS-CRITIQUE row 15). A .base file was written back from the model with YAML.stringify:
// one remote formula edit stripped every comment and re-sorted the keys on every other device. The last disk text is
// now the template the merged model is patched into (yaml Document API), so comments, key order and quoting survive.
// Canvas: a node's (x, y) is one last-writer-wins value, so two concurrent moves never mix one side's x with the
// other side's y.
import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";
import { docMutant } from "../../../packages/core/src/doc/structured.js";

const BASE = [
  "# Reading list, kept by hand",
  "views:",
  "  - type: table",
  "    name: Queue # what to read next",
  "    order:",
  "      - file.name",
  "      - status",
  "# formulas below are shared with the team",
  "formulas:",
  "  # days since added",
  "  age: 'today() - added'",
  "  score: \"rating * 2\"",
  "filters:",
  "  and:",
  "    - file.hasTag(\"book\")",
  "",
].join("\n");
const filler = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`Notes/n${i}.md`, `note ${i}\n`.repeat(20)]));

afterEach(() => { delete docMutant.noCst; });

describe("KILL structured .base layout and canvas atomic moves (P0-8)", () => {
  it("a remote formula edit keeps every comment and the key order of the .base on the other device", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Reading.base": BASE, ...filler }, seed: 61 });
    const [a, b] = w.dev;
    expect(a.text("Reading.base")).toBe(BASE);
    b.vfs.externalWrite(b.path("Reading.base"), BASE.replace("rating * 2", "rating * 3"));
    await w.clock.advance(8000);
    const t = a.text("Reading.base")!;
    expect(t).toBe(BASE.replace("rating * 2", "rating * 3"));
    for (const c of ["# Reading list", "# what to read next", "# formulas below", "# days since added"]) expect(t).toContain(c);
    expect(t.indexOf("views:")).toBeLessThan(t.indexOf("formulas:"));
    expect(t.indexOf("formulas:")).toBeLessThan(t.indexOf("filters:"));
    for (const d of w.dev) expect(realAlerts(d).filter((x) => x.startsWith("ERR"))).toEqual([]);
  });

  it("concurrent offline edits of two formulas both land, comments kept, both devices byte-identical", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Reading.base": BASE, ...filler }, seed: 62 });
    const [a, b] = w.dev;
    a.offline(); b.offline(); await w.clock.advance(1000);
    a.vfs.externalWrite(a.path("Reading.base"), BASE.replace("today() - added", "today() - created"));
    b.vfs.externalWrite(b.path("Reading.base"), BASE.replace("rating * 2", "rating * 5"));
    await w.clock.advance(5000);
    await a.online(); await b.online();
    await w.clock.advance(12_000);
    const want = BASE.replace("today() - added", "today() - created").replace("rating * 2", "rating * 5");
    expect(a.text("Reading.base")).toBe(want);
    expect(b.text("Reading.base")).toBe(want);
  });

  it("negative control: with the CST template off the remote edit strips the comments (the pre-P0-8 output)", async () => {
    docMutant.noCst = true;
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Reading.base": BASE, ...filler }, seed: 61 });
    const [a, b] = w.dev;
    b.vfs.externalWrite(b.path("Reading.base"), BASE.replace("rating * 2", "rating * 3"));
    await w.clock.advance(8000);
    const t = a.text("Reading.base")!;
    expect(t).toContain("rating * 3");
    expect(t).not.toContain("# days since added");
  });

  it("two offline moves of one canvas node: each device ends with one side's (x, y), never x from one and y from the other", async () => {
    const canvas = (x: number, y: number) => JSON.stringify({ nodes: [{ id: "n1", type: "text", text: "hello", x, y, width: 200, height: 80 }, { id: "n2", type: "text", text: "world", x: 500, y: 500, width: 200, height: 80 }], edges: [] }, null, "\t");
    for (const seed of [71, 72, 73]) {
      const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Board.canvas": canvas(0, 0), ...filler }, seed });
      const [a, b] = w.dev;
      a.offline(); b.offline(); await w.clock.advance(1000);
      a.vfs.externalWrite(a.path("Board.canvas"), canvas(100, 0));
      b.vfs.externalWrite(b.path("Board.canvas"), canvas(0, 100));
      await w.clock.advance(5000);
      await a.online(); await b.online();
      await w.clock.advance(12_000);
      const pos = (t: string) => { const n = (JSON.parse(t).nodes as Array<{ id: string; x: number; y: number }>).find((n0) => n0.id === "n1")!; return [n.x, n.y]; };
      const pa = pos(a.text("Board.canvas")!), pb = pos(b.text("Board.canvas")!);
      expect(pa, `seed ${seed}`).toEqual(pb);
      expect([[100, 0], [0, 100]], `seed ${seed}`).toContainEqual(pa);
    }
  });
});
