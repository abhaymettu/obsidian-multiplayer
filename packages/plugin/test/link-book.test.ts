// design-gate U1 (0.2): PKT-2 made an Edit link single-use and every link expire 24 h after minting, but the share
// modal kept copying the first link it cached per (room, role). After the first editor joined, or a day later, Copy
// link handed out a dead link. Pass: an Edit link is minted per copy and each stays listed for Revoke; a View link is
// reused only while it has more than an hour left; expired links leave the list.
// P0-5 (0.2.4): a View link is copied again only in its first 12 h, so the next person always gets at least 12 h.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LinkBook } from "../src/links.ts";

const H = 3600_000;
function book() {
  const m = new Map<string, Uint8Array>(); let t = 1_000 * H;
  const keys = { get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: Uint8Array) => { m.set(k, v); }, delete: async (k: string) => { m.delete(k); } };
  let n = 0;
  const b = new LinkBook(() => keys as never, () => t, () => `cap${n++}`);
  return { b, m, tick: (h: number) => { t += h * H; } };
}

test("an Edit link is never reused: each copy mints one, and every one stays revocable", async () => {
  const { b, m } = book();
  await b.add("r", 3, "edit-link-1");
  assert.equal(await b.get("r", 3), null);
  await b.add("r", 3, "edit-link-2");
  assert.deepEqual((await b.list("r")).map((l) => l.capIdB64u), ["cap0", "cap1"]);
  assert.equal(m.get("link-r-3"), undefined, "no Edit link text at rest");
});

test("a View link is reused in its first 12 h, then minted again (C57)", async () => {
  const { b, tick } = book();
  await b.add("r", 1, "https://mp-share.abhaymettu.com/r/r#v1.view-link-1");
  tick(11.5);
  assert.equal(await b.get("r", 1), "https://mp-share.abhaymettu.com/r/r#v1.view-link-1");
  tick(1);
  assert.equal(await b.get("r", 1), null);
});

test("links past their 24 h expiry leave the list", async () => {
  const { b, tick } = book();
  await b.add("r", 3, "e"); tick(10); await b.add("r", 1, "v"); tick(15);
  assert.deepEqual((await b.list("r")).map((l) => l.role), [1]);
});

test("design-gate U7: a claimed Edit link the ADMIN renews keeps its Revoke row past 24 h; an unclaimed one does not", async () => {
  const m = new Map<string, Uint8Array>(); let t = 0;
  const keys = () => ({ get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: Uint8Array) => { m.set(k, v); } });
  const book = new LinkBook(keys as never, () => t, (l) => l);
  await book.add("R", 3, "claimed"); await book.add("R", 3, "unclaimed");
  t = 25 * 3600_000;
  await book.add("R", 1, "view");   // a later add keeps both Edit entries stored
  assert.deepEqual((await book.list("R", ["claimed"])).map((l) => l.capIdB64u), ["claimed", "view"]);
  assert.deepEqual((await book.list("R")).map((l) => l.capIdB64u), ["view"]);
  await book.remove("R", "claimed");
  assert.deepEqual((await book.list("R", ["claimed"])).map((l) => l.capIdB64u), ["view"]);
});
