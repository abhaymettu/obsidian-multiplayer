import { test } from "node:test";
import assert from "node:assert/strict";
import { installLifecycle } from "../src/lifecycle.ts";

function rig(platform: { isMobile: boolean }) {
  const listeners = new Map<string, Array<() => void>>();
  const doc = { visibilityState: "visible", addEventListener: (t: string, f: () => void) => listeners.set(`${t}`, [...listeners.get(t) ?? [], f]) };
  const win = { document: doc, addEventListener: (t: string, f: () => void) => listeners.set(`win:${t}`, [...listeners.get(`win:${t}`) ?? [], f]) };
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { window?: unknown }).window = win;
  const calls: Array<unknown> = [];
  const flush: string[] = [];
  const ctrl = {
    views: new Map([[{}, { binding: { flush: () => flush.push("flush") } }]]),
    suspend: async (o: unknown) => { calls.push(["suspend", o]); },
    resume: async () => { calls.push(["resume"]); },
  };
  const plugin = { registerDomEvent: (el: unknown, t: string, f: () => void) => (el === doc ? listeners.set(t, [...listeners.get(t) ?? [], f]) : listeners.set(`win:${t}`, [...listeners.get(`win:${t}`) ?? [], f])), register: () => {} };
  installLifecycle(plugin as never, ctrl as never, platform as never);
  return { listeners, calls, flush, doc };
}

test("desktop hidden does not suspend or stop sync; visible does not restart", () => {
  const r = rig({ isMobile: false });
  r.doc.visibilityState = "hidden";
  for (const f of r.listeners.get("visibilitychange") ?? []) f();
  assert.deepEqual(r.calls, []);
  r.doc.visibilityState = "visible";
  for (const f of r.listeners.get("visibilitychange") ?? []) f();
  assert.deepEqual(r.calls, []);
});

test("mobile hidden flushes bindings then suspends with a 1500 ms drain", () => {
  const r = rig({ isMobile: true });
  r.doc.visibilityState = "hidden";
  for (const f of r.listeners.get("visibilitychange") ?? []) f();
  assert.deepEqual(r.flush, ["flush"]);
  assert.deepEqual(r.calls, [["suspend", { drainMs: 1500 }]]);
});
