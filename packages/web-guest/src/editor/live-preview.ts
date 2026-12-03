// Live Preview for the Web Guest, in the manner of Obsidian's own editor: on every line the selection does not touch,
// Markdown marks are hidden and their text is styled; on the lines being edited every character shows. Reading mode
// applies it to all lines. The note's text is never re-rendered as HTML: only CodeMirror decorations over the same
// text, so offsets stay 1:1 for the binding and remote carets, and a "<script>" in a note stays visible text.
import { type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { tags as t } from "@lezer/highlight";

type MdExt = NonNullable<NonNullable<Parameters<typeof markdown>[0]>["extensions"]>;

/** YAML frontmatter as one block, so "---\ntitle: x\n---" is not read as a setext heading. */
const frontmatter: MdExt = {
  defineNodes: [{ name: "Frontmatter", block: true, style: t.meta }, { name: "FrontmatterMark", style: t.processingInstruction }],
  parseBlock: [{
    name: "Frontmatter",
    before: "HorizontalRule",
    parse(cx, line) {
      if (cx.lineStart !== 0 || line.text !== "---") return false;
      const start = cx.lineStart;
      const marks = [cx.elt("FrontmatterMark", start, start + 3)];
      while (cx.nextLine()) {
        if (line.text === "---" || line.text === "...") {
          marks.push(cx.elt("FrontmatterMark", cx.lineStart, cx.lineStart + 3));
          const end = cx.lineStart + 3;
          cx.nextLine();
          cx.addElement(cx.elt("Frontmatter", start, end, marks));
          return true;
        }
      }
      cx.addElement(cx.elt("Frontmatter", start, cx.prevLineEnd(), marks));
      return true;
    },
  }],
};

/** GFM (tables, tasks, strikethrough) plus frontmatter, as Obsidian reads a note. */
export function guestMarkdown(): Extension {
  return markdown({ base: markdownLanguage, extensions: frontmatter });
}

export type Spec =
  | { kind: "hide"; from: number; to: number }
  | { kind: "mark"; from: number; to: number; cls: string; href?: string; wiki?: string }
  | { kind: "line"; from: number; cls: string }
  | { kind: "task"; from: number; to: number; checked: boolean }
  | { kind: "bullet"; from: number; to: number }
  | { kind: "rule"; from: number; to: number };

const HIDE_MARKS = new Set(["EmphasisMark", "StrikethroughMark", "CodeMark"]);
const STYLE: Record<string, string> = { Emphasis: "g-lp-em", StrongEmphasis: "g-lp-strong", Strikethrough: "g-lp-strike", InlineCode: "g-lp-code" };
const CODE_BLOCKS = new Set(["FencedCode", "CodeBlock", "Frontmatter", "HTMLBlock", "CommentBlock"]);
const WIKI = /!?\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g;
const HIGHLIGHT = /==(?=\S)([^=\n]+?)==/g;
const TAG = /(^|[\s(])(#[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu;
const MATH = /\$\$[^$]+\$\$|\$(?=\S)[^$\n]+?\$/g;

/** Decorations for the text between from and to. `active(lineNumber)` says which lines show raw Markdown. Pure over
 *  the state, so tests run it without a DOM. */
export function previewSpecs(state: EditorState, from: number, to: number, active: (line: number) => boolean): Spec[] {
  const out: Spec[] = [];
  const doc = state.doc;
  const off = (pos: number) => !active(doc.lineAt(pos).number);
  const code: Array<[number, number]> = [];
  /** "[!type]" right after a line's quote marks: the callout marker */
  const calloutAt = (a: number, b: number) => /^\[![\w-]+\]$/.test(doc.sliceString(a, b)) && /^(?:>\s*)+$/.test(doc.sliceString(doc.lineAt(a).from, a));
  const lineCls = (a: number, b: number, cls: string) => {
    for (let l = doc.lineAt(a).number, e = doc.lineAt(b).number; l <= e; l++) out.push({ kind: "line", from: doc.line(l).from, cls });
  };
  syntaxTree(state).iterate({
    from, to,
    enter: (n) => {
      const name = n.name;
      if (CODE_BLOCKS.has(name)) {
        code.push([n.from, n.to]);
        lineCls(n.from, n.to, name === "Frontmatter" ? "g-lp-fm" : "g-lp-codeblock");
        return false;
      }
      const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
      if (h) { lineCls(n.from, n.to, `g-lp-h g-lp-h${h[1]}`); return; }
      if (name === "Blockquote") { lineCls(n.from, n.to, /^>\s*\[![\w-]+\]/.test(doc.sliceString(n.from, Math.min(n.to, n.from + 40))) ? "g-lp-quote g-lp-callout" : "g-lp-quote"); return; }
      if (name === "Table") { lineCls(n.from, n.to, "g-lp-table"); return false; }
      if (name === "InlineCode") code.push([n.from, n.to]);
      if (STYLE[name] && off(n.from)) out.push({ kind: "mark", from: n.from, to: n.to, cls: STYLE[name] });
      if (!off(n.from)) return;
      if (name === "HeaderMark") {
        const sp = doc.sliceString(n.to, n.to + 1) === " " ? 1 : 0;
        if (n.from === doc.lineAt(n.from).from) out.push({ kind: "hide", from: n.from, to: n.to + sp });
      } else if (name === "QuoteMark") {
        out.push({ kind: "hide", from: n.from, to: n.to + (doc.sliceString(n.to, n.to + 1) === " " ? 1 : 0) });
      } else if (HIDE_MARKS.has(name)) {
        if (n.node.parent?.name !== "FencedCode") out.push({ kind: "hide", from: n.from, to: n.to });
      } else if (name === "Link" && calloutAt(n.from, n.to)) {
        // "> [!note] Title" shows Title; a bare "> [!tip]" shows its type. The marker is never a link.
        const line = doc.lineAt(n.from), rest = doc.sliceString(n.to, line.to);
        if (rest.trim()) {
          const sp = rest.length - rest.trimStart().length;
          out.push({ kind: "hide", from: n.from, to: n.to + sp });
          out.push({ kind: "mark", from: n.to + sp, to: line.to, cls: "g-lp-callout-title" });
        } else {
          out.push({ kind: "hide", from: n.from, to: n.from + 2 });
          out.push({ kind: "mark", from: n.from + 2, to: n.to - 1, cls: "g-lp-callout-type" });
          out.push({ kind: "hide", from: n.to - 1, to: n.to });
        }
      } else if (name === "Link") {
        const marks = n.node.getChildren("LinkMark");
        const url = n.node.getChild("URL");
        if (marks.length >= 2 && doc.sliceString(n.from, n.from + 1) === "[") {
          const close = marks[1];
          out.push({ kind: "hide", from: n.from, to: marks[0].to });
          out.push({ kind: "mark", from: marks[0].to, to: close.from, cls: "g-lp-link", href: url ? doc.sliceString(url.from, url.to) : undefined });
          out.push({ kind: "hide", from: close.from, to: n.to });
        }
        return false;
      } else if (name === "ListItem") {
        const mark = n.node.getChild("ListMark");
        const task = n.node.getChild("Task")?.getChild("TaskMarker");
        if (mark && task && task.from === mark.to + 1) {
          out.push({ kind: "task", from: mark.from, to: task.to, checked: /\[[xX]\]/.test(doc.sliceString(task.from, task.to)) });
        } else if (mark && /^[-*+]$/.test(doc.sliceString(mark.from, mark.to))) {
          out.push({ kind: "bullet", from: mark.from, to: mark.to });
        }
      } else if (name === "HorizontalRule") {
        out.push({ kind: "rule", from: n.from, to: n.to });
      }
    },
  });
  // Obsidian syntax the Lezer grammar does not know, by pattern over the visible lines, never inside code
  const inCode = (a: number, b: number) => code.some(([x, y]) => a < y && b > x);
  for (let pos = from; pos <= to;) {
    const line = doc.lineAt(pos);
    const hidden = off(line.from);
    for (const m of line.text.matchAll(WIKI)) {
      const a = line.from + m.index, b = a + m[0].length;
      if (inCode(a, b)) continue;
      const open = m[0].startsWith("!") ? 3 : 2;
      const shown = m[2] ? b - 2 - m[2].length : a + open;
      if (hidden) out.push({ kind: "hide", from: a, to: shown }, { kind: "hide", from: b - 2, to: b });
      out.push({ kind: "mark", from: hidden ? shown : a, to: hidden ? b - 2 : b, cls: "g-lp-wiki", wiki: m[1].trim() });
    }
    for (const m of line.text.matchAll(HIGHLIGHT)) {
      const a = line.from + m.index, b = a + m[0].length;
      if (inCode(a, b)) continue;
      if (hidden) out.push({ kind: "hide", from: a, to: a + 2 }, { kind: "hide", from: b - 2, to: b });
      out.push({ kind: "mark", from: hidden ? a + 2 : a, to: hidden ? b - 2 : b, cls: "g-lp-hl" });
    }
    for (const m of line.text.matchAll(TAG)) {
      const a = line.from + m.index + m[1].length, b = a + m[2].length;
      if (!inCode(a, b) && !(line.text.startsWith("#") && m.index === 0 && /^#{1,6} /.test(line.text))) out.push({ kind: "mark", from: a, to: b, cls: "g-lp-tag" });
    }
    for (const m of line.text.matchAll(MATH)) {
      const a = line.from + m.index, b = a + m[0].length;
      if (!inCode(a, b)) out.push({ kind: "mark", from: a, to: b, cls: "g-lp-math" });
    }
    pos = line.to + 1;
  }
  return out;
}

class Checkbox extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) { super(); }
  override eq(o: Checkbox) { return o.checked === this.checked && o.pos === this.pos; }
  override toDOM() {
    const box = createEl("input", { cls: "g-lp-task", attr: { type: "checkbox", "aria-label": this.checked ? "Done" : "To do", "data-task": String(this.pos) } });
    box.checked = this.checked;
    return box;
  }
  override ignoreEvent() { return false; }
}
class Bullet extends WidgetType {
  override eq() { return true; }
  override toDOM() { return createSpan({ cls: "g-lp-bullet", text: "•" }); }
}
class Rule extends WidgetType {
  override eq() { return true; }
  override toDOM() { return createSpan({ cls: "g-lp-rule" }); }
}

function toRanges(specs: Spec[]): Array<Range<Decoration>> {
  const out: Array<Range<Decoration>> = [];
  const lines = new Map<number, string>();
  for (const s of specs) {
    if (s.kind === "line") lines.set(s.from, lines.has(s.from) ? `${lines.get(s.from)} ${s.cls}` : s.cls);
    else if (s.kind === "hide") { if (s.to > s.from) out.push(Decoration.replace({}).range(s.from, s.to)); }
    else if (s.kind === "mark") {
      if (s.to <= s.from) continue;
      const attributes: Record<string, string> = {};
      if (s.href) attributes["data-href"] = s.href;
      if (s.wiki) attributes["data-wiki"] = s.wiki;
      out.push(Decoration.mark({ class: s.cls, attributes }).range(s.from, s.to));
    } else if (s.kind === "task") out.push(Decoration.replace({ widget: new Checkbox(s.checked, s.from) }).range(s.from, s.to));
    else if (s.kind === "bullet") out.push(Decoration.replace({ widget: new Bullet() }).range(s.from, s.to));
    else out.push(Decoration.replace({ widget: new Rule() }).range(s.from, s.to));
  }
  for (const [from, cls] of lines) out.push(Decoration.line({ class: cls }).range(from));
  return out;
}

export interface PreviewOptions {
  /** true: every line renders (Reading mode, or a share that cannot be edited) */
  reading: () => boolean;
}

/** The live-preview ViewPlugin; rebuilt on doc, selection, viewport or mode change, over the visible ranges only. */
export function livePreview(opts: PreviewOptions): Extension {
  const build = (view: EditorView): DecorationSet => {
    const state = view.state;
    const reading = opts.reading();
    const act = new Set<number>();
    if (!reading) for (const r of state.selection.ranges) for (let l = state.doc.lineAt(r.from).number, e = state.doc.lineAt(r.to).number; l <= e; l++) act.add(l);
    const all: Array<Range<Decoration>> = [];
    for (const { from, to } of view.visibleRanges) all.push(...toRanges(previewSpecs(state, from, to, (n) => act.has(n))));
    return Decoration.set(all, true);
  };
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    reading: boolean;
    constructor(view: EditorView) { this.decorations = build(view); this.reading = opts.reading(); }
    update(u: ViewUpdate) {
      const reading = opts.reading();
      if (u.docChanged || u.selectionSet || u.viewportChanged || reading !== this.reading || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.reading = reading;
        this.decorations = build(u.view);
      }
    }
  }, { decorations: (v) => v.decorations });
}
