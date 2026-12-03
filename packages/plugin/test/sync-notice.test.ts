// The Obsidian Sync overlap notice (SPEC 6.10). On 0.2.4 it was sticky (timeout 0) with no Dismiss, came back on every
// launch (shown-set in memory only) and stacked one per share. Pass: at most one per vault, ever (the shown flag is
// saved in data.json), it closes by itself, it has a Dismiss button, and dual-channel mode still turns on. The advice
// stays as a quiet row in the plugin's settings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Controller, type Settings, dataOf, settingsFromData } from "../src/controller.ts";
import { noticeLog } from "./obsidian-stub.ts";

const SYNC_ON = { enabled: true, instance: { vaultId: "v", ignoreFolders: [] as string[] } };
const shares = () => [{ room_id_b64u: "r1", root_path: "A" }, { room_id_b64u: "r2", root_path: "B" }];
function ctrl(settings: Partial<Settings>, saved: Array<Partial<Settings>> = []) {
  const opened: string[] = [];
  const app = { setting: { open: () => opened.push("open"), openTabById: (id: string) => opened.push(id) } };
  const s = { relayUrl: "", shareOrigin: "", displayName: "", initials: "", shares: [], ...settings } as Settings;
  const c = new Controller({ app: app as never, settings: s, save: async () => { saved.push(JSON.parse(JSON.stringify(s))); } });
  (c as unknown as { syncPlugin(): unknown }).syncPlugin = () => SYNC_ON;
  return { c, s, opened };
}
const syncNotices = (from: number) => noticeLog.slice(from).filter((n) => /Obsidian Sync/.test(n.message));
const scan = (c: Controller) => (c as unknown as { syncNotices(): void }).syncNotices();
const alert = (c: Controller, room: string) => (c as unknown as { onEvent(e: unknown): void }).onEvent({ type: "alert", alert: { code: "DUAL_CHANNEL", roomIdB64u: room, detail: "x" } });

test("two shares under Sync, the check and the DUAL_CHANNEL alert: one notice, never one per share", () => {
  const n0 = noticeLog.length;
  const { c } = ctrl({ shares: shares() });
  scan(c); alert(c, "r1"); alert(c, "r2"); scan(c);
  assert.equal(syncNotices(n0).length, 1);
});

test("the notice closes by itself and has a Dismiss button that hides it", () => {
  const n0 = noticeLog.length;
  const { c } = ctrl({ shares: shares() });
  scan(c);
  const [n] = syncNotices(n0);
  assert.ok(n && n.timeout && n.timeout > 0, `timeout ${n?.timeout}: never sticky`);
  const dismiss = n.fragment?.byText("Dismiss");
  assert.ok(dismiss, "a Dismiss button");
  dismiss.click();
  assert.equal(n.hidden, true);
});

test("Open Sync settings hides the notice and opens the Sync tab", () => {
  const n0 = noticeLog.length;
  const { c, opened } = ctrl({ shares: shares() });
  scan(c);
  const [n] = syncNotices(n0);
  n.fragment?.byText("Open Sync settings")?.click();
  assert.equal(n.hidden, true);
  assert.deepEqual(opened, ["open", "sync"]);
});

test("shown once per vault: the flag is saved, and a restart shows none from the check or the alert", async () => {
  const n0 = noticeLog.length, saved: Array<Partial<Settings>> = [];
  const first = ctrl({ shares: shares() }, saved);
  scan(first.c);
  await new Promise((r) => setImmediate(r));
  assert.equal(saved.at(-1)?.syncNoticeShown, true, "saved with the shown flag");
  const n1 = noticeLog.length;
  const data = JSON.parse(JSON.stringify(dataOf(saved.at(-1) as Settings)));   // data.json, as a relaunch reads it
  assert.equal(data.syncNoticeShown, true);
  const again = ctrl(settingsFromData(data));
  const scopes: unknown[] = [];
  again.c.engine = { setSyncScope: async (s: unknown) => { scopes.push(s); } } as never;
  scan(again.c); alert(again.c, "r1"); again.c.pollSyncScope();
  assert.equal(syncNotices(n1).length, 0, "no notice after a restart");
  assert.equal(syncNotices(n0).length, 1);
  assert.equal(scopes.length, 1, "dual mode still applied: the Sync scope reached the engine");
  assert.ok(again.c.alerts.some((a) => a.code === "DUAL_CHANNEL"), "the alert is still recorded");
  assert.equal(again.c.syncOverlaps(), true, "the settings tab still shows the advice");
});

test("audit: every sticky Notice in the plugin offers its own close button", () => {
  const dir = new URL("../src/", import.meta.url);
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
  const sticky: string[] = [];
  for (const f of files) {
    const lines = readFileSync(new URL(f, dir), "utf8").split("\n");
    lines.forEach((l, i) => {
      if (!/new Notice\([^)]*,\s*0\s*\)/.test(l)) return;
      sticky.push(`${f}:${i + 1}`);
      const near = lines.slice(Math.max(0, i - 8), i + 8).join("\n");
      assert.match(near, /\.hide\(\)/, `${f}:${i + 1} sticky with no button that hides it`);
      assert.match(near, /addEventListener\("click"/, `${f}:${i + 1} sticky with no button`);
    });
  }
  assert.deepEqual(sticky.map((s) => s.split(":")[0]).sort(), ["backlinks.ts", "controller.ts"], `only the two questions stay sticky: ${sticky.join(", ")}`);
});

test("data.json: an old file without the flag reads it as false; a default file keeps its four keys (KILL-07)", () => {
  const old = { relayUrl: "https://r", displayName: "A", initials: "AB", shares: [] };
  const s = settingsFromData(old);
  assert.equal(s.syncNoticeShown, false);
  assert.deepEqual(Object.keys(dataOf(s)).sort(), ["displayName", "initials", "relayUrl", "shares"]);
  assert.equal(settingsFromData({ ...old, syncNoticeShown: "yes" }).syncNoticeShown, false, "only true counts");
});
