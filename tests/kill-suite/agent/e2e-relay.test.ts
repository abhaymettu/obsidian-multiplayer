// End to end over a real obre1-relay (UNIFIED-SPEC 1.3, 3.5, 4.3, 4.4; launch bar 3): a person (ADMIN engine on Node
// ports) shares a folder and mints an agent key; the built `obmp-agent` (esbuild bundle, no native modules) adds it,
// mounts the share onto a folder both ways, then answers a one-shot read and an MCP session from its stored state.
// Needs the relay binary: OBRE1_RELAY_BIN, or relay/target/release/obre1-relay (cargo build --release in relay/).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as net from "node:net";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createEngine } from "../../../packages/core/src/engine.js";
import type { Engine, ShareHandle } from "../../../packages/core/src/ports.js";
import { NodeDiskPort, nodeClock, nodeKeyPort, nodeRandom, nodeStorePort, nodeTransport } from "../../../packages/agent-peer/src/node/ports.js";
import { AGENT_PKG, spawnBin, tmp, waitFor } from "./helpers.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RELAY_BIN = [process.env.OBRE1_RELAY_BIN, path.join(REPO, "relay/target/release/obre1-relay")].find((p) => p && fs.existsSync(p));
const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });

describe.skipIf(!RELAY_BIN)("e2e over a real relay (built obmp-agent)", () => {
  let relay: ChildProcess; let url = ""; let alice: Engine; let share: ShareHandle; let aliceDir = ""; let key = "";
  const root = tmp("obmp-e2e-"), home = path.join(root, "obmp"), agentDir = path.join(root, "agent-vault"), bin = path.join(root, "bin", "obmp-agent.mjs");
  const env = () => ({ OBMP_HOME: home, HOME: path.join(root, "home"), OBMP_RELAY: url });

  beforeAll(async () => {
    const port = await freePort();
    url = `ws://127.0.0.1:${port}`;
    relay = spawn(RELAY_BIN!, ["--listen", `127.0.0.1:${port}`, "--data", path.join(root, "relay-data")], { stdio: "ignore" });
    await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${port}/v1/health`)).ok; } catch { return false; } }, 10000, 100);
    // the built CLI: the esbuild bundle beside a copy of the bin entry, so the test runs what npx would
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    for (const f of ["obmp-agent.mjs", "guard.mjs", "hooks.mjs"]) fs.copyFileSync(path.join(AGENT_PKG, "bin", f), path.join(root, "bin", f));
    execFileSync(process.execPath, [path.join(AGENT_PKG, "scripts/build.mjs"), path.join(root, "dist", "obmp-agent.mjs")], { stdio: "pipe" });
    fs.symlinkSync(path.join(AGENT_PKG, "node_modules"), path.join(root, "node_modules"));   // loro-crdt stays external
    // Alice: an ADMIN engine on Node ports over her vault folder
    aliceDir = path.join(root, "alice-vault");
    fs.mkdirSync(path.join(aliceDir, "Notes"), { recursive: true });
    fs.writeFileSync(path.join(aliceDir, "Notes", "Plan.md"), "# Plan\n- ship\n");
    fs.writeFileSync(path.join(aliceDir, ".env"), "TOKEN=never-synced\n");
    const st = path.join(root, "alice-state");
    alice = createEngine({ disk: new NodeDiskPort(aliceDir, "share"), transport: nodeTransport(), keys: nodeKeyPort(path.join(st, "keys")), store: nodeStorePort(path.join(st, "store")), clock: nodeClock, random: nodeRandom, platform: "node", relayUrl: url, deviceName: "Alice" });
    share = await alice.createShare("share", "folder");
    await share.awaitAck();
    key = (await share.makeAgentKey({ name: "Bot", slug: "bot", role: 3, mode: "editor" })).key;
  }, 120000);
  afterAll(async () => { await alice?.dispose().catch(() => undefined); relay?.kill("SIGTERM"); });

  it("add, then mount: the person's note arrives in the agent folder, the agent's new note reaches her disk, .env never travels", async () => {
    const add = spawnBin(["add", "bot", "--stdin"], { env: env(), bin });
    add.child.stdin!.end(key);
    expect(await add.exit).toBe(0);
    expect(add.out() + add.err()).not.toContain(key.slice(key.indexOf("#") + 1));
    fs.mkdirSync(agentDir);
    const m = spawnBin(["mount", "bot", agentDir, "--as", "bot"], { env: env(), bin });
    try {
      await waitFor(() => fs.existsSync(path.join(agentDir, "Notes", "Plan.md")), 30000, 100);
      expect(fs.readFileSync(path.join(agentDir, "Notes", "Plan.md"), "utf8")).toBe("# Plan\n- ship\n");
      expect(fs.existsSync(path.join(agentDir, ".env"))).toBe(false);
      expect(m.out()).toContain('"mounted"');
      fs.writeFileSync(path.join(agentDir, "Notes", "agent.md"), "written by the agent's folder\n");
      await waitFor(() => fs.existsSync(path.join(aliceDir, "Notes", "agent.md")), 30000, 100);
      expect(fs.readFileSync(path.join(aliceDir, "Notes", "agent.md"), "utf8")).toBe("written by the agent's folder\n");
    } finally { m.child.kill("SIGTERM"); await m.exit; }
    expect(m.err()).not.toContain(key.slice(key.indexOf("#") + 1));
  }, 120000);

  it("one-shot read and an MCP session (initialize, tools/list, read_file, write_file) answer from the relay", async () => {
    const r = spawnBin(["read", "bot:Notes/agent.md", "--json"], { env: env(), bin });
    const ex = await Promise.race([r.exit, new Promise<number>((res) => setTimeout(() => res(-99), 40000))]);
    if (ex === -99) r.child.kill("SIGKILL");
    expect([ex, r.err(), r.out().slice(0, 300)]).toEqual([0, "", expect.any(String)]);
    expect(r.out()).toContain("written by the agent's folder");
    const mcp = spawnBin(["mcp", "bot"], { env: env(), bin });
    const send = (id: number, method: string, params: unknown = {}) => mcp.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const reply = async (id: number) => { await waitFor(() => mcp.out().split("\n").some((l) => l.includes(`"id":${id}`)), 30000, 50); return JSON.parse(mcp.out().split("\n").find((l) => l.includes(`"id":${id}`))!); };
    try {
      send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
      expect((await reply(1)).result.serverInfo.name).toBe("obsidian-multiplayer");
      send(2, "tools/list");
      const tools = (await reply(2)).result.tools.map((t: { name: string }) => t.name);
      expect(tools).toEqual(expect.arrayContaining(["read_file", "write_file", "list_files", "watch_events"]));
      send(3, "tools/call", { name: "read_file", arguments: { path: "Notes/Plan.md" } });
      expect(JSON.stringify((await reply(3)).result)).toContain("- ship");
      send(4, "tools/call", { name: "write_file", arguments: { path: "Notes/from-mcp.md", content: "via mcp\n" } });
      expect((await reply(4)).result.isError ?? false).toBe(false);
      await waitFor(() => fs.existsSync(path.join(aliceDir, "Notes", "from-mcp.md")), 30000, 100);
      expect(fs.readFileSync(path.join(aliceDir, "Notes", "from-mcp.md"), "utf8")).toBe("via mcp\n");
    } finally { mcp.child.stdin!.end(); mcp.child.kill("SIGTERM"); await mcp.exit; }
  }, 120000);

  // Launch bar 3c: the copy-paste config each client gets from `obmp-agent setup` launches exactly as written (command
  // resolved on PATH, as an npm global install puts it) and answers initialize + tools/list over stdio.
  it("setup claude|cursor|codex: each printed config launches obmp-agent mcp and answers initialize and tools/list", async () => {
    const pathDir = path.join(root, "path");
    fs.mkdirSync(pathDir, { recursive: true });
    fs.chmodSync(bin, 0o755);
    if (!fs.existsSync(path.join(pathDir, "obmp-agent"))) fs.symlinkSync(bin, path.join(pathDir, "obmp-agent"));
    const parse: Record<string, (s: string) => [string, string[]]> = {
      claude: (s) => { const m = /^claude mcp add (\S+) -- (.+)$/.exec(s.trim())!; expect(m[1]).toBe("obsidian-bot"); const [c, ...a] = m[2].split(" ").map((w) => (w.startsWith('"') ? JSON.parse(w) : w)); return [c!, a]; },
      cursor: (s) => { const j = JSON.parse(s).mcpServers["obsidian-bot"]; return [j.command, j.args]; },
      codex: (s) => {
        expect(s).toMatch(/^\[mcp_servers\."obsidian-bot"\]$/m);
        return [JSON.parse(/^command = (.+)$/m.exec(s)![1]!), JSON.parse(/^args = (.+)$/m.exec(s)![1]!)];
      },
    };
    const snippets: string[] = [];
    for (const client of ["claude", "cursor", "codex"]) {
      const st = spawnBin(["setup", client, "bot"], { env: env(), bin });
      expect(await st.exit).toBe(0);
      const text = st.out().trim();
      expect(text).not.toContain(key.slice(key.indexOf("#") + 1));
      const [cmd, args] = parse[client]!(text);
      expect([cmd, args]).toEqual(["obmp-agent", ["mcp", "bot"]]);
      const child = spawn(cmd, args, { env: { ...env(), PATH: `${pathDir}:${path.dirname(process.execPath)}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "pipe"] });
      let out = ""; child.stdout!.setEncoding("utf8").on("data", (c: string) => { out += c; });
      const closed = new Promise<void>((r) => child.on("close", () => r()));
      const reply = async (id: number) => { await waitFor(() => out.split("\n").some((l) => l.includes(`"id":${id}`)), 30000, 50); return JSON.parse(out.split("\n").find((l) => l.includes(`"id":${id}`))!); };
      try {
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: client, version: "0" } } }) + "\n");
        const init = await reply(1);
        expect(init.result.serverInfo.name).toBe("obsidian-multiplayer");
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        const tools = (await reply(2)).result.tools.map((t: { name: string }) => t.name);
        expect(tools).toEqual(expect.arrayContaining(["read_file", "write_file", "list_files"]));
        snippets.push(`## ${client}\n\n\`\`\`\n${text}\n\`\`\`\n\nVerified: initialize -> protocolVersion ${init.result.protocolVersion}, tools/list -> ${tools.length} tools.\n`);
      } finally { child.stdin!.end(); child.kill("SIGTERM"); await closed; }
    }
    if (process.env.OBMP_SNIPPETS_OUT) fs.writeFileSync(process.env.OBMP_SNIPPETS_OUT, snippets.join("\n"));
  }, 180000);
});
