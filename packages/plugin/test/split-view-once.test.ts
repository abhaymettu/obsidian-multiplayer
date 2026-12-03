// Split view on a shared note (live prod 2026-12-02, design C52): Obsidian mirrors an edit in one pane into every other source pane
// of the same file. MarkdownView debounces onInternalDataChange by 10 ms, then each other pane's editor set() diffs its
// text to the edited pane's and dispatches that as one userEvent "set" transaction. Each pane's binding forwarded it,
// so the share got duplicates the host never showed. A "set" that leaves a pane equal to another live pane of the same
// file is that mirror: it is already in the share. Late or batched mirrors (several keystrokes in one "set") included.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { RemoteBinding } from "../src/shared/binding.ts";
import type { TextDelta } from "@obsidian-mp/core";

function pane(key: string | undefined, sent: TextDelta[][], doc = "Hello") {
  const b = new RemoteBinding({ docId: "d" as never, fenceGuard: false, now: () => 0, ...(key ? { key } : {}) });
  (b as unknown as { bound: unknown }).bound = { local: (d: TextDelta[]) => sent.push(d), presence() {}, undo: () => false, redo: () => false, unbind() {} };
  const view = { state: EditorState.create({ doc }), dom: { isConnected: false } } as unknown as EditorView;
  b.attach(view);
  // the update listener runs after the view holds the new state
  const apply = (spec: TransactionSpec) => { const tr = view.state.update(spec); (view as { state: EditorState }).state = tr.state; b.onLocal(tr); };
  const type = (insert: string) => apply({ changes: { from: view.state.doc.length, insert }, userEvent: "input.type" });
  // Obsidian's set(): one change from this pane's text to the given text
  const set = (text: string) => {
    const cur = view.state.doc.toString();
    let p = 0; while (p < cur.length && p < text.length && cur[p] === text[p]) p++;
    let s = 0; while (s < cur.length - p && s < text.length - p && cur[cur.length - 1 - s] === text[text.length - 1 - s]) s++;
    apply({ changes: { from: p, to: cur.length - s, insert: text.slice(p, text.length - s) }, userEvent: "set" });
  };
  return { b, view, type, set, text: () => view.state.doc.toString() };
}

test("a typed change and its mirror in the other pane forward once", () => {
  const sent: TextDelta[][] = [];
  const a = pane("room\nnote.md", sent), b = pane("room\nnote.md", sent);
  a.type("a"); b.set(a.text());
  assert.equal(sent.length, 1);
});

test("a late mirror that batches two keystrokes forwards nothing more", () => {
  const sent: TextDelta[][] = [];
  const a = pane("room\nlate.md", sent), b = pane("room\nlate.md", sent);
  a.type("g"); a.type("d"); b.set(a.text());
  assert.deepEqual(sent.map((d) => d[0]?.insert), ["g", "d"]);
});

test("three panes forward once", () => {
  const sent: TextDelta[][] = [];
  const [a, b, c] = [pane("k3", sent), pane("k3", sent), pane("k3", sent)];
  a.type("a"); b.set(a.text()); c.set(a.text());
  assert.equal(sent.length, 1);
});

test("a file changed outside the editor reaches every pane as set: forwarded once", () => {
  const sent: TextDelta[][] = [];
  const a = pane("k6", sent), b = pane("k6", sent);
  a.set("Hello, world"); b.set("Hello, world");
  assert.equal(sent.length, 1);
});

test("typing in either pane, other files and the keyless guest all forward", () => {
  const sent: TextDelta[][] = [];
  const a = pane("k4", sent), b = pane("k4", sent), other = pane("k5", sent), g1 = pane(undefined, sent), g2 = pane(undefined, sent);
  a.type("a"); b.set(a.text());
  b.type("b"); a.set(b.text());
  a.type("a");                 // the same pane typing the same change again is a new edit
  other.type("a");
  g1.type("a"); g2.type("a");
  assert.equal(sent.length, 6);
});

test("a destroyed pane is no longer a sibling", () => {
  const sent: TextDelta[][] = [];
  const a = pane("k7", sent), b = pane("k7", sent);
  a.b.destroy();
  b.set("Hello");              // no change against itself
  b.set("Hello!");
  assert.equal(sent.length, 1);
});
