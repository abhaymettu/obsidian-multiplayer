// P1-8 (plugin half): a failed join showed "ERR_LINK_SPENT: box claim status 404", "Joined" showed before the first
// sync, and a failed bind went to the console only. Pass: join errors show the copy table's words, "Joined" waits for
// the share to go live (or says "Joined. Syncing." after the wait), and a bind failure shows one Notice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Controller } from "../src/controller.ts";
import { COPY } from "../src/shared/copy.ts";
import { notices } from "./obsidian-stub.ts";

function ctrl() {
  const app = { vault: { getName: () => "v", getAbstractFileByPath: () => null }, workspace: { iterateAllLeaves: () => undefined }, loadLocalStorage: () => null, saveLocalStorage: () => undefined };
  return new Controller({ app: app as never, settings: { relayUrl: "", displayName: "", initials: "", shares: [] }, save: async () => undefined });
}
const status = (c: Controller, room: string, state: string) => (c as unknown as { onEvent(e: unknown): void }).onEvent({ type: "status", roomIdB64u: room, state, epoch: 0, headSeq: 0 });

test("a spent link shows the mapped words, never the raw code or status", async () => {
  const c = ctrl(); const n0 = notices.length;
  c.join = async () => { throw new Error("ERR_LINK_SPENT: box claim status 404"); };
  assert.equal(await c.joinWithNotice("link", "Shared"), false);
  assert.deepEqual(notices.slice(n0), [COPY.ERR_LINK_SPENT]);
});

test("Joined waits for the first sync", async () => {
  const c = ctrl(); const n0 = notices.length;
  c.join = async () => ({ roomIdB64u: "R" }) as never;
  const done = c.joinWithNotice("link", "Shared", 1000);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(notices.slice(n0), [], "nothing before the share is live");
  status(c, "R", "live");
  assert.equal(await done, true);
  assert.deepEqual(notices.slice(n0), ["Joined"]);
});

test("no first sync within the wait: Joined. Syncing.", async () => {
  const c = ctrl(); const n0 = notices.length;
  c.join = async () => ({ roomIdB64u: "R2" }) as never;
  assert.equal(await c.joinWithNotice("link", "Shared", 30), true);
  assert.deepEqual(notices.slice(n0), ["Joined. Syncing."]);
});

test("a bind failure shows one Notice", async () => {
  const c = ctrl(); const n0 = notices.length;
  c.host.settings.shares = [{ room_id_b64u: "R", root_path: "Shared" }];
  const h = { roomIdB64u: "R", state: "live", bind: async () => { throw new Error("doc gone"); } };
  c.engine = { shares: () => [h] } as never;
  const view = () => ({ dom: { isConnected: true }, dispatch: () => undefined, state: {} });
  const comp = { reconfigure: () => [] };
  const err = console.error; console.error = () => undefined;
  try {
    await c.onViewFile(view() as never, "Shared/a.md", comp as never);
    await c.onViewFile(view() as never, "Shared/a.md", comp as never);
  } finally { console.error = err; }
  assert.deepEqual(notices.slice(n0), [COPY.OPEN_FAILED]);
});
