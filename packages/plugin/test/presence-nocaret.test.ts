// P1-4 (0.2.4): a viewer who never put a cursor in the note is listed but draws no caret. Before, every unfocused
// view sent selection 0, so each "Can view" guest drew a labelled caret on the first character of the note.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteBinding } from "../src/shared/binding.ts";

test("C47 C48 presence says noCaret until the editor has had focus, then never again", () => {
  const g = globalThis as unknown as { window?: unknown };
  const had = g.window;   // the stub runs the throttle at once; null keeps presenceTimer clear after it ran
  g.window = { ...(had as object), setTimeout: (f: () => void) => (f(), null), clearTimeout: () => {} };
  try {
    const sent: Array<{ anchor: number; head: number; noCaret?: boolean }> = [];
    const b = new RemoteBinding({ docId: "d" as never });
    const view = { hasFocus: false, state: { selection: { main: { anchor: 0, head: 0 } } } };
    b.attach(view as never);
    b.setBound({ presence: (p: (typeof sent)[0]) => sent.push(p) } as never);
    assert.equal(sent.at(-1)?.noCaret, true, "opened, never focused");
    view.hasFocus = true;
    view.state.selection.main = { anchor: 7, head: 7 };
    b.sendPresence();
    assert.equal(sent.at(-1)?.noCaret, undefined, "focused: the caret is real");
    assert.equal(sent.at(-1)?.head, 7);
    view.hasFocus = false;
    b.sendPresence();
    assert.equal(sent.at(-1)?.noCaret, undefined, "blurred later: the caret stays where it was left");
  } finally {
    g.window = had;
  }
});
