// C56: formatting commands produce one minimal ChangeSet and toggle back byte for byte; Live Preview hides marks only off
// the active line, never on it, and never turns note text into elements.
import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { headingSpec, linkSpec, prefixSpec, taskSpec, wrapSpec, type WrapMark } from "../src/editor/commands";
import { guestMarkdown, previewSpecs, type Spec } from "../src/editor/live-preview";

const st = (doc: string, from: number, to = from) => EditorState.create({ doc, selection: EditorSelection.single(from, to), extensions: guestMarkdown() });
const apply = (s: EditorState, spec: TransactionSpec) => s.update(spec).state;
const inserts = (s: EditorState, spec: TransactionSpec) => {
  const out: Array<[number, number, string]> = [];
  s.update(spec).changes.iterChanges((a, b, _c, _d, ins) => out.push([a, b, ins.toString()]));
  return out;
};

describe("commands", () => {
  it.each<[WrapMark, string]>([["**", "**foo**"], ["*", "*foo*"], ["~~", "~~foo~~"], ["==", "==foo=="], ["`", "`foo`"]])("wrap %s is two inserts and toggles back", (mark, wrapped) => {
    const s = st("a foo b", 2, 5);
    expect(inserts(s, wrapSpec(s, mark))).toEqual([[2, 2, mark], [5, 5, mark]]);
    const on = apply(s, wrapSpec(s, mark));
    expect(on.doc.toString()).toBe(`a ${wrapped} b`);
    expect(on.sliceDoc(on.selection.main.from, on.selection.main.to)).toBe("foo");
    expect(apply(on, wrapSpec(on, mark)).doc.toString()).toBe("a foo b");
  });
  it("italic off bold text adds a star, it does not strip the bold", () => {
    const s = st("**foo**", 2, 5);
    expect(apply(s, wrapSpec(s, "*")).doc.toString()).toBe("***foo***");
  });
  it("wrap on an empty selection puts the caret between the marks", () => {
    const s = apply(st("ab", 1), wrapSpec(st("ab", 1), "**"));
    expect(s.doc.toString()).toBe("a****b");
    expect(s.selection.main.head).toBe(3);
  });
  it("heading cycles none, 1, 2, 3, none", () => {
    let s = st("Title", 0);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) { s = apply(s, headingSpec(s)); seen.push(s.doc.toString()); }
    expect(seen).toEqual(["# Title", "## Title", "### Title", "Title"]);
  });
  it("list, numbered, task and quote prefixes toggle on every line and back", () => {
    const doc = "one\ntwo";
    for (const [p, on] of [["- ", "- one\n- two"], ["1. ", "1. one\n2. two"], ["- [ ] ", "- [ ] one\n- [ ] two"], ["> ", "> one\n> two"]] as const) {
      const s = st(doc, 0, doc.length);
      const a = apply(s, prefixSpec(s, p));
      expect(a.doc.toString()).toBe(on);
      const b = EditorState.create({ doc: a.doc, selection: EditorSelection.single(0, a.doc.length) });
      expect(apply(b, prefixSpec(b, p)).doc.toString()).toBe(doc);
    }
  });
  it("a bullet line switches to a task, not a doubled prefix", () => {
    const s = st("- one", 0);
    expect(apply(s, prefixSpec(s, "- [ ] ")).doc.toString()).toBe("- [ ] one");
  });
  it("link: selection, URL selection, nothing selected", () => {
    let s = st("see docs", 4, 8);
    let a = apply(s, linkSpec(s));
    expect(a.doc.toString()).toBe("see [docs]()");
    expect(a.selection.main.head).toBe(11);
    s = st("https://x.org", 0, 13);
    a = apply(s, linkSpec(s));
    expect(a.doc.toString()).toBe("[](https://x.org)");
    expect(a.selection.main.head).toBe(1);
    s = st("", 0);
    a = apply(s, linkSpec(s));
    expect(a.doc.toString()).toBe("[]()");
    expect(a.selection.main.head).toBe(1);
  });
  it("task box flips exactly one character (C53)", () => {
    const s = st("- [ ] milk", 0);
    expect(inserts(s, taskSpec(s, 3)!)).toEqual([[3, 4, "x"]]);
    const on = apply(s, taskSpec(s, 3)!);
    expect(on.doc.toString()).toBe("- [x] milk");
    expect(apply(on, taskSpec(on, 0)!).doc.toString()).toBe("- [ ] milk");
    expect(taskSpec(st("plain", 0), 0)).toBeNull();
  });
});

