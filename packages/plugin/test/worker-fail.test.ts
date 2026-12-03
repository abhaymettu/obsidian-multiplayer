// P1-10 (0.2.4 audit): a payload inflate failure or a Worker crash only logged, so every engine call hung and the
// status bar spun on "Catching up". Pass: calls reject within 1 s, the client respawns the Worker once, then emits one
// ENGINE_FAILED alert, and the plugin shows one Notice with the copy table's words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../src/engine-worker.ts";
import { Controller } from "../src/controller.ts";
import { COPY } from "../src/shared/copy.ts";
import { notices } from "./obsidian-stub.ts";

const clock = { now: () => Date.now(), setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (t: unknown) => clearTimeout(t as number) };
const opts = { transport: null, keys: { get: async () => null, set: async () => undefined }, store: null, clock, random: null, platform: "desktop", relayUrl: "ws://relay", deviceName: "x" } as never;

test("a failing payload inflate: the call rejects within 1 s, one respawn, then one ENGINE_FAILED alert", async () => {
  let inflates = 0;
  const e = createEngine(opts, { inflate: async () => { inflates++; throw new Error("inflate failed"); } });
  const alerts: string[] = [];
  e.on("alert", (ev) => { if (ev.type === "alert") alerts.push(ev.alert.code); });
  const settled = (p: Promise<unknown>) => Promise.race([p.then(() => "resolved", () => "rejected"), new Promise((r) => setTimeout(() => r("pending after 1 s"), 1000))]);
  assert.equal(await settled(e.createShare("Notes", "folder")), "rejected");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(alerts, ["ENGINE_FAILED"]);
  assert.equal(inflates, 4, "two spawns, two parts each");
  assert.equal(await settled(e.createShare("Other", "folder")), "rejected");
  assert.equal(inflates, 4, "no third spawn");
});

test("ENGINE_FAILED shows one Notice with the copy table's words", () => {
  const ctrl = new Controller({ app: {} as never, settings: { relayUrl: "", displayName: "", initials: "", shares: [] }, save: async () => undefined });
  const n0 = notices.length;
  const fire = () => (ctrl as unknown as { onEvent(e: unknown): void }).onEvent({ type: "alert", alert: { code: "ENGINE_FAILED", roomIdB64u: "", detail: "inflate failed" } });
  fire(); fire();
  assert.deepEqual(notices.slice(n0), [COPY.ENGINE_FAILED]);
});

test("QUOTA_EXCEEDED (design-gate C48): one Notice 'This share is full.'", () => {
  const ctrl = new Controller({ app: {} as never, settings: { relayUrl: "", displayName: "", initials: "", shares: [] }, save: async () => undefined });
  const n0 = notices.length;
  const fire = () => (ctrl as unknown as { onEvent(e: unknown): void }).onEvent({ type: "alert", alert: { code: "QUOTA_EXCEEDED", roomIdB64u: "r1", detail: "room over quota" } });
  fire(); fire();
  assert.deepEqual(notices.slice(n0), [COPY.QUOTA_EXCEEDED]);
});

test("Sync turned on over shares (design-gate U4): the poll asks for the Sync notice for every share", () => {
  const shares = [{ room_id_b64u: "r1", root_path: "A" }, { room_id_b64u: "r2", root_path: "B" }];
  const ctrl = new Controller({ app: {} as never, settings: { relayUrl: "", displayName: "", initials: "", shares } as never, save: async () => undefined });
  const asked: string[] = [];
  const c = ctrl as unknown as { showSyncNotice(r: string, a: boolean): void; pollSyncScope(): void; syncPlugin(): unknown };
  c.showSyncNotice = (r) => { asked.push(r); };
  let on = false;
  c.syncPlugin = () => (on ? { enabled: true, instance: { vaultId: "v", ignoreFolders: [] } } : undefined);
  c.pollSyncScope(); asked.length = 0;   // the first read sets the baseline
  on = true; c.pollSyncScope(); c.pollSyncScope();
  assert.deepEqual(asked, ["r1", "r2"]);
});

test("a name change in settings reaches the running engine (design-gate U3)", () => {
  const settings = { relayUrl: "", displayName: "Ann", initials: "", shares: [] };
  const ctrl = new Controller({ app: {} as never, settings: settings as never, save: async () => undefined });
  const got: unknown[] = [];
  (ctrl as unknown as { engine: unknown }).engine = { setName: (n: string, i?: string) => got.push([n, i]) };
  settings.displayName = "Bea"; settings.initials = "BZ";
  ctrl.rename();
  assert.deepEqual(got, [["Bea", "BZ"]]);
});
