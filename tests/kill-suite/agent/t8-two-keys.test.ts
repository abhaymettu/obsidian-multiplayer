// T8 (UNIFIED-SPEC 6.4, 4.3): two keys on one machine and a long OBMP_HOME. Each (room, cap) owner process gets its
// own unix socket whose path fits sun_path (104 bytes on macOS) however long OBMP_HOME is.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { ownerSocketPath } from "@obsidian-mp/agent";
import { SUN_PATH_MAX } from "../../../packages/agent-peer/src/owner.js";
import { cli, fixture, leaksIn, makeKey } from "./helpers.js";

const listen = (p: string) => new Promise<net.Server>((res, rej) => { fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 }); const s = net.createServer(); s.once("error", rej); s.listen(p, () => res(s)); });

describe("T8 two keys, long OBMP_HOME", () => {
  it("two aliases in a 220-byte OBMP_HOME store, list and check independently, and print no key", async () => {
    const f = fixture();
    const home = path.join(f.root, "x".repeat(120), "y".repeat(80), ".obmp");
    expect(Buffer.byteLength(home)).toBeGreaterThan(200);
    const k1 = makeKey(), k2 = makeKey();
    expect((await cli(["add", "work", "--stdin"], { env: { OBMP_HOME: home }, stdin: k1.link })).code).toBe(0);
    expect((await cli(["add", "personal", "--stdin"], { env: { OBMP_HOME: home }, stdin: k2.invite })).code).toBe(0);
    const l = await cli(["list"], { env: { OBMP_HOME: home } });
    expect(JSON.parse(l.stdout).aliases).toEqual(["personal", "work"]);
    for (const a of ["work", "personal"]) expect((await cli(["status", a], { env: { OBMP_HOME: home } })).code).toBe(0);
    expect((await cli(["add", "work", "--stdin"], { env: { OBMP_HOME: home }, stdin: k2.link })).code).toBe(6);   // EXISTS, never overwrites
    expect(fs.readFileSync(path.join(home, "agents", "work.key"), "utf8").trim()).toBe(k1.link);
    expect(leaksIn(l.stdout, k1).concat(leaksIn(l.stdout, k2))).toEqual([]);
  });

  it("owner sockets: distinct per (room, cap), within sun_path for a long home, and both bind", async () => {
    const f = fixture();
    const longHome = path.join(f.root, "z".repeat(150), ".obmp");
    const a = ownerSocketPath(longHome, "room-1", "cap-a"), b = ownerSocketPath(longHome, "room-1", "cap-b"), c = ownerSocketPath(longHome, "room-2", "cap-a");
    expect(new Set([a, b, c]).size).toBe(3);
    for (const p of [a, b, c]) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(SUN_PATH_MAX);
    const shortHome = path.join(f.root, ".obmp");
    expect(ownerSocketPath(shortHome, "room-1", "cap-a").startsWith(path.join(shortHome, "run"))).toBe(true);
    const servers = [await listen(a), await listen(b)];
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  });
});