const specs = (doc: string, activeLine: number | null) => {
  const s = EditorState.create({ doc, extensions: guestMarkdown() });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return previewSpecs(s, 0, s.doc.length, (n) => n === activeLine);
};
const hidden = (doc: string, sp: Spec[]) => sp.filter((x) => x.kind === "hide").map((x) => doc.slice(x.from, (x as { to: number }).to));

describe("live preview", () => {
  it("hides bold marks off the active line and shows them on it", () => {
    const doc = "a **bold** b";
    expect(hidden(doc, specs(doc, null))).toEqual(["**", "**"]);
    expect(specs(doc, null).some((x) => x.kind === "mark" && x.cls === "g-lp-strong")).toBe(true);
    expect(hidden(doc, specs(doc, 1))).toEqual([]);
  });
  it("heading marks, links, wikilinks, highlight, inline code", () => {
    const doc = "## Head\n[text](https://x.org) [[Note|alias]] ==hi== `c`";
    const sp = specs(doc, null);
    expect(hidden(doc, sp)).toEqual(expect.arrayContaining(["## ", "[", "](https://x.org)", "[[Note|", "]]", "==", "`"]));
    const link = sp.find((x) => x.kind === "mark" && x.cls === "g-lp-link") as { href?: string; from: number; to: number };
    expect(link.href).toBe("https://x.org");
    expect(doc.slice(link.from, link.to)).toBe("text");
    const wiki = sp.find((x) => x.kind === "mark" && x.cls === "g-lp-wiki") as { wiki?: string };
    expect(wiki.wiki).toBe("Note");
  });
  it("a callout marker is a title, never a link: [!note] Title shows Title, a bare [!tip] shows tip", () => {
    const doc = "> [!note] Callout\n> body\n\n> [!tip]\n> more";
    const sp = specs(doc, null);
    expect(sp.some((x) => x.kind === "mark" && x.cls === "g-lp-link")).toBe(false);
    expect(hidden(doc, sp)).toEqual(expect.arrayContaining(["[!note] ", "[!", "]"]));
    const title = sp.find((x) => x.kind === "mark" && x.cls === "g-lp-callout-title") as { from: number; to: number };
    expect(doc.slice(title.from, title.to)).toBe("Callout");
    const type = sp.find((x) => x.kind === "mark" && x.cls === "g-lp-callout-type") as { from: number; to: number };
    expect(doc.slice(type.from, type.to)).toBe("tip");
  });
  it("frontmatter is one block, not a setext heading", () => {
    const doc = "---\ntitle: x\n---\nbody";
    const sp = specs(doc, null);
    expect(sp.some((x) => x.kind === "line" && x.cls.includes("g-lp-h"))).toBe(false);
    expect(sp.filter((x) => x.kind === "line" && x.cls === "g-lp-fm")).toHaveLength(3);
  });
  it("task markers become a checkbox, bullets a dot; code is left alone", () => {
    const doc = "- [x] done\n- item\n```\n**raw**\n```";
    const sp = specs(doc, null);
    expect(sp.find((x) => x.kind === "task")).toMatchObject({ checked: true, from: 0, to: 5 });
    expect(sp.some((x) => x.kind === "bullet")).toBe(true);
    expect(hidden(doc, sp)).toEqual([]);
  });
  it("raw HTML and script stay text: no widget, no hidden range", () => {
    const doc = '<img src=x onerror="alert(1)"> <script>alert(1)</script> [a](javascript:alert(1))';
    const sp = specs(doc, null);
    expect(sp.filter((x) => x.kind === "task" || x.kind === "rule")).toEqual([]);
    expect(hidden(doc, sp).join("")).not.toContain("<");
  });
});
