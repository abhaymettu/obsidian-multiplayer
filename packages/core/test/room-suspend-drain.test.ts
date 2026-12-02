import { test } from "vitest";
import assert from "node:assert/strict";
import { RoomClient } from "../src/sync/room";

const store = () => {
  const m = new Map<string, Uint8Array>();
  return { get: async (t: string, k: string) => m.get(`${t}:${k}`) ?? null, put: async (t: string, k: string, v: Uint8Array) => void m.set(`${t}:${k}`, v), del: async (t: string, k: string) => void m.delete(`${t}:${k}`), reopen: async () => {}, close: () => {} };
};
const clock = () => ({ now: () => Date.now(), setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (t: unknown) => clearTimeout(t as never) });

function room() {
  return new RoomClient({
    roomId: new Uint8Array(32), adminPub: new Uint8Array(32), me: { capId: new Uint8Array(16), seed: new Uint8Array(32), kxPriv: new Uint8Array(32), chain: [], role: 4 },
    keyring: new Map(), transport: { connect: () => { throw new Error("offline"); } } as never, relayUrl: "", store: store() as never, clock: clock() as never,
    random: { bytes: (n: number) => new Uint8Array(n), fill: (b: Uint8Array) => b } as never, hedger: { ctr: 0 } as never,
    hooks: { apply: () => {}, alert: () => {}, status: () => {} },
  });
}

test("suspend drain waits for the outbox drained signal, never past drainMs", async () => {
  const r = room();
  (r as never as { sock: unknown }).sock = { open: true, close: () => {} };
  r.outbox.push({ opId: new Uint8Array(16), ftype: 1, plain: new Uint8Array(1) });
  const started = Date.now();
  const p = r.suspend({ drainMs: 500 });
  setTimeout(() => {
    r.outbox.length = 0;
    (r as never as { notifyDrained(): void }).notifyDrained();
  }, 40);
  await p;
  assert.ok(Date.now() - started < 400);

  const r2 = room();
  (r2 as never as { sock: unknown }).sock = { open: true, close: () => {} };
  r2.outbox.push({ opId: new Uint8Array(16), ftype: 1, plain: new Uint8Array(1) });
  const t2 = Date.now();
  await r2.suspend({ drainMs: 60 });
  assert.ok(Date.now() - t2 >= 50);
});

test("a resume during the drain keeps the socket: the late drain never suspends a visible app", async () => {
  const r = room();
  let closed = 0;
  (r as never as { sock: unknown }).sock = { open: true, close: () => { closed++; } };
  r.outbox.push({ opId: new Uint8Array(16), ftype: 1, plain: new Uint8Array(1) });
  const p = r.suspend({ drainMs: 80 });
  await new Promise((f) => setTimeout(f, 10));
  (r as never as { probe(): void }).probe = () => {};
  await r.resume();
  await p;
  assert.equal(closed, 0);
  assert.equal((r as never as { suspended: boolean }).suspended, false);
});
