// Guest scene: a Node host shares a note through the relay, real engine peers join it (fixtures/cast.ts),
// and the page opens the Web Guest on a fresh link of the given role.
import type { Page } from "@playwright/test";
import { NodePeer } from "./peer";
import { joinCast, type CastMember } from "./cast";
import { parseInvite } from "../../../../packages/plugin/src/shared/invite";

export const SHARE_ORIGIN = "https://mp-share.abhaymettu.com";

/** Open a Web Guest link as a person does: a single-use edit link waits at its gate (nothing claimed) until
 *  "Continue in browser" (0.2.4, open-in-obsidian.spec.ts). */
export async function gotoGuest(page: Page, link: string): Promise<void> {
  await page.goto(link);
  if (parseInvite(link).singleUse) await page.getByRole("button", { name: "Continue in browser" }).click();
}

export async function guestScene(page: Page, env: { relayWs: string; origin: string }, role: 1 | 3, path: string, text: string, cast: CastMember[]) {
  const host = new NodePeer({ name: "Host", relay: env.relayWs });
  const h = await host.engine.createShare(path, "note");
  const ed = await host.bindText(h, h.files()[0] ?? path);
  ed.edit(0, 0, text);
  await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
  const c = await joinCast(env.relayWs, cast, () => h.makeLink(3), text.slice(0, 40));
  const link = (await h.makeLink(role)).replace(SHARE_ORIGIN, env.origin);
  await gotoGuest(page, link);
  await page.locator(".cm-content").filter({ hasText: text.split("\n")[0].replace(/^#+\s*/, "") }).waitFor({ timeout: 20_000 });
  c.place();
  return {
    room: h.roomIdB64u,
    cast: c,
    link,
    async stop() {
      await c.close();
      await host.close();
    },
  };
}
