import { test } from "node:test";
import assert from "node:assert/strict";
import { Text, ChangeSet } from "@codemirror/state";
import { RemoteBinding } from "../src/shared/binding.ts";

function rig(text = "alpha\nbeta\ngamma") {
  const win = { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, setTimeout, clearTimeout };
  const view = {
    composing: false,
    state: { doc: Text.of(text.split("\n")), selection: { main: { head: text.indexOf("beta") + 2 } } },
    dom: { ownerDocument: { defaultView: win }, isConnected: true },
    contentDOM: {},
    scrollDOM: { getBoundingClientRect: () => ({ top: 0 }) }, documentTop: 0,
    lineBlockAtHeight: () => ({ from: 0, top: 0 }),
    scrollSnapshot: () => ({ map: () => null }),
    dispatch(tr: { changes?: ChangeSet }) {
      if (tr.changes) this.state = { ...this.state, doc: tr.changes.apply(this.state.doc) };
    },
  };
  const b = new RemoteBinding({ docId: "d" as never, fenceGuard: false, now: () => 0 });
  b.attach(view as never);
  return { b, view: view as never as import("@codemirror/view").EditorView & { composing: boolean } };
}

test("IME holds only deltas on the composition line and compositionend releases them in order", () => {
  const { b, view } = rig();
  view.composing = true;
  b.applyRemote([{ from: 6, to: 6, insert: "X" }], false);   // composition line: held
  assert.equal(view.state.doc.toString(), "alpha\nbeta\ngamma");
  b.applyRemote([{ from: 0, to: 0, insert: "Z " }], false);  // elsewhere: immediate, mapped through the hold
  assert.equal(view.state.doc.toString(), "Z alpha\nbeta\ngamma");
  b.endComposition();
  assert.equal(view.state.doc.toString(), "Z alpha\nXbeta\ngamma");
});


test("a composition held past five seconds releases anyway", () => {
  const real = globalThis.setTimeout;
  let release: (() => void) | null = null;
  (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void, ms: number) => { if (ms === 5000) release = f; return 0; };
  try {
    const { b, view } = rig();
    view.composing = true;
    b.applyRemote([{ from: 6, to: 6, insert: "X" }], false);
    assert.equal(view.state.doc.toString(), "alpha\nbeta\ngamma");
    release!();
    assert.equal(view.state.doc.toString(), "alpha\nXbeta\ngamma");
  } finally {
    (globalThis as { setTimeout: unknown }).setTimeout = real;
  }
});

test("a remote delta inside text still pending from before the composition is held with it, not dropped (design-gate C15)", () => {
  const { b, view } = rig();
  b.applyRemote([{ from: 0, to: 0, insert: "HELLO " }], false);   // waits for the next frame
  view.composing = true;
  b.applyRemote([{ from: 2, to: 5, insert: "" }], false);         // edits inside that pending insert, off the composition line
  b.endComposition();
  (b as unknown as { flush(force: boolean): void }).flush(true);  // the frame that was waiting
  assert.equal(view.state.doc.toString(), "HE alpha\nbeta\ngamma");
});
