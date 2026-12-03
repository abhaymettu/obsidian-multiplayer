// 0.2.4 audit P2 table, plugin side. P2-1: the proposals tracker dropped no closed editor and its 1 s interval ran for
// every editor of the session. P2-2: destroy() left the peers frame scheduled. P2-4: the status bar rebuilt its DOM on
// every presence event. P2-7: unload did not send the presence leave before disposing the engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ViewSet } from "../src/view-set.ts";
import { RemoteBinding } from "../src/shared/binding.ts";
import { StatusBar } from "../src/ui/status-bar.ts";
import { Controller } from "../src/controller.ts";

test("P2-1 three views opened and closed: the set is empty and the interval stops", () => {
  const timers = new Set<number>(); let id = 0;
  const vs = new ViewSet<object>(() => undefined, { set: () => { timers.add(++id); return id; }, clear: (t) => { timers.delete(t); } });
  const views = [{}, {}, {}];
  for (const v of views) vs.add(v);
  assert.equal(timers.size, 1, "one interval while views are open");
  for (const v of views) vs.remove(v);
  assert.equal(vs.size, 0);
  assert.equal(timers.size, 0, "no interval with no view open");
});

test("P2-2 destroy cancels the scheduled peers frame: no dispatch after it", () => {
  const frames = new Map<number, () => void>(); let id = 0; let dispatched = 0;
  const win = { requestAnimationFrame: (cb: () => void) => { frames.set(++id, cb); return id; }, cancelAnimationFrame: (n: number) => { frames.delete(n); } };
  const b = new RemoteBinding({ docId: "d" as never, fenceGuard: false, now: () => 0 });
  const view = { state: {}, dom: { isConnected: false, ownerDocument: { defaultView: win } }, dispatch: () => { dispatched++; } };
  b.attach(view as never);
  (b as unknown as { peersDirty: boolean }).peersDirty = true;
  (b as unknown as { peersFrame(): void }).peersFrame();
  assert.equal(frames.size, 1);
  b.destroy();
  assert.equal(frames.size, 0, "the frame is cancelled");
  for (const f of frames.values()) f();
  assert.equal(dispatched, 0);
});

function fakeEl(): Record<string, unknown> & { empties: number } {
  const e: Record<string, unknown> & { empties: number } = {
    empties: 0, dataset: {}, addClass() {}, addEventListener() {}, hide() {}, show() {}, setAttribute() {}, querySelector: () => null,
    empty() { e.empties++; }, createSpan: () => fakeEl(), appendChild: (c: unknown) => c, doc: { createElementNS: () => fakeEl() },
  };
  return e;
}

test("P2-4 100 presence events with the same peers render the status bar once", () => {
  (globalThis as { createSpan?: unknown }).createSpan = () => fakeEl();
  let peers = [{ capIdB64u: "AAAAAAAAAAAAAAAAAAAAAA", name: "Bo", initials: "B", colorIdx: 1, shape: 1, agent: false, role: "collaborator", head: 1 }];
  const ctrl = { host: { settings: { shares: [{ room_id_b64u: "R", root_path: "S" }] } }, engine: {}, views: new Map(), recordFor: () => null, roomState: () => "live", peerViews: () => peers };
  const app = { workspace: { getActiveViewOfType: () => null } };
  const el = fakeEl();
  const sb = new StatusBar(el as never, ctrl as never, app as never, () => undefined);
  const after = el.empties;
  for (let i = 0; i < 100; i++) { peers = peers.map((p) => ({ ...p, head: i })); sb.render(); }
  assert.equal(el.empties - after, 0, "a caret move alone does not rebuild");
  peers = [...peers, { capIdB64u: "AQAAAAAAAAAAAAAAAAAAAA", name: "Cy", initials: "C", colorIdx: 2, shape: 2, agent: false, role: "collaborator", head: 0 }];
  sb.render();
  assert.equal(el.empties - after, 1, "a new peer rebuilds once");
});

test("P2-7 dispose sends the presence leave first, before any await", async () => {
  const calls: string[] = [];
  const ctrl = new Controller({ app: {} as never, settings: { relayUrl: "", displayName: "", initials: "", shares: [] }, save: async () => undefined });
  ctrl.engine = { leave: () => calls.push("leave"), dispose: async () => { calls.push("dispose"); } } as never;
  const p = ctrl.dispose();
  assert.equal(calls[0], "leave", "the leave goes out synchronously, first");
  await p;
  assert.deepEqual(calls, ["leave", "dispose"]);
});
