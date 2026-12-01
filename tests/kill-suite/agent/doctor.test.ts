// Launch bar 4: `obmp-agent doctor` says plainly what is wrong (expired key, loose permissions, relay unreachable,
// symlinks a vault holds that agents never follow) and never flags its own 0700 engine state as a leak.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { cli, fixture, leaksIn, makeKey } from "./helpers.js";

describe("doctor diagnostics", () => {
  it("names an expired key, loose OBMP_HOME, an unreachable relay and vault symlinks; engine state is not a leak", async () => {
    const f = fixture({ "Notes/a.md": "a\n" });
    const env = { OBMP_HOME: f.home, HOME: f.userHome };
    const live = makeKey(), old = makeKey({ expiresAt: 1000n });
    expect((await cli(["add", "work", "--stdin"], { env, stdin: live.link })).code).toBe(0);
    expect((await cli(["add", "old", "--stdin"], { env, stdin: old.link })).code).toBe(0);
    // engine state for a mounted alias holds key material by design (0700 folder, 0600 files)
    const st = path.join(f.home, "obre", "work", "cache-state", "keys");
    fs.mkdirSync(st, { recursive: true, mode: 0o700 }); fs.chmodSync(path.join(f.home, "obre"), 0o700); fs.chmodSync(path.join(f.home, "obre", "work"), 0o700);
    fs.writeFileSync(path.join(st, "rec"), live.link, { mode: 0o600 });
    fs.symlinkSync("/etc", path.join(f.vault, "Notes", "etc-link"));
    fs.chmodSync(f.home, 0o755);
    const r = await cli(["doctor", "--json", "--vault", f.vault, "--online", "--relay", "http://127.0.0.1:9"], { env, cwd: f.root });
    expect(r.code).toBe(0);
    const rep = JSON.parse(r.stdout);
    expect(rep.leaks).toEqual([]);
    expect(rep.keys.find((k: { alias: string }) => k.alias === "old").expired).toBe(true);
    expect(rep.keys.find((k: { alias: string }) => k.alias === "work").expired).toBe(false);
    const w = rep.warnings.join("\n");
    expect(w).toMatch(/old.*expired/);
    expect(w).toMatch(/OBMP_HOME .*chmod 700/);
    expect(w).toMatch(/Notes\/etc-link.*symlink/);
    expect(rep.relay.ok).toBe(false);
    expect(rep.relay.error).toMatch(/unreachable/);
    expect(leaksIn(r.stdout + r.stderr, live)).toEqual([]);
  });
});
