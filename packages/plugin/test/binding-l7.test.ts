// L7 (UNIFIED-SPEC 5.5), design-gate C34: remote agent ops coalesce at 10 Hz per doc; people's ops are never coalesced
// behind agent work. Authorship comes from the engine's op stream (author cert), handed to the binding by noteOp.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";
import { RemoteBinding, AGENT_FLUSH_MS } from "../src/shared/binding.ts";

function rig() {
  let t = 1000;
  const b = new RemoteBinding({ docId: "d" as never, now: () => t });
  const timers: number[] = [];
  const win = { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} };
  const view = { state: { doc: Text.of(["x".repeat(400)]) }, dom: { ownerDocument: { defaultView: win } } };
  b.attach(view as never);
  const real = globalThis.setTimeout;
  (globalThis as { setTimeout: unknown }).setTimeout = (_f: unknown, ms: number) => (timers.push(ms), 0);
  return {
    b,
    timers,
    tick: (ms: number) => (t += ms),
    mode: () => (b as unknown as { scheduled: string }).scheduled,
    reset: () => (b as unknown as { cancel(): void }).cancel(),
    restore: () => ((globalThis as { setTimeout: unknown }).setTimeout = real),
  };
}

test("agent ops alone wait for the 10 Hz agent flush; a person's op takes the next frame", () => {
  const r = rig();
  try {
    r.b.noteOp(true);
    r.b.applyRemote([{ from: 0, to: 0, insert: "a" }], false);
    assert.equal(r.mode(), "agent");
    assert.equal(r.timers.at(-1), AGENT_FLUSH_MS);
    r.reset();
    r.tick(50);
    r.b.noteOp(false);
    r.b.applyRemote([{ from: 0, to: 0, insert: "h" }], false);
    assert.equal(r.mode(), "raf");
  } finally {
    r.restore();
  }
});

test("an agent swarm never pushes people's ops into the flood timer", () => {
  const r = rig();
  try {
    for (let i = 0; i < 200; i++) {
      r.b.noteOp(true);
      r.b.applyRemote([{ from: 0, to: 0, insert: "a" }], false);
      r.tick(4);
    }
    r.reset();
    r.tick(400);
    r.b.noteOp(false);
    r.b.applyRemote([{ from: 0, to: 0, insert: "h" }], false);
    assert.equal(r.mode(), "raf");
  } finally {
    r.restore();
  }
});

// design-gate 13:51 C1-C4: the engine's doc subscription fires inside import, before the op event that names the
// author, so the binding sees applyRemote first and noteOp second (real order on Obsidian and Web Guest)
test("C2: real order (applyRemote, then noteOp(agent)) moves an isolated agent op to the 10 Hz lane", () => {
  const r = rig();
  try {
    r.b.applyRemote([{ from: 0, to: 0, insert: "a" }], false);
    r.b.noteOp(true);
    assert.equal(r.mode(), "agent");
    assert.equal(r.timers.at(-1), AGENT_FLUSH_MS);
  } finally {
    r.restore();
  }
});

test("C3: a person's op right after agent ops, in real order, takes the next frame, never the agent timer", () => {
  const r = rig();
  try {
    r.b.applyRemote([{ from: 0, to: 0, insert: "a" }], false);
    r.b.noteOp(true);
    r.reset();
    r.tick(200);
    r.b.applyRemote([{ from: 0, to: 0, insert: "h" }], false);
    r.b.noteOp(false);
    assert.equal(r.mode(), "raf");
    // a batch carrying a person's op and an agent's op stays on the frame
    r.reset();
    r.tick(400);
    r.b.applyRemote([{ from: 0, to: 0, insert: "h" }, { from: 0, to: 0, insert: "a" }], false);
    r.b.noteOp(false);
    r.b.noteOp(true);
    assert.equal(r.mode(), "raf");
  } finally {
    r.restore();
  }
});

test("C4: agent ops in real order never count toward the people's flood rate", () => {
  const r = rig();
  try {
    for (let i = 0; i < 200; i++) {
      r.b.applyRemote([{ from: 0, to: 0, insert: "a" }], false);
      r.b.noteOp(true);
      r.tick(4);
    }
    assert.equal((r.b as unknown as { flooding(): boolean }).flooding(), false);
    r.reset();
    r.tick(400);
    r.b.applyRemote([{ from: 0, to: 0, insert: "h" }], false);
    r.b.noteOp(false);
    assert.equal(r.mode(), "raf");
  } finally {
    r.restore();
  }
});
