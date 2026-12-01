// AKILL-03 Zero secret leakage (UNIFIED-SPEC 6.3, D6 Opus exit codes; T1 and T7 fold in here).
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Redactor, Logger, REDACTED, type Mutants } from "@obsidian-mp/agent";
import { cli, encodings, expectMutantsFail, fixture, leaksIn, makeKey, read, spawnBin, waitFor } from "./helpers.js";

const F1 = "f1.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZHSElKS0xNTk9QUVJTVFVWV1hZWltcXV5fYGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8";

describe("AKILL-03 secret zero leak", () => {
  it("a key on argv exits 11 within 50 ms with 0 sockets opened (S1)", async () => {
    const k = makeKey();
    const check = async (m: Mutants) => {
      for (const argv of [["add", "work", k.link], ["read", "work:a.md", "--key", "x"], ["read", "work:a.md", `--key=${k.frag}`], ["status", "%23" + k.frag], ["ls", k.frag]]) {
        const r = await cli(argv, { mutant: m, env: { OBMP_HOME: fixture().home } });
        expect(r.code, argv.join(" ")).toBe(11);
        expect(r.sockets).toBe(0);
        expect(r.ms).toBeLessThan(50);
        expect(leaksIn(r.stdout + r.stderr, k)).toEqual([]);
      }
    };
    await check({});
    await expectMutantsFail(check, ["allowArgvSecret"]);
  });

  it("the real bin refuses a key on argv with exit 11 before loading the CLI, and prints no key", async () => {
    const k = makeKey();
    const f = fixture();
    const p = spawnBin(["add", "work", k.link, "--json"], { env: { OBMP_HOME: f.home, HOME: f.userHome } });
    expect(await p.exit).toBe(11);
    expect(JSON.parse(p.err()).error.code).toBe("ARGV_SECRET");
    expect(leaksIn(p.out() + p.err(), k)).toEqual([]);
    expect(fs.existsSync(path.join(f.home, "agents"))).toBe(false);
  });

  it("OBMP_KEY_FILE process: /proc cmdline and environ, stdout, stderr and 10 MCP responses and errors hold 0 key encodings; f1. tokens survive", async () => {
    const k = makeKey();
    const f = fixture({
      "Pasted.md": `someone pasted the link ${k.link}\nand the bare token ${k.frag}\nand K_epoch ${Buffer.from(k.kEpoch).toString("hex")}\nversion ${F1}\n`,
      "Plain.md": "hello\n",
      "AGENTS.md": "# rules\n",
    });
    const keyFile = path.join(f.root, "agent.key");
    fs.writeFileSync(keyFile, k.link + "\n", { mode: 0o600 });
    const p = spawnBin(["mcp", "--vault", f.vault], { env: { OBMP_HOME: f.home, HOME: f.userHome, OBMP_KEY_FILE: keyFile } });
    const pid = p.child.pid!;
    const reqs = [
      { method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { method: "tools/list" },
      { method: "tools/call", params: { name: "read_file", arguments: { path: "Pasted.md" } } },
      { method: "tools/call", params: { name: "search_grep", arguments: { pattern: "v1." } } },
      { method: "tools/call", params: { name: "search_grep", arguments: { pattern: Buffer.from(k.kEpoch).toString("hex").slice(0, 12) } } },
      { method: "tools/call", params: { name: "read_file", arguments: { path: "Missing.md" } } },
      { method: "tools/call", params: { name: "write_file", arguments: { path: "AGENTS.md", content: k.link } } },
      { method: "tools/call", params: { name: "read_file", arguments: { path: "../" + k.frag } } },
      { method: "tools/call", params: { name: "no_such_tool", arguments: { x: k.link } } },
      { method: "resources/read", params: { uri: "obmp://vault/Pasted.md" } },
    ];
    reqs.forEach((r, i) => p.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...r }) + "\n"));
    await waitFor(() => p.out().split("\n").filter((l) => /"id":\d+/.test(l)).length >= 10, 15000);
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    p.child.stdin!.end();
    expect(await p.exit).toBe(0);
    const responses = p.out().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(responses.filter((r) => r.id !== undefined)).toHaveLength(10);
    expect(responses.filter((r) => r.result?.isError || r.error).length).toBeGreaterThanOrEqual(4);   // errors are part of the scan
    for (const [where, text] of [["cmdline", cmdline], ["environ", environ], ["stdout", p.out()], ["stderr", p.err()]] as const) expect(leaksIn(text, k), where).toEqual([]);
    expect(p.out()).toContain(REDACTED);
    expect(p.out()).toContain(F1);            // T7: version tokens are never redacted
    expect(read(path.join(f.vault, "AGENTS.md"))).toBe("# rules\n");
  });

  it("--from-file: argv, stdout and stderr of add and status hold 0 key encodings; key stored 0600 in a 0700 dir", async () => {
    const k = makeKey();
    const f = fixture();
    const keyFile = path.join(f.root, "in.key");
    fs.writeFileSync(keyFile, k.link + "\n", { mode: 0o600 });
    const argv = ["add", "work", "--from-file", keyFile];
    expect(leaksIn(argv.join(" "), k)).toEqual([]);
    const a = spawnBin(argv, { env: { OBMP_HOME: f.home, HOME: f.userHome } });
    expect(await a.exit).toBe(0);
    const s = spawnBin(["status", "work"], { env: { OBMP_HOME: f.home, HOME: f.userHome } });
    expect(await s.exit).toBe(0);
    for (const t of [a.out(), a.err(), s.out(), s.err()]) expect(leaksIn(t, k)).toEqual([]);
    expect(fs.statSync(path.join(f.home, "agents")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(f.home, "agents", "work.key")).mode & 0o777).toBe(0o600);
  });

  it("a key file at 0644 refuses start with exit 3", async () => {
    const k = makeKey();
    const f = fixture();
    expect((await cli(["add", "work", "--stdin"], { env: { OBMP_HOME: f.home }, stdin: k.link })).code).toBe(0);
    fs.chmodSync(path.join(f.home, "agents", "work.key"), 0o644);
    const r = await cli(["status", "work", "--json"], { env: { OBMP_HOME: f.home } });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stderr).error.code).toBe("KEY_FILE_MODE");
    const m = await cli(["mcp", "work"], { env: { OBMP_HOME: f.home } });
    expect(m.code).toBe(3);
    expect(leaksIn(r.stdout + r.stderr + m.stdout + m.stderr, k)).toEqual([]);
  });

  it("log files: every encoding redacted, a 64-hex K_epoch literal under 200 chars included", async () => {
    const k = makeKey();
    const check = async (m: Mutants) => {
      const f = fixture();
      const r = new Redactor(m);
      r.registerKey(k.link);
      const logFile = path.join(f.home, "agent.log");
      const log = new Logger(r, (l) => fs.appendFileSync(logFile, l), m);
      for (const e of encodings(k)) log.log("info", `connect with ${e} done`);
      log.log("warning", `k ${Buffer.from(k.kEpoch).toString("hex")}`);
      const txt = read(logFile);
      expect(leaksIn(txt, k)).toEqual([]);
      expect(txt.split(REDACTED).length - 1).toBeGreaterThanOrEqual(encodings(k).length + 1);
    };
    await check({});
    await expectMutantsFail(check, ["unredactedLogger"]);
  });

  it("generic matcher: unregistered v1./i1./p1. tokens of 200+ chars are redacted, f1. version tokens never (T7)", async () => {
    const check = async (m: Mutants) => {
      const r = new Redactor(m);
      const long = "v1." + "A".repeat(240), short = "v1.short";
      const out = r.redact(`${long} ${short} ${F1} p1.${"b".repeat(200)}`);
      expect(out).not.toContain(long);
      expect(out).not.toContain("p1.bbbb");
      expect(out).toContain(short);
      expect(out).toContain(F1);
    };
    await check({});
    await expectMutantsFail(check, ["redactVersionTokens"]);
  });

  it("generated client config (setup lines) references an alias or key file, never key text", async () => {
    const k = makeKey();
    const f = fixture();
    await cli(["add", "work", "--stdin"], { env: { OBMP_HOME: f.home }, stdin: k.link });
    for (const client of ["claude", "codex", "cursor", "opencode", "docker", "folder"]) {
      const r = await cli(["setup", client, "work"], { env: { OBMP_HOME: f.home } });
      expect(r.code, client).toBe(0);
      expect(r.stdout).toMatch(/obmp-agent|obmp_key/);
      expect(leaksIn(r.stdout + r.stderr, k)).toEqual([]);
    }
  });

  it("doctor finds a planted leak with exit 12 and names the file, never the secret", async () => {
    const k = makeKey();
    const f = fixture();
    const env = { OBMP_HOME: f.home, HOME: f.userHome };
    await cli(["add", "work", "--stdin"], { env, stdin: k.link });
    expect((await cli(["doctor"], { env, cwd: f.root })).code).toBe(0);
    fs.writeFileSync(path.join(f.userHome, ".bash_history"), `ls\nobmp-agent add work ${k.frag}\n`);
    const r = await cli(["doctor", "--json"], { env, cwd: f.root });
    expect(r.code).toBe(12);
    expect(r.stdout).toContain(".bash_history");
    expect(leaksIn(r.stdout + r.stderr, k)).toEqual([]);
  });

  it("Dockerfile passes the key by file mount only (docker inspect shows a path, never key text)", () => {
    const df = read(new URL("../../../packages/agent-peer/Dockerfile", import.meta.url).pathname);
    expect(df).toMatch(/OBMP_KEY_FILE=\/run\/secrets\//);
    expect(df).not.toMatch(/OBMP_KEY=|--key|v1\.|i1\./);
    expect(df).toMatch(/^USER\s+(?!root)/m);
  });
});
