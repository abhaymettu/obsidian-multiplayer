// KILL-04 (04 section 3, SPEC 12 FM-04 row; SPEC 7.1 to 7.3, ADR-22): Alice is offline 7 days with the Linter
// rewriting modified_at on every save. She deletes legacy_flag, sets status: review, adds tag security, and leaves
// an unclosed `broken: [1, 2` in the frontmatter for 3 s while she reconnects before closing it. Bob, online, sets
// assignee "[[Abhay]]", adds tag mobile and edits the body heading. Each drags a different card on Board.canvas
// (20 nodes, 15 edges) and adds a filter rule to a different view of Roadmap.base (3 views; filters are atomic per
// 02 3.4). After the merge both disks hold: strict YAML 1.2 with 0 duplicate keys, < 2 KB, legacy_flag absent,
// status review, assignee [[Abhay]], tags [core, security, mobile]; valid JSON and YAML with both drags and both
// filter rules; 0 conflict files; Bob's disk never received the broken YAML.
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { makeWorld, type Device } from "../harness/index.js";

const SPEC = `---
title: Spec
status: draft
assignee: "[[Nobody]]"
tags:
  - core
priority: 2
legacy_flag: true
modified_at: 2026-11-01T10:00:00
created: 2026-10-01
---
# Spec

The engine spec. Section one.

## Details

More text here.
`;
type Node = { id: string; type: string; text?: string; file?: string; x: number; y: number; width: number; height: number; color?: string };
type Edge = { id: string; fromNode: string; fromSide: string; toNode: string; toSide: string; label?: string };
function board(): string {
  const nodes: Node[] = Array.from({ length: 20 }, (_, i) => {
    const id = `c${String(i).padStart(2, "0")}`;
    const base = { id, type: i % 5 === 4 ? "file" : "text" } as Node;
    if (base.type === "text") base.text = `Card ${i}\n\n- item`; else base.file = `Notes/N${i}.md`;
    Object.assign(base, { x: (i % 5) * 300, y: Math.floor(i / 5) * 200, width: 250, height: 140 });
    if (i % 3 === 0) base.color = String((i % 6) + 1);
    return base;
  });
  const edges: Edge[] = Array.from({ length: 15 }, (_, i) => ({ id: `e${String(i).padStart(2, "0")}`, fromNode: `c${String(i).padStart(2, "0")}`, fromSide: "right", toNode: `c${String(i + 1).padStart(2, "0")}`, toSide: "left", ...(i % 4 === 0 ? { label: `step ${i}` } : {}) }));
  return JSON.stringify({ nodes, edges }, null, "\t");
}
const ROADMAP = `filters:
  and:
    - file.hasTag("roadmap")
formulas:
  age: (now() - file.ctime) / 86400000
properties:
  status:
    displayName: Status
views:
  - type: table
    name: Now
    filters:
      and:
        - status == "doing"
    order:
      - file.name
      - status
  - type: table
    name: Next
    filters:
      and:
        - status == "next"
    order:
      - file.name
  - type: cards
    name: Later
    order:
      - file.name
`;

const splitFm = (t: string) => { const m = /^---\n([\s\S]*?)\n---\n/.exec(t); return m ? { fm: m[1]!, body: t.slice(m[0].length) } : null; };
/** Strict YAML 1.2 parse that fails on duplicate keys. */
const strictYaml = (s: string) => { const d = YAML.parseDocument(s, { uniqueKeys: true, strict: true }); if (d.errors.length) throw d.errors[0]; return d.toJS() as Record<string, unknown>; };
const fmOf = (t: string) => strictYaml(splitFm(t)!.fm);

