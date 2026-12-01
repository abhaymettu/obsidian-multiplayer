// C35 (SECURITY.md Agents): `.env*`, `*.pem`, `*.key` and the other default ignores never reach an agent. Every
// agent in a share holds the room key, so the plugin must not put them into a share: vaultDiskPort hides them from
// list() and from watch() events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TFile } from "./obsidian-stub.ts";
import { vaultDiskPort } from "../src/ports.ts";

function fakeApp(paths: string[]) {
  const subs: Array<{ name: string; cb: (...a: unknown[]) => void }> = [];
  const vault = {
    getFiles: () => paths.map((p) => new TFile(p)),
    on: (name: string, cb: (...a: unknown[]) => void) => { const r = { name, cb }; subs.push(r); return r; },
    offref: () => undefined,
  };
  return { app: { vault } as never, fire: (name: string, path: string, oldPath = "Share/old.md") => subs.filter((s) => s.name === name).forEach((s) => s.cb(new TFile(path), oldPath)) };
}

const SECRETS = ["Share/server.pem", "Share/tls/site.key", "Share/keys/id_ed25519", "Share/.env.local", "Share/sub/.npmrc", "Share/credentials.json"];

test("C35 vaultDiskPort.list never offers a default-ignored file to the share", async () => {
  const { app } = fakeApp(["Share/Plan.md", ...SECRETS]);
  const port = vaultDiskPort(app, undefined, () => false, () => ["Share"]);
  assert.deepEqual((await port.list("Share")).map((e) => e.path), ["Share/Plan.md"]);
});

test("C35 vaultDiskPort.watch drops events for default-ignored files", () => {
  const { app, fire } = fakeApp([]);
  const port = vaultDiskPort(app, undefined, () => false, () => ["Share"]);
  const seen: string[] = [];
  port.watch((e: { path: string }) => seen.push(e.path));
  for (const p of ["Share/Plan.md", ...SECRETS]) for (const k of ["create", "modify", "delete"]) fire(k, p);
  assert.deepEqual([...new Set(seen)], ["Share/Plan.md"]);
});

test("C35 a rename across the ignore line is a delete or a create, never a secret path", () => {
  const { app, fire } = fakeApp([]);
  const port = vaultDiskPort(app, undefined, () => false, () => ["Share"]);
  const seen: unknown[] = [];
  port.watch((e: unknown) => seen.push(e));
  fire("rename", "Share/server.pem", "Share/old.md");
  fire("rename", "Share/New.md", "Share/draft.key");
  fire("rename", "Share/b.key", "Share/a.key");
  fire("rename", "Share/B.md", "Share/A.md");
  assert.deepEqual(seen, [
    { kind: "delete", path: "Share/old.md" },
    { kind: "create", path: "Share/New.md" },
    { kind: "rename", path: "Share/B.md", oldPath: "Share/A.md" },
  ]);
});
