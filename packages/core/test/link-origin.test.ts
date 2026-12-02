// P0-10 B7: the share origin is the caller's explicit choice, never hidden inside the link builder.
import { describe, expect, it } from "vitest";
import { makeLinkUrl, SHARE_ORIGIN } from "../src/crypto/obre1.js";
import { encodeChain } from "../src/wire/index.js";

const rid = new Uint8Array(32).fill(7);
const frag = { role: 3, epoch: 1, kEpoch: new Uint8Array(32).fill(1), linkSeed: new Uint8Array(32).fill(2), adminPub: new Uint8Array(32).fill(3), certs: [] as Uint8Array[] };

describe("link builder origin", () => {
  it("builds on the origin the caller passes", () => {
    const custom = makeLinkUrl("https://share.example.com", rid, frag);
    expect(custom.startsWith("https://share.example.com/r/")).toBe(true);
    const def = makeLinkUrl(SHARE_ORIGIN, rid, frag);
    expect(def.startsWith(`${SHARE_ORIGIN}/r/`)).toBe(true);
    expect(custom.slice(custom.indexOf("#"))).toBe(def.slice(def.indexOf("#")));
  });
});
