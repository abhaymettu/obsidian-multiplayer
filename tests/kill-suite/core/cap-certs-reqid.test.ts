// Design-gate plain 9, driver ruling 2026-11-30 05:01: the relay echoes CAP_QUERY's request_id in its CAP_CERTS reply;
// a CAP_CERTS pushed unasked carries request_id 0. A pushed list that lands while a query is in flight must not
// answer it (a revoke or rotation would wrap keys from a partial member list); the query resolves on its own reply.
import { describe, expect, it } from "vitest";
import * as W from "@obsidian-mp/core/wire";
import { makeWorld, type Device } from "../harness/index.js";

type Room = { queryCaps(ids: Uint8Array[]): Promise<Array<{ capId: Uint8Array }>> };

describe("CAP_CERTS reply is matched by request_id (plain 9)", () => {
  it("a pushed CAP_CERTS (request_id 0) during a query leaves it pending; the echoed reply resolves it with every cap", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "a\n" }, seed: 9 });
    const [alice] = w.dev as [Device, Device];
    await w.settle(2000);
    const fwd = w.relay.outFilter;
    let held: Uint8Array | null = null; let armed = true; let queryId = -1; let heldConn = -1;
    w.relay.outFilter = (c, r, f) => {
      const fr = W.decodeFrame(f);
      if (armed && fr.type === W.FT.CAP_CERTS && W.decodeCapCerts(fr.body).length >= 2) {
        armed = false; held = f; queryId = fr.requestId; heldConn = c;
        return fwd(c, r, W.encodeFrame(W.FT.CAP_CERTS, fr.epoch, W.encodeCapCerts([]), 0));   // pushed, unasked
      }
      return fwd(c, r, f);
    };
    const room = (alice.share as unknown as { room: Room }).room;
    let got: Array<{ capId: Uint8Array }> | null = null;
    void room.queryCaps([]).then((x) => { got = x; });
    await w.settle(200);
    expect(held, "the relay replied").not.toBeNull();
    expect(queryId, "the reply echoes the query's request_id").not.toBe(0);
    expect(got, "the pushed list did not answer the query").toBeNull();
    w.relay.outFilter = fwd;
    for (const c of w.relay.conns) if (c.id === heldConn) c.deliver(held!);   // the real reply arrives late
    await w.settle(200);
    expect(got).not.toBeNull();
    expect(got!.length).toBe(2);
  });
});
