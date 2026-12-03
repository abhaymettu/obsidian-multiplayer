// The share modal as a person sees it (README "What it does", "Share a note or folder", "How it works"):
// C10 the six safety words with the edit they were read at, C23 Add agent mints a key and copies it and its command,
// C7 role words (Editor, Propose, Read-only), P2-8 link rows show time left.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Notice } from "obsidian";
import { ShareModal, agentSlug } from "../src/ui/share-modal.ts";
import { LinkBook } from "../src/links.ts";
import type { FakeEl } from "./fake-dom.ts";

const H = 3600_000;
const WORDS = "abandon ability able about above absent";

function rig(o: { role?: number; words?: string; agents?: unknown[] } = {}) {
  const clip: string[] = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (t: string) => { clip.push(t); }, readText: async () => clip.at(-1) ?? "" } } });
  const timers: Array<() => void> = [];
  (globalThis as { window: unknown }).window = { setTimeout: (f: () => void) => { timers.push(f); return 0; } };
  const m = new Map<string, Uint8Array>(); let now = 1_000 * H, n = 0;
  const keys = { get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: Uint8Array) => { m.set(k, v); }, delete: async (k: string) => { m.delete(k); } };
  const book = new LinkBook(() => keys as never, () => now, () => `cap${n++}`);
  const minted: Array<Record<string, unknown>> = [], policyCalls: unknown[] = [];
  const agents = [...(o.agents ?? [])] as Array<{ slug: string }>;
  const handle = {
    roomIdB64u: "room", role: o.role ?? 4,
    safetyFingerprint: () => o.words ?? WORDS, safetySeq: () => "128",
    makeLink: async (role: number, origin: string) => `${origin}/r/room#v1.${role}`,
    makeAgentKey: async (q: Record<string, unknown>) => { minted.push(q); return { key: `${String(q.origin)}/r/room#v1.agent`, capIdB64u: "a", expiresAt: 0n, slug: q.slug, role: q.role }; },
    revoke: async () => {},
    setPolicy: async (c: unknown) => { policyCalls.push(c); },
  };
  const ctrl = {
    host: { settings: { shareOrigin: "https://share.example.com" } },
    peerViews: () => [], policy: () => ({ agents, all_agents: "live", protected_extra: [], settings: {} }),
    onChange: () => () => {}, markLinkRoom: () => {}, shieldOn: () => true, setShield: () => {},
  };
  const modal = new ShareModal({} as never, ctrl as never, handle as never, book);
  const root = modal.contentEl as unknown as FakeEl;
  return { modal, root, clip, minted, policyCalls, book, timers, tick: (h: number) => { now += h * H; } };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

test("C10: the modal shows the six safety words and the edit they were read at", async () => {
  const { modal, root } = rig();
  modal.open(); await flush();
  const fp = root.find("obmp-fingerprint")!;
  assert.equal(fp.find("obmp-fp-label")!.textContent, "Safety words at edit 128");
  const words = fp.find("obmp-fp-words")!.textContent.split(" ");
  assert.equal(words.length, 6);
  assert.deepEqual(words, WORDS.split(" "));
});

test("C10: no words yet, no row", async () => {
  const { modal, root } = rig({ words: "" });
  modal.open(); await flush();
  assert.equal(root.find("obmp-fp-words"), undefined);
});

test("C23: Add agent mints a key on the share origin, copies it once, then copies the command", async () => {
  const { modal, root, clip, minted, timers } = rig({ agents: [{ capIdB64u: "c0", name: "Claude", slug: "claude", effective: { mode: "editor", state: "live" } }] });
  modal.open(); await flush();
  root.byText("Add agent")!.click();
  assert.deepEqual(root.find("obmp-seg-3")!.children.slice(1).map((b) => b.textContent), ["Editor", "Propose", "Read-only"]);
  assert.equal(root.byText("Edits land live. Revoke any time.")?.ownText, "Edits land live. Revoke any time.");
  root.byText("Propose")!.click();
  assert.ok(root.byText("Suggests edits. You accept them."));
  root.byText("Copy key")!.click(); await flush(); await flush();
  assert.equal(minted.length, 1);
  assert.deepEqual(minted[0], { name: "Claude", slug: "claude-2", role: 3, mode: "propose", expiresInS: 86400, origin: "https://share.example.com" });
  assert.equal(clip.at(-1), "https://share.example.com/r/room#v1.agent");
  assert.ok(Notice.shown.includes("Key copied. Clears in 60 s."));
  root.byText("Copy key")!.click(); await flush(); await flush();
  assert.equal(minted.length, 1, "one key per form");
  root.byText("Copy command")!.click(); await flush();
  assert.equal(clip.at(-1), "obmp-agent add claude-2 --stdin");
  for (const f of timers) f();
  await flush(); await flush();
  assert.notEqual(clip.at(-1), "https://share.example.com/r/room#v1.agent");
});

test("C23: a Read-only agent key is minted at role 1", async () => {
  const { modal, root, minted } = rig();
  modal.open(); await flush();
  root.byText("Add agent")!.click();
  root.byText("Read-only")!.click();
  root.byText("Copy key")!.click(); await flush(); await flush();
  assert.equal(minted[0]!.role, 1);
  assert.equal(minted[0]!.mode, "read");
});

test("C23: a read-only member gets no Add agent", async () => {
  const { modal, root } = rig({ role: 1 });
  modal.open(); await flush();
  assert.equal(root.byText("Add agent"), undefined);
});

test("agent slugs: lower case, [a-z0-9-], unique in the share", () => {
  assert.equal(agentSlug("Claude Code!", []), "claude-code");
  assert.equal(agentSlug("Claude", ["claude", "claude-2"]), "claude-3");
  assert.equal(agentSlug("日本", []), "agent");
});

test("C7 and P2-8: link rows read Editor link or Read-only link with the time left; agent rows show their role", async () => {
  const { modal, root, book, tick } = rig({ agents: [{ capIdB64u: "a1", name: "Claude", slug: "claude", effective: { mode: "propose", state: "live" } }] });
  await book.add("room", 3, "https://share.example.com/r/room#v1.e");
  tick(18.5);
  modal.open(); await flush();
  const rows = root.querySelectorAll("obmp-person");
  const text = rows.map((r) => r.find("obmp-person-name")!.textContent + " / " + r.find("obmp-person-sub")!.textContent);
  assert.deepEqual(text, ["Claude / Propose", "Editor link / Ends in 5 h"]);
});

test("design-gate U1: revoking an agent row marks it removed in the policy, so it leaves the list", async () => {
  const { modal, policyCalls } = rig({ agents: [{ capIdB64u: "c0", name: "Claude", slug: "claude", effective: { mode: "editor", state: "live" } }] });
  modal.open(); await flush();
  await (modal as unknown as { revoke(cap: string, label: string): Promise<void> }).revoke("c0", "Claude");
  assert.deepEqual(policyCalls, [{ agent: "c0", sponsor: { state: "removed" } }]);
  await (modal as unknown as { revoke(cap: string, label: string): Promise<void> }).revoke("p1", "Ann");
  assert.equal(policyCalls.length, 1, "a person is not in the policy");
});
