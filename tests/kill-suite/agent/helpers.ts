// Shared fixtures for the agent kill suite: temp vaults, real OBRE-1 keys, an in-process CLI runner and a spawned
// bin runner. Every check that a mutant must break is written as `async (mutant) => void` that throws on failure.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main, NativeVaultBackend, AgentSession, type Mutants } from "@obsidian-mp/agent";
import { makeLinkUrl, makeInvite, SHARE_ORIGIN } from "../../../packages/core/src/crypto/obre1.js";
import { CERT_LEN } from "../../../packages/core/src/wire/index.js";

export const AGENT_PKG = fileURLToPath(new URL("../../../packages/agent-peer/", import.meta.url));
export const BIN = path.join(AGENT_PKG, "bin", "obmp-agent.mjs");
export const SHIM_BIN = fileURLToPath(new URL("../../../packages/obmp-agent/bin/obmp-agent.mjs", import.meta.url));

export function tmp(prefix = "obmp-agent-"): string { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

export interface Fixture { root: string; vault: string; home: string; userHome: string }
export function fixture(files: Record<string, string> = {}): Fixture {
  const root = tmp();
  const vault = path.join(root, "vault"), home = path.join(root, "obmp"), userHome = path.join(root, "home");
  for (const d of [vault, home, userHome]) fs.mkdirSync(d, { recursive: true });
  for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(vault, p)), { recursive: true }); fs.writeFileSync(path.join(vault, p), t); }
  return { root, vault, home, userHome };
}
export function setPolicy(vault: string, pol: unknown) {
  fs.mkdirSync(path.join(vault, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(vault, ".agents", "policy.json"), JSON.stringify(pol));
}

/** A real link key: share URL with a `#v1.` fragment carrying K_epoch and link_seed. */
export interface Key { link: string; frag: string; kEpoch: Uint8Array; linkSeed: Uint8Array; invite: string }
export function makeKey(o: { expiresAt?: bigint } = {}): Key {
  const kEpoch = new Uint8Array(randomBytes(32)), linkSeed = new Uint8Array(randomBytes(32)), adminPub = new Uint8Array(randomBytes(32));
  const cert = new Uint8Array(randomBytes(CERT_LEN));   // an opaque cap cert: the agent never verifies it offline
  new DataView(cert.buffer).setBigUint64(118, o.expiresAt ?? 0n);   // expiresAt (unix s, big-endian; 0 = never) after version, room, cap, 2 keys, role, minEpoch
  const link = makeLinkUrl(SHARE_ORIGIN, new Uint8Array(randomBytes(16)), { role: 2, epoch: 0, kEpoch, linkSeed, adminPub, certs: [cert] });
  const invite = makeInvite({ role: 2, epoch: 0, kEpoch, adminPub, certs: [cert] });
  return { link, frag: link.slice(link.indexOf("#") + 1), kEpoch, linkSeed, invite };
}
/** Every encoding AKILL-03 scans for. */
export function encodings(k: Key): string[] {
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex"), b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
  const bare = k.frag.slice(3);
  return [k.link, k.frag, bare, "%23" + k.frag, encodeURIComponent(k.frag), hex(k.kEpoch), hex(k.kEpoch).toUpperCase(), b64u(k.kEpoch), hex(k.linkSeed), b64u(k.linkSeed)];
}
export function leaksIn(text: string, k: Key): string[] { return encodings(k).filter((e) => text.includes(e)); }

export interface CliRun { code: number; stdout: string; stderr: string; sockets: number; ms: number }
export async function cli(argv: string[], o: { env?: NodeJS.ProcessEnv; cwd?: string; stdin?: string; mutant?: Mutants } = {}): Promise<CliRun> {
  let stdout = "", stderr = "", sockets = 0;
  const t0 = performance.now();
  const code = await main(argv, {
    stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; }, stdin: async () => o.stdin ?? "",
    env: o.env ?? {}, cwd: o.cwd ?? process.cwd(),
  }, { mutant: o.mutant, onSocket: () => { sockets++; } });
  return { code, stdout, stderr, sockets, ms: performance.now() - t0 };
}

export interface Proc { child: ChildProcess; out: () => string; err: () => string; exit: Promise<number> }
export function spawnBin(argv: string[], o: { env?: NodeJS.ProcessEnv; cwd?: string; bin?: string } = {}): Proc {
  const child = spawn(process.execPath, [o.bin ?? BIN, ...argv], { cwd: o.cwd, env: { PATH: process.env.PATH, ...o.env }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", errS = "";
  child.stdout!.setEncoding("utf8").on("data", (c: string) => { out += c; });
  child.stderr!.setEncoding("utf8").on("data", (c: string) => { errS += c; });
  const exit = new Promise<number>((r) => child.on("close", (c) => r(c ?? -1)));
  return { child, out: () => out, err: () => errS, exit };
}

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000, step = 20): Promise<void> {
  const end = Date.now() + ms;
  for (;;) { if (await cond()) return; if (Date.now() > end) throw new Error(`waitFor timed out after ${ms} ms`); await sleep(step); }
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function nativeSession(f: Fixture, slug: string, o: { mutant?: Mutants; home?: string; now?: () => number; writersWaitMs?: number; sleep?: (ms: number) => Promise<void> } = {}) {
  const b = new NativeVaultBackend(f.vault, { home: o.home ?? f.home, slug, mutant: o.mutant, now: o.now });
  return new AgentSession(b, { mutant: o.mutant, now: o.now, writersWaitMs: o.writersWaitMs, sleep: o.sleep });
}

/** Run `check` clean (must pass) and under each mutant (must fail). */
export async function expectMutantsFail(check: (m: Mutants) => Promise<void>, mutants: Array<keyof Mutants & string>) {
  for (const name of mutants) {
    let failed = false;
    try { await check({ [name]: true } as Mutants); } catch { failed = true; }
    if (!failed) throw new Error(`mutant ${name} passed: vacuous test`);
  }
}
export const read = (p: string) => fs.readFileSync(p, "utf8");
