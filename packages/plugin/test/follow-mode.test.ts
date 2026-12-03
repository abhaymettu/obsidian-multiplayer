// P1-12 (0.2.4 audit), design C51: follow mode searched only the peers on the open file, so following a teammate who opened
// another note left you behind, and following someone who left kept the badge selected with nothing to follow.
// Pass: the followed peer is looked up across the whole room, a path change opens that file, and a peer gone clears
// `following` on every binding of the room.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Controller } from "../src/controller.ts";
import { TFile, TFolder } from "./obsidian-stub.ts";

function world() {
  const opened: string[] = [];
  let active = "Shared/a.md";
  const app = {
    vault: { getName: () => "v", getAbstractFileByPath: (p: string) => (p === "Shared" ? new TFolder(p) : /\.md$/.test(p) ? new TFile(p) : null) },
    workspace: {
      getActiveViewOfType: () => ({ file: { path: active } }),
      getLeaf: () => ({ openFile: async (f: TFile) => { opened.push(f.path); active = f.path; } }),
      iterateAllLeaves: () => undefined,
    },
    loadLocalStorage: () => null, saveLocalStorage: () => undefined,
  };
  const ctrl = new Controller({ app: app as never, settings: { relayUrl: "", displayName: "", initials: "", shares: [{ room_id_b64u: "R", root_path: "Shared" }] }, save: async () => undefined });
  const binding = { following: null as string | null, peers: [] as unknown[], view: null, setPeers(p: unknown[]) { this.peers = p; }, toEditor: (x: number) => x };
  ctrl.views.set({} as never, { binding: binding as never, vaultPath: "Shared/a.md", room: "R", compartment: {} as never });
  const route = (peers: Array<{ capIdB64u: string; path?: string; head?: number }>) => {
    ctrl.peers.set("R", peers.map((p) => ({ name: "Bo", initials: "B", colorIdx: 0, shape: 0, agent: false, ...p })) as never);
    (ctrl as unknown as { routePresence(r: string): void }).routePresence("R");
  };
  return { ctrl, binding, opened, route };
}

test("following a peer who opens another file opens that file", () => {
  const { binding, opened, route } = world();
  binding.following = "C";
  route([{ capIdB64u: "C", path: "a.md", head: 1 }]);
  assert.deepEqual(opened, []);
  route([{ capIdB64u: "C", path: "b.md", head: 1 }]);
  assert.deepEqual(opened, ["Shared/b.md"]);
  route([{ capIdB64u: "C", path: "b.md", head: 4 }]);
  assert.deepEqual(opened, ["Shared/b.md"], "the same path opens once");
});

test("the followed peer gone: following is cleared on every binding", () => {
  const { binding, route } = world();
  binding.following = "C";
  route([{ capIdB64u: "C", path: "a.md", head: 1 }]);
  route([{ capIdB64u: "D", path: "a.md", head: 1 }]);
  assert.equal(binding.following, null);
});
