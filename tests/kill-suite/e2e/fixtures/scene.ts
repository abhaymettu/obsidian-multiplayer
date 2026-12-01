// Scene driver for Obsidian screenshots: the plugin shares a note through the relay and real engine
// peers (fixtures/cast.ts) join it with carets and selections.
import type { Page } from "@playwright/test";
import { joinCast, type Cast, type CastMember } from "./cast";

export type ScenePeer = CastMember;

export interface Scene {
  room: string;
  cast: Cast;
  refresh(): Promise<void>;
  openShareModal(): Promise<void>;
  stop(): Promise<void>;
}

export async function startScenePeers(page: Page, path: string, cast: ScenePeer[], relayWs: string): Promise<Scene> {
  const room = await page.evaluate(async (p) => {
    const app = (window as any).app;
    const pl = app.plugins.plugins["multiplayer"];
    const { handle } = await pl.ctrl.shareFile(app.vault.getAbstractFileByPath(p));
    return handle.roomIdB64u as string;
  }, path);
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  const text = await page.evaluate(() => (window as any).app.workspace.activeEditor.editor.getValue() as string);
  const make = () => page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).makeLink(3) as Promise<string>, room);
  const c = await joinCast(relayWs, cast, make, text.slice(0, 40));
  const refresh = async () => {
    c.place();
    await page.waitForTimeout(300);
  };
  await refresh();
  return {
    room,
    cast: c,
    refresh,
    async openShareModal() {
      await page.evaluate(async (room) => {
        const pl = (window as any).app.plugins.plugins["multiplayer"];
        const h = pl.ctrl.handle(room);
        for (const role of [1, 3]) if (!(await pl.book.get(room, role))) await pl.book.add(room, role, await h.makeLink(role));
        await pl.openShareRoom(room);
      }, room);
      await page.waitForSelector(".obmp-share-modal .obmp-person", { timeout: 10_000 });
    },
    stop: () => c.close(),
  };
}
