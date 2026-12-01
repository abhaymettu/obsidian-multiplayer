// C35 (SECURITY.md Agents): `.obsidian/`, `.git/`, `.env*`, `*.pem`, `*.key` never reach an agent. The
// `mount-native` and `mount` event streams are what an agent reads, so neither names a default-ignored path.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { NativeVaultBackend } from "@obsidian-mp/agent";
import type { BackendEvent, SyncBackend } from "../../../packages/agent-peer/src/backend/types.js";
import { mountNative, mountObre, unignored } from "../../../packages/agent-peer/src/mount.js";
import { fixture, sleep } from "./helpers.js";

const SECRETS = [".env", "sub/.env.local", "certs/id.pem", "ssh/deploy.KEY", ".git/config", ".obsidian/app.json", "keys/id_ed25519"];
const paths = (evs: unknown[]) => evs.filter((e): e is { type: string; path: string } => (e as { type?: string }).type === "file").map((e) => e.path);

describe("C35 mount event streams hide default-ignored files", () => {
  it("mount-native: files written during the mount, only the note is announced", async () => {
    const f = fixture({ "Note.md": "n\n" });
    const b = new NativeVaultBackend(f.vault, { home: f.home, slug: "mounter" });
    const evs: unknown[] = [];
    const ac = new AbortController();
    const run = mountNative(b, { emit: (e) => evs.push(e), signal: ac.signal });
    await sleep(300);
    for (const p of [...SECRETS, "Fresh.md"]) { fs.mkdirSync(path.dirname(path.join(f.vault, p)), { recursive: true }); fs.writeFileSync(path.join(f.vault, p), "SECRET-7f3a\n"); }
    await sleep(1500);
    ac.abort();
    await run;
    expect(paths(evs)).toContain("Fresh.md");
    expect(paths(evs).filter((p) => SECRETS.includes(p))).toEqual([]);
  });

  it("mount (relay backend): watch events for ignored paths are dropped", async () => {
    const evs: unknown[] = [];
    const feed: BackendEvent[] = [...SECRETS, "Plan.md"].map((p, i) => ({ type: "file", cursor: String(i), path: p, op: "create", origin: "human" }) as BackendEvent);
    const b = {
      kind: "obre", identity: async () => ({ mode: "editor", roomPrefix: "r" }), close: async () => undefined,
      async *watch() { for (const e of feed) yield e; },
    } as unknown as SyncBackend;
    await mountObre(b, { emit: (e) => evs.push(e), dir: "/tmp/x" });
    expect(paths(evs)).toEqual(["Plan.md"]);
  });

  it("steer events (callouts, checkboxes, frontmatter) from ignored paths never reach the stream (design-gate C34/C35 0.1.2)", async () => {
    const evs: Array<{ type?: string; path?: string }> = [];
    const steer = (p: string, i: number) => ({ type: "steer", cursor: `s${i}`, path: p, line: 1, text: "SECRET-7f3a", verified: false }) as BackendEvent;
    const feed: BackendEvent[] = [".git/leak.md", ".obsidian/leak.md", ".env.md", ".ssh/notes.md", "Plan.md"].map(steer);
    const b = {
      kind: "obre", identity: async () => ({ mode: "editor", roomPrefix: "r" }), close: async () => undefined,
      async *watch() { for (const e of feed) yield e; },
    } as unknown as SyncBackend;
    await mountObre(b, { emit: (e) => evs.push(e as { type?: string; path?: string }), dir: "/tmp/x" });
    expect(evs.filter((e) => e.type === "steer").map((e) => e.path)).toEqual(["Plan.md"]);
    expect(unignored({ type: "handoff", cursor: "h", line: {} as never, origin: "human" } as BackendEvent)).not.toBeNull();
  });

  it("renames across the ignore line: onto a secret reads as delete, off a secret as create, never naming the secret", () => {
    const ev = (path: string, oldPath: string) => ({ type: "file", cursor: "1", path, oldPath, op: "rename", origin: "human" }) as BackendEvent;
    expect(unignored(ev(".env", "Notes.md"))).toMatchObject({ op: "delete", path: "Notes.md", oldPath: undefined });
    expect(unignored(ev("Notes.md", "id.pem"))).toMatchObject({ op: "create", path: "Notes.md", oldPath: undefined });
    expect(unignored(ev(".env", "a.key"))).toBeNull();
    expect(unignored(ev("B.md", "A.md"))).toMatchObject({ op: "rename", path: "B.md", oldPath: "A.md" });
  });
});
