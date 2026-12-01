// KA8 (02 5.4, 2.13; SPEC 6.7): two formatters that disagree (A strips trailing spaces, B appends one per line)
// rewrite the file after every sync. The governor sees a repeated ingest result with another device's ingest
// between, raises OSCILLATION_NOTICE, backs off 2 s doubling to 300 s, and detaches the file after 6 doublings.
// The loop stops: no disk writes in the last 60 s of fake time, bytes still a valid version of the note.
import { describe, expect, it } from "vitest";
import { makeWorld, type Device, type World } from "../harness/index.js";

function formatter(w: World, d: Device, rel: string, fmt: (s: string) => string) {
  const p = d.path(rel); let pending = false;
  d.vfs.watch((ev) => {
    if (ev.path !== p || pending) return;
    pending = true;
    w.clock.setTimeout(() => {
      pending = false; const cur = d.text(rel); if (cur === null) return;
      const next = fmt(cur); if (next !== cur) d.vfs.externalWrite(p, next);
    }, 50);
  });
}
const strip = (s: string) => s.split("\n").map((l) => l.replace(/ +$/, "")).join("\n");
const pad = (s: string) => s.split("\n").map((l, i, a) => (i === a.length - 1 && l === "" ? l : l.endsWith(" ") ? l : l + " ")).join("\n");

describe("KA8 formatter ping-pong", () => {
  it("governor notices, backs off and stops the loop", async () => {
    const w = await makeWorld({ files: { "Fmt.md": "alpha\nbeta\ngamma\n" } });
    const [A, B] = w.dev;
    formatter(w, A, "Fmt.md", strip); formatter(w, B, "Fmt.md", pad);
    A.vfs.externalWrite(A.path("Fmt.md"), "alpha\nbeta\ngamma\ndelta\n");
    await w.settle(600_000);
    const all = [...A.peer.alerts(), ...B.peer.alerts()];
    expect(all).toContain("OSCILLATION_NOTICE");
    const end = w.clock.now();
    const late = [...A.vfs.log, ...B.vfs.log].filter((e) => e.path.endsWith("Fmt.md") && e.t > end - 60_000);
    expect(late).toEqual([]);
    const writes = [...A.vfs.log, ...B.vfs.log].filter((e) => e.path.endsWith("Fmt.md")).length;
    expect(writes).toBeLessThan(200);
    for (const t of [A.text("Fmt.md")!, B.text("Fmt.md")!]) expect(strip(t)).toBe("alpha\nbeta\ngamma\ndelta\n");
  });
});
