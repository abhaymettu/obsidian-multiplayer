// SPEC 4.3 item 5 (design-gate C19 on 6750caa): a WASM trap poisons the Loro instance, so the judge and guard helpers
// that decode remote bytes in scratch docs never read it as "unreadable bytes": they let WebAssembly.RuntimeError
// through to the engine's watched window, which quarantines the op and replaces the Worker. Before: readEntry (via
// scratchJudge), guardReusedOpIds and scratchSnapshotVV caught it and returned a verdict.
import { afterEach, describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { guardReusedOpIds, scratchJudge } from "../../../packages/core/src/doc/inspect.js";
import { scratchSnapshotVV } from "../../../packages/core/src/sync/room.js";

const MARK = "XTRAPX-unit-3c";
const m = new TextEncoder().encode(MARK);
const has = (b: Uint8Array) => { outer: for (let i = 0; i + m.length <= b.length; i++) { for (let j = 0; j < m.length; j++) if (b[i + j] !== m[j]) continue outer; return true; } return false; };
const orig = LoroDoc.prototype.import;
const arm = () => { LoroDoc.prototype.import = function (this: LoroDoc, bytes: Uint8Array) { if (has(bytes)) throw new WebAssembly.RuntimeError("unreachable"); return orig.call(this, bytes); } as typeof orig; };
afterEach(() => { LoroDoc.prototype.import = orig; });

function base() {
  const d = new LoroDoc(); d.setPeerId(1n); d.getText("t").insert(0, "hello world"); d.commit();
  return d;
}

describe("a WASM trap in a scratch decode is not swallowed (C19)", () => {
  it("scratchJudge (readEntry -> fork.import) rethrows the trap", () => {
    const d = base();
    const w = new LoroDoc(); w.import(d.export({ mode: "snapshot" })); w.setPeerId(2n); w.getText("t").insert(0, `${MARK} `); w.commit();
    const u = w.export({ mode: "update", from: d.oplogVersion() });
    arm();
    expect(() => scratchJudge(d, [u], () => true)).toThrow(WebAssembly.RuntimeError);
  });

  it("guardReusedOpIds (overlap -> scratch.import) rethrows the trap", () => {
    const d = base();
    // the incoming blob holds d's ops again (an overlap on peer 1) plus a new peer-2 op: not a byte-equal redelivery,
    // so the guard decodes it in a scratch doc
    const w = new LoroDoc(); w.import(d.export({ mode: "snapshot" })); w.setPeerId(2n); w.getText("t").insert(0, `${MARK} `); w.commit();
    const u = w.export({ mode: "update" });
    arm();
    expect(() => guardReusedOpIds(d, u)).toThrow(WebAssembly.RuntimeError);
  });

  it("scratchSnapshotVV (checkpoint attest) rethrows the trap", () => {
    const d = base(); d.getText("t").insert(0, `${MARK} `); d.commit();
    const snap = d.export({ mode: "snapshot" });
    arm();
    expect(() => scratchSnapshotVV(snap)).toThrow(WebAssembly.RuntimeError);
  });

  it("negative control: unarmed, the same inputs pass", () => {
    const d = base();
    const w = new LoroDoc(); w.import(d.export({ mode: "snapshot" })); w.setPeerId(2n); w.getText("t").insert(0, `${MARK} `); w.commit();
    expect(scratchJudge(d, [w.export({ mode: "update", from: d.oplogVersion() })], () => true)).toEqual([true]);
    expect(guardReusedOpIds(d, w.export({ mode: "update" }))).toBeNull();
    expect(scratchSnapshotVV(w.export({ mode: "snapshot" }))?.get("2")).toBeGreaterThan(0);
  });
});
