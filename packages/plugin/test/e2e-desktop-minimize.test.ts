import { test } from "node:test";
import assert from "node:assert/strict";
import { installLifecycle } from "../src/lifecycle.ts";

test("desktop visibility changes leave sync running", () => {
  const listeners: Array<() => void> = [];
  const doc = { visibilityState: "hidden", addEventListener: (_t: string, f: () => void) => listeners.push(f) };
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { window?: unknown }).window = { document: doc, addEventListener: () => {} };
  const calls: string[] = [];
  installLifecycle({ registerDomEvent: (_e: unknown, _t: string, f: () => void) => listeners.push(f) } as never, {
    views: new Map(), suspend: async () => { calls.push("suspend"); }, resume: async () => { calls.push("resume"); },
  } as never, { isMobile: false });
  for (const f of [...listeners]) f();
  assert.deepEqual(calls, []);
});
