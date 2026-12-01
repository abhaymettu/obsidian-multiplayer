// KILL-07 UI half (04 KILL-07 "Zero Secret Leakage in data.json", SPEC 8 data.json rule): after sharing,
// making links and editing, data.json holds only the three settings and {room_id_b64u, root_path}.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "./fixtures/test";
import { openFile } from "./fixtures/obsidian";
import { startRelay, type RelayHandle } from "./fixtures/relay";
import { parseLinkKey } from "./fixtures/link";

let relay: RelayHandle;
test.beforeAll(async () => {
  relay = await startRelay("http://127.0.0.1:1");
});
test.afterAll(async () => relay?.close());

test("@obsidian KILL-07: data.json holds no key, nonce counter or seed", async ({ obsidian }) => {
  const ob = await obsidian({
    name: "kill07",
    files: { "Secret plan.md": "# Plan\n\nline one\n" },
    pluginData: { relayUrl: relay.httpUrl, displayName: "Abhay Mettu", initials: "AM", shares: [] },
  });
  const { page } = ob;
  await openFile(page, "Secret plan.md");
  const { room, links } = await page.evaluate(async () => {
    const app = (window as any).app;
    const pl = app.plugins.plugins["multiplayer"];
    const { handle } = await pl.ctrl.shareFile(app.vault.getAbstractFileByPath("Secret plan.md"));
    const links: string[] = [];
    for (const role of [1, 3]) {
      const l = await handle.makeLink(role);
      await pl.book.add(handle.roomIdB64u, role, l);
      links.push(l);
    }
    return { room: handle.roomIdB64u as string, links };
  });
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 20_000 });
  await page.locator(".workspace-leaf.mod-active .cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" typed after sharing");
  await page.waitForTimeout(1_500);

  const raw = readFileSync(join(ob.vault, ".obsidian", "plugins", "multiplayer", "data.json"), "utf8");
  const data = JSON.parse(raw);
  expect(Object.keys(data).sort()).toEqual(["displayName", "initials", "relayUrl", "shares"]);
  expect(data.shares).toEqual([{ room_id_b64u: room, root_path: "Secret plan.md" }]);
  for (const s of data.shares) expect(Object.keys(s).sort()).toEqual(["room_id_b64u", "root_path"]);
  expect(raw).not.toMatch(/"[^"]*(key|seed|nonce|counter|secret|ctr)[^"]*"\s*:/i);
  for (const l of links) {
    const k = parseLinkKey(l);
    for (const secret of [k.kEpoch, k.linkSeed]) {
      expect(raw).not.toContain(Buffer.from(secret).toString("base64url"));
      expect(raw).not.toContain(Buffer.from(secret).toString("hex"));
      expect(raw).not.toContain(Buffer.from(secret).toString("base64"));
    }
    expect(raw).not.toContain(k.fragment);
  }
});
