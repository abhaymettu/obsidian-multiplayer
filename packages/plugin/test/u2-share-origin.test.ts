// U2: the share origin comes from one place, the Share links setting (default SHARE_ORIGIN). Copy link mints on that
// origin, and a cached View link on another origin is not handed out again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LinkBook, shareOrigin } from "../src/links.ts";
import { readFileSync } from "node:fs";
import { SHARE_ORIGIN } from "@obsidian-mp/core/origin";

function rig() {
  const m = new Map<string, Uint8Array>(); let n = 0;
  const keys = { get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: Uint8Array) => { m.set(k, v); }, delete: async (k: string) => { m.delete(k); } };
  const book = new LinkBook(() => keys as never, () => 1_000_000, () => `cap${n++}`);
  const minted: string[] = [];
  const handle = { roomIdB64u: "room", makeLink: async (role: 1 | 3, origin?: string) => { const l = `${origin ?? SHARE_ORIGIN}/r/room#v1.${role}-${minted.length}`; minted.push(l); return l; } };
  return { book, handle, minted };
}

test("the setting defaults to SHARE_ORIGIN", () => {
  const src = readFileSync(new URL("../src/controller.ts", import.meta.url), "utf8");
  assert.match(src, /DEFAULT_SETTINGS: Settings = \{[^}]*shareOrigin: SHARE_ORIGIN/);
  assert.equal(SHARE_ORIGIN, "https://mp-share.abhaymettu.com");
});

test("the setting is cleaned to an http(s) origin, else the default", () => {
  assert.equal(shareOrigin("https://share.example.com/"), "https://share.example.com");
  assert.equal(shareOrigin(" https://share.example.com:8443/r/x "), "https://share.example.com:8443");
  assert.equal(shareOrigin(""), SHARE_ORIGIN);
  assert.equal(shareOrigin("javascript:alert(1)"), SHARE_ORIGIN);
  assert.equal(shareOrigin("not a url"), SHARE_ORIGIN);
});

test("a custom origin produces links on that origin", async () => {
  const { book, handle } = rig();
  const edit = await book.linkFor(handle, 3, "https://share.example.com");
  const view = await book.linkFor(handle, 1, "https://share.example.com");
  assert.ok(edit.startsWith("https://share.example.com/r/room#v1."));
  assert.ok(view.startsWith("https://share.example.com/r/room#v1."));
});

test("a View link cached on one origin is reused there and re-minted after the origin changes", async () => {
  const { book, handle, minted } = rig();
  const a = await book.linkFor(handle, 1, SHARE_ORIGIN);
  assert.equal(await book.linkFor(handle, 1, SHARE_ORIGIN), a);
  const b = await book.linkFor(handle, 1, "https://share.example.com");
  assert.ok(b.startsWith("https://share.example.com/r/"));
  assert.equal(minted.length, 2);
});
