// Formatting commands for the Web Guest editor. Each one is a single minimal ChangeSet over the note text (bold on
// "foo" is exactly two inserts of "**"), so RemoteBinding forwards it to the share like typing. Nothing here parses
// Markdown into a tree or writes it back out.
import { EditorSelection, type EditorState, type StateCommand, type TransactionSpec } from "@codemirror/state";

export type WrapMark = "**" | "*" | "~~" | "==" | "`";
const LINE_PREFIX = /^(\s*)(#{1,6} |- \[[ xX]\] |[-*+] |\d+[.)] |> )?/;

function run(state: EditorState, dispatch: (tr: ReturnType<EditorState["update"]>) => void, spec: TransactionSpec | null): boolean {
  if (!spec || state.readOnly) return false;
  dispatch(state.update({ ...spec, scrollIntoView: true, userEvent: "input.format" }));
  return true;
}

/** Wrap each selection in `mark`, or unwrap it when the marks already sit just inside or just outside it. An empty
 *  selection inserts a pair with the caret between. */
export function wrapSpec(state: EditorState, mark: WrapMark): TransactionSpec {
  const n = mark.length;
  return state.changeByRange((r) => {
    const doc = state.doc;
    const before = doc.sliceString(Math.max(0, r.from - n), r.from);
    const after = doc.sliceString(r.to, Math.min(doc.length, r.to + n));
    // "**" around "*x*" is bold, not italic plus a stray star: only unwrap a single "*" when it is not part of "**"
    const single = mark === "*";
    const outside = before === mark && after === mark
      && !(single && (doc.sliceString(r.from - 2, r.from) === "**" || doc.sliceString(r.to, r.to + 2) === "**"));
    if (outside) {
      return { changes: [{ from: r.from - n, to: r.from }, { from: r.to, to: r.to + n }], range: EditorSelection.range(r.from - n, r.to - n) };
    }
    const inner = doc.sliceString(r.from, r.to);
    if (inner.length >= 2 * n && inner.startsWith(mark) && inner.endsWith(mark) && !(single && inner.startsWith("**"))) {
      return { changes: [{ from: r.from, to: r.from + n }, { from: r.to - n, to: r.to }], range: EditorSelection.range(r.from, r.to - 2 * n) };
    }
    if (r.empty) return { changes: { from: r.from, insert: mark + mark }, range: EditorSelection.cursor(r.from + n) };
    return { changes: [{ from: r.from, insert: mark }, { from: r.to, insert: mark }], range: EditorSelection.range(r.from + n, r.to + n) };
  });
}

function eachLine(state: EditorState, fn: (line: { from: number; text: string; number: number }, index: number) => { from: number; to: number; insert: string } | null): TransactionSpec {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  const seen = new Set<number>();
  let i = 0;
  for (const r of state.selection.ranges) {
    const end = state.doc.lineAt(r.to);
    for (let l = state.doc.lineAt(r.from); ; l = state.doc.line(l.number + 1)) {
      if (!seen.has(l.number)) {
        seen.add(l.number);
        const c = fn(l, i++);
        if (c) changes.push(c);
      }
      if (l.number >= end.number) break;
    }
  }
  return { changes };
}

/** "# " to "## " to "### " to none, by the first selected line. */
export function headingSpec(state: EditorState): TransactionSpec {
  const first = state.doc.lineAt(state.selection.main.from);
  const level = /^(#{1,6}) /.exec(first.text)?.[1].length ?? 0;
  const next = level >= 3 ? 0 : level + 1;
  return eachLine(state, (l) => {
    const m = /^(#{1,6} )?/.exec(l.text)!;
    const want = next ? "#".repeat(next) + " " : "";
    return m[0] === want ? null : { from: l.from, to: l.from + m[0].length, insert: want };
  });
}

export type LinePrefix = "- " | "1. " | "- [ ] " | "> ";

/** Toggle a list, task or quote prefix on every selected line. A line with another list prefix switches to this one;
 *  when every line already has it, it comes off. Numbered lists count up from 1. */
export function prefixSpec(state: EditorState, prefix: LinePrefix): TransactionSpec {
  const kind = (p: string) => (/^\d+[.)] $/.test(p) ? "1. " : /^- \[[ xX]\] $/.test(p) ? "- [ ] " : /^[-*+] $/.test(p) ? "- " : p);
  const lines: Array<{ from: number; text: string }> = [];
  eachLine(state, (l) => (lines.push(l), null));
  const all = lines.every((l) => kind(LINE_PREFIX.exec(l.text)![2] ?? "") === prefix);
  return eachLine(state, (l, i) => {
    const m = LINE_PREFIX.exec(l.text)!;
    const indent = m[1].length, cur = m[2] ?? "";
    if (cur.startsWith("#")) return null;
    const want = all ? "" : prefix === "1. " ? `${i + 1}. ` : prefix;
    return cur === want ? null : { from: l.from + indent, to: l.from + indent + cur.length, insert: want };
  });
}

const URL_RE = /^(https?:\/\/|mailto:)\S+$/;
/** The selection becomes "[sel]()" with the caret in the parens; a selected URL becomes "[](url)" with the caret in
 *  the brackets; nothing selected gives "[]()" with the caret in the brackets. */
export function linkSpec(state: EditorState): TransactionSpec {
  return state.changeByRange((r) => {
    const sel = state.doc.sliceString(r.from, r.to);
    if (r.empty) return { changes: { from: r.from, insert: "[]()" }, range: EditorSelection.cursor(r.from + 1) };
    if (URL_RE.test(sel)) return { changes: [{ from: r.from, insert: "[](" }, { from: r.to, insert: ")" }], range: EditorSelection.cursor(r.from + 1) };
    return { changes: [{ from: r.from, insert: "[" }, { from: r.to, insert: "]()" }], range: EditorSelection.cursor(r.to + 3) };
  });
}

/** Flip the task box on the line at pos: exactly one character changes. */
export function taskSpec(state: EditorState, pos: number): TransactionSpec | null {
  const line = state.doc.lineAt(pos);
  const m = /^(\s*[-*+] \[)([ xX])\]/.exec(line.text);
  if (!m) return null;
  const at = line.from + m[1].length;
  return { changes: { from: at, to: at + 1, insert: m[2] === " " ? "x" : " " } };
}

export const toggleWrap = (mark: WrapMark): StateCommand => ({ state, dispatch }) => run(state, dispatch, wrapSpec(state, mark));
export const cycleHeading: StateCommand = ({ state, dispatch }) => run(state, dispatch, headingSpec(state));
export const toggleLinePrefix = (p: LinePrefix): StateCommand => ({ state, dispatch }) => run(state, dispatch, prefixSpec(state, p));
export const insertLink: StateCommand = ({ state, dispatch }) => run(state, dispatch, linkSpec(state));
export const toggleTaskAtCaret: StateCommand = ({ state, dispatch }) => run(state, dispatch, taskSpec(state, state.selection.main.head));
