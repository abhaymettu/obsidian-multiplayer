// U7 (design-gate P5 recheck 2, CHECK U6): awaitDurable opens each path after the jail's lstat; a file swapped in
// between (a hard link to a file outside the vault keeps O_NOFOLLOW happy) must be refused as readFile refuses it
// (post-open ino/dev compare), never hashed into the durability cut.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { NativeVaultBackend } from "@obsidian-mp/agent";
import { fixture } from "./helpers.js";

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));

describe("U7: awaitDurable compares the opened file with the jail's lstat", () => {
  it("a file swapped for a hard link to an outside file between lstat and open is PATH_TRAVERSAL", async () => {
    const f = fixture({ "Note.md": "note\n" });
    const outside = path.join(f.root, "outside-secret.txt"); fs.writeFileSync(outside, "HOST_CREDENTIAL=sk-live-0123456789abcdef\n");
    const b = new NativeVaultBackend(f.vault, { home: f.home, slug: "durable" });
    expect(await code(b.awaitDurable(["Note.md"] as never))).toBe("ok");
    const jail = b.jail as unknown as { lstat: (p: string) => Promise<unknown> };
    const lstat = jail.lstat.bind(jail);
    jail.lstat = async (p: string) => { const st = await lstat(p); const abs = path.join(f.vault, "Note.md"); fs.unlinkSync(abs); fs.linkSync(outside, abs); return st; };
    expect(await code(b.awaitDurable(["Note.md"] as never))).toBe("PATH_TRAVERSAL");
  });
});