describe("KILL-04 structured data: 7-day offline frontmatter, canvas, bases (core)", () => {
  it("frontmatter merges per key with the Linter on, broken YAML stays local, canvas and base keep both edits", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Spec.md": SPEC, "Board.canvas": board(), "Roadmap.base": ROADMAP }, seed: 4 });
    const [alice, bob] = w.dev as [Device, Device];
    const settle = async (ms = 6000) => { for (let t = 0; t < ms; t += 100) await w.clock.advance(100); };
    await settle();
    expect(bob.text("Spec.md")).toBe(SPEC);
    expect(bob.text("Board.canvas")).toBe(board());
    expect(bob.text("Roadmap.base")).toBe(ROADMAP);

    // spy on every byte string written to Bob's disk for Spec.md
    const bobSpecWrites: string[] = [];
    const proc = bob.vfs.process.bind(bob.vfs);
    bob.vfs.process = async (p, h, next) => { if (p === bob.path("Spec.md")) bobSpecWrites.push(new TextDecoder().decode(next)); return proc(p, h, next); };

    let lint = 0;
    /** Alice saves Spec.md; her Linter rewrites modified_at on every save (one more disk write). */
    const aliceSave = async (edit: (t: string) => string) => {
      const t = edit(alice.text("Spec.md")!);
      alice.vfs.externalWrite(alice.path("Spec.md"), t);
      await settle(2500);
      const cur = alice.text("Spec.md")!;
      if (splitFm(cur)) { try { fmOf(cur); alice.vfs.externalWrite(alice.path("Spec.md"), cur.replace(/^modified_at: .*$/m, `modified_at: 2026-11-0${2 + (lint++ % 7)}T10:00:00`)); } catch { /* the Linter skips a file whose YAML does not parse */ } }
      await settle(2500);
    };

    // ---- Alice goes offline for 7 days ----
    alice.offline(); await settle(1000);
    await aliceSave((t) => t.replace("legacy_flag: true\n", "").replace("status: draft", "status: review"));
    await aliceSave((t) => t.replace("  - core\n", "  - core\n  - security\n"));
    // drags card c03 and adds a filter rule to view "Now"
    { const b = JSON.parse(alice.text("Board.canvas")!); const n = b.nodes.find((x: Node) => x.id === "c03"); n.x = 1210; n.y = 905; alice.vfs.externalWrite(alice.path("Board.canvas"), JSON.stringify(b, null, "\t")); }
    alice.vfs.externalWrite(alice.path("Roadmap.base"), alice.text("Roadmap.base")!.replace('        - status == "doing"\n', '        - status == "doing"\n        - priority > 1\n'));
    await settle(3000);

    // ---- Bob, online, edits the same files ----
    bob.vfs.externalWrite(bob.path("Spec.md"), bob.text("Spec.md")!.replace('assignee: "[[Nobody]]"', 'assignee: "[[Abhay]]"').replace("  - core\n", "  - core\n  - mobile\n").replace("# Spec\n", "# Spec v2\n"));
    { const b = JSON.parse(bob.text("Board.canvas")!); const n = b.nodes.find((x: Node) => x.id === "c11"); n.x = -40; n.y = 777; bob.vfs.externalWrite(bob.path("Board.canvas"), JSON.stringify(b, null, "\t")); }
    bob.vfs.externalWrite(bob.path("Roadmap.base"), bob.text("Roadmap.base")!.replace('        - status == "next"\n', '        - status == "next"\n        - owner == "bob"\n'));
    await settle(4000);

    await w.clock.advance(7 * 24 * 3600 * 1000, 3_600_000);

    // ---- Alice types an unclosed flow list, reconnects while it is broken, closes it 3 s later ----
    alice.vfs.externalWrite(alice.path("Spec.md"), alice.text("Spec.md")!.replace("priority: 2\n", "priority: 2\nbroken: [1, 2\n"));
    await settle(500);
    await alice.online();
    await settle(3000);
    await aliceSave((t) => t.replace("broken: [1, 2\n", "broken: [1, 2]\n"));
    await settle(8000);

    // ---- both disks converge ----
    for (const f of ["Spec.md", "Board.canvas", "Roadmap.base"]) expect(alice.text(f), f).toBe(bob.text(f));
    const spec = bob.text("Spec.md")!;
    const fm = fmOf(spec);
    expect(new TextEncoder().encode(spec).length).toBeLessThan(2048);
    expect("legacy_flag" in fm).toBe(false);
    expect(fm.status).toBe("review");
    expect(fm.assignee).toBe("[[Abhay]]");
    // two concurrent inserts after "core": Loro orders them by peer id, and the ingest peer hashes ALGO (2 since P0-1)
    const tags = fm.tags as string[];
    expect(tags[0]).toBe("core");
    expect([...tags].sort()).toEqual(["core", "mobile", "security"]);
    expect(fm.title).toBe("Spec");
    expect(fm.broken).toEqual([1, 2]);
    expect(splitFm(spec)!.body).toContain("# Spec v2\n");
    // Bob's disk never got the broken YAML: every Spec.md write parsed
    expect(bobSpecWrites.length).toBeGreaterThan(0);
    for (const s of bobSpecWrites) expect(() => fmOf(s)).not.toThrow();
    // 0 conflict files on either side
    for (const d of w.dev) expect(d.vfs.paths().filter((p) => /conflict/i.test(p))).toEqual([]);

    const cv = JSON.parse(bob.text("Board.canvas")!) as { nodes: Node[]; edges: Edge[] };
    expect(cv.nodes.length).toBe(20); expect(cv.edges.length).toBe(15);
    expect(new Set(cv.nodes.map((n) => n.id)).size).toBe(20);
    const c03 = cv.nodes.find((n) => n.id === "c03")!, c11 = cv.nodes.find((n) => n.id === "c11")!;
    expect([c03.x, c03.y]).toEqual([1210, 905]);
    expect([c11.x, c11.y]).toEqual([-40, 777]);
    expect(cv.nodes.map((n) => n.id)).toEqual(Array.from({ length: 20 }, (_, i) => `c${String(i).padStart(2, "0")}`));

    const base = strictYaml(bob.text("Roadmap.base")!) as { views: Array<{ name: string; filters?: { and: string[] } }>; formulas: Record<string, string> };
    expect(base.views.map((v) => v.name)).toEqual(["Now", "Next", "Later"]);
    expect(base.views[0]!.filters!.and).toEqual(['status == "doing"', "priority > 1"]);
    expect(base.views[1]!.filters!.and).toEqual(['status == "next"', 'owner == "bob"']);
    expect(base.formulas.age).toBe("(now() - file.ctime) / 86400000");
  });

  it("Canvas: an edge whose node is deleted concurrently is kept in the CRDT, not projected, and back with the node (I8)", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "Board.canvas": board() }, seed: 41 });
    const [alice, bob] = w.dev as [Device, Device];
    const settle = async (ms = 6000) => { for (let t = 0; t < ms; t += 100) await w.clock.advance(100); };
    await settle();
    alice.offline(); await settle(500);
    // Alice deletes card c19 (it has no edges); Bob adds edge c18 -> c19
    { const b = JSON.parse(alice.text("Board.canvas")!); b.nodes = b.nodes.filter((n: Node) => n.id !== "c19"); alice.vfs.externalWrite(alice.path("Board.canvas"), JSON.stringify(b, null, "\t")); }
    { const b = JSON.parse(bob.text("Board.canvas")!); b.edges.push({ id: "e99", fromNode: "c18", fromSide: "right", toNode: "c19", toSide: "left" }); bob.vfs.externalWrite(bob.path("Board.canvas"), JSON.stringify(b, null, "\t")); }
    await settle(4000);
    await alice.online(); await settle(8000);
    for (const d of w.dev) {
      const cv = JSON.parse(d.text("Board.canvas")!) as { nodes: Node[]; edges: Edge[] };
      expect(cv.nodes.find((n) => n.id === "c19")).toBeUndefined();
      expect(cv.edges.find((e) => e.id === "e99")).toBeUndefined();
      expect(cv.edges.length).toBe(15);
    }
    // Alice puts c19 back: the dangling edge comes back with it
    { const b = JSON.parse(alice.text("Board.canvas")!); b.nodes.push({ id: "c19", type: "text", text: "back", x: 0, y: 0, width: 100, height: 60 }); alice.vfs.externalWrite(alice.path("Board.canvas"), JSON.stringify(b, null, "\t")); }
    await settle(8000);
    for (const d of w.dev) expect((JSON.parse(d.text("Board.canvas")!) as { edges: Edge[] }).edges.find((e) => e.id === "e99")).toBeDefined();
  });
});
