// A mounted share bound before its first catch-up: bind() waits for it (engine Share.firstSync); before the fix it
// bound a phantom folder file and the editor never got the synced text (found by KILL-11 on a real Worker thread).
import { it, expect } from "vitest";
import { FakeClock, MemRelay, makePeer, makeWorkerPeer, MemEditor } from "../harness/index.js";
for (const worker of [false, true]) it(`bind before sync, worker=${worker}`, async () => {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, 61); const b = worker ? makeWorkerPeer(relay, clock, 62) : makePeer(relay, clock, 62);
  const sa = await a.engine.createShare("n/x.md", "note"); await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/x.md", ea);
  ea.doc = "hello world"; ba.local([{ from: 0, to: 0, insert: "hello world" }]); await clock.advance(500);
  b.transport.inLag = (d) => { clock.setTimeout(d, 200); };
  const sb = await b.engine.mountShare(await sa.makeLink(3), "m/x.md");
  const eb = new MemEditor(new Uint8Array(16)); const p = sb.bind("m/x.md", eb); await clock.advance(1000); await p;
  console.log("bound", sb.state, JSON.stringify(eb.text()));
  await clock.advance(3000);
  expect([sb.state, eb.text(), (await sb.read("m/x.md")).text]).toEqual(["live", "hello world", "hello world"]);
});
