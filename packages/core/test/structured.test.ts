// Canvas and Bases models (SPEC 7.2, 7.3): round trip, per-field merge, dangling edge (I8), D8 equality.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { ingestStructured, projectStructured, sameStructured } from "../src/doc/structured.js";

const cv = (nodes: object[], edges: object[] = []) => JSON.stringify({ nodes, edges }, null, "\t");
const n = (id: string, x = 0, extra: object = {}) => ({ id, type: "text", text: id, x, y: 0, width: 10, height: 10, ...extra });
const fork = (d: LoroDoc, peer: bigint) => { const f = d.fork(); f.setPeerId(peer); return f; };
const sync = (a: LoroDoc, b: LoroDoc) => { a.import(b.export({ mode: "update" })); b.import(a.export({ mode: "update" })); };

describe("canvas model", () => {
  it("round-trips Obsidian-ordered tab JSON", () => {
    const d = new LoroDoc(); const t = cv([n("a"), n("b", 5, { color: "2" })], [{ id: "e", fromNode: "a", fromSide: "right", toNode: "b", toSide: "left" }]);
    expect(ingestStructured(d, "B.canvas", t)).toBe(true); d.commit();
    expect(projectStructured(d, "B.canvas")).toBe(t);
  });
  it("invalid JSON is a draft and changes nothing", () => {
    const d = new LoroDoc(); ingestStructured(d, "B.canvas", cv([n("a")])); d.commit();
    expect(ingestStructured(d, "B.canvas", "{\"nodes\": [")).toBe(false);
    expect(projectStructured(d, "B.canvas")).toBe(cv([n("a")]));
  });
  it("concurrent drags of different nodes both survive", () => {
    const a = new LoroDoc(); a.setPeerId(1n); ingestStructured(a, "B.canvas", cv([n("p"), n("q")])); a.commit();
    const b = fork(a, 2n);
    ingestStructured(a, "B.canvas", cv([n("p", 100), n("q")])); a.commit();
    ingestStructured(b, "B.canvas", cv([n("p"), n("q", 200)])); b.commit();
    sync(a, b);
    expect(projectStructured(a, "B.canvas")).toBe(cv([n("p", 100), n("q", 200)]));
    expect(projectStructured(b, "B.canvas")).toBe(projectStructured(a, "B.canvas"));
  });
  it("dangling edge: kept, not projected, back with its node", () => {
    const a = new LoroDoc(); a.setPeerId(1n); ingestStructured(a, "B.canvas", cv([n("p"), n("q")])); a.commit();
    const b = fork(a, 2n);
    ingestStructured(a, "B.canvas", cv([n("p")])); a.commit();
    ingestStructured(b, "B.canvas", cv([n("p"), n("q")], [{ id: "e", fromNode: "p", toNode: "q" }])); b.commit();
    sync(a, b);
    expect(projectStructured(a, "B.canvas")).toBe(cv([n("p")]));
    ingestStructured(a, "B.canvas", cv([n("p")])); a.commit();       // a disk echo of the projection deletes nothing
    ingestStructured(a, "B.canvas", cv([n("p"), n("q")])); a.commit();
    expect(JSON.parse(projectStructured(a, "B.canvas")).edges.map((e: { id: string }) => e.id)).toEqual(["e"]);
  });
  it("reorder keeps the longest increasing run and moves one node", () => {
    const d = new LoroDoc(); ingestStructured(d, "B.canvas", cv([n("a"), n("b"), n("c")])); d.commit();
    ingestStructured(d, "B.canvas", cv([n("c"), n("a"), n("b")])); d.commit();
    expect(JSON.parse(projectStructured(d, "B.canvas")).nodes.map((x: { id: string }) => x.id)).toEqual(["c", "a", "b"]);
  });
});

describe("bases model", () => {
  const Y = `filters:\n  and:\n    - a\nviews:\n  - type: table\n    name: V1\n    filters:\n      and:\n        - x\n  - type: table\n    name: V2\n`;
  it("round-trips and keeps filter edits in different views", () => {
    const a = new LoroDoc(); a.setPeerId(1n); expect(ingestStructured(a, "R.base", Y)).toBe(true); a.commit();
    expect(projectStructured(a, "R.base")).toBe(Y);
    const b = fork(a, 2n);
    ingestStructured(a, "R.base", Y.replace("        - x\n", "        - x\n        - y\n")); a.commit();
    ingestStructured(b, "R.base", Y + "    filters:\n      and:\n        - z\n"); b.commit();
    sync(a, b);
    expect(projectStructured(a, "R.base")).toBe(Y.replace("        - x\n", "        - x\n        - y\n") + "    filters:\n      and:\n        - z\n");
  });
  it("invalid or duplicate-key YAML is a draft", () => {
    const d = new LoroDoc(); ingestStructured(d, "R.base", Y); d.commit();
    expect(ingestStructured(d, "R.base", "views: [1, 2")).toBe(false);
    expect(ingestStructured(d, "R.base", "a: 1\na: 2\n")).toBe(false);
    expect(projectStructured(d, "R.base")).toBe(Y);
  });
  it("views reorder is a move, not a duplicate", () => {
    const a = new LoroDoc(); a.setPeerId(1n); ingestStructured(a, "R.base", Y); a.commit();
    const b = fork(a, 2n);
    const swapped = `filters:\n  and:\n    - a\nviews:\n  - type: table\n    name: V2\n  - type: table\n    name: V1\n    filters:\n      and:\n        - x\n`;
    ingestStructured(a, "R.base", swapped); a.commit(); ingestStructured(b, "R.base", swapped); b.commit();
    sync(a, b);
    expect(projectStructured(a, "R.base")).toBe(swapped);
  });
  it("D8: key order and indentation do not count as a change", () => {
    expect(sameStructured("R.base", "a: 1\nb: [1, 2]\n", "b:\n  - 1\n  - 2\na: 1\n")).toBe(true);
    expect(sameStructured("B.canvas", '{"nodes":[{"id":"a","x":1}],"edges":[]}', cv([{ x: 1, id: "a" }]))).toBe(true);
    expect(sameStructured("B.canvas", '{"nodes":[],"edges":[]}', '{"nodes":[{"id":"a"}],"edges":[]}')).toBe(false);
  });
});
