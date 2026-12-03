#!/usr/bin/env node
// Docs smoke test: the commands in the README, guides and agent files must run as written.
//
//   OBMP_AGENT_DIR=<checkout of github.com/abhaymettu/obmp-agent> node docs/smoke-test.mjs
//   (scripts/agent-suite.sh sets it up: the pinned obmp-agent with this tree as its upstream/)
//
// 1. Every `$ obmp-agent ...` transcript in a ```sh block runs in a fresh Native vault, top to bottom, and its
//    output must match the lines under it. `...` in the doc matches anything; version strings, handoff ids and
//    cuts are compared by shape, and a handoff id from one command is carried into the next.
// 2. Every `obmp-agent <verb>` named anywhere in the docs is a verb `obmp-agent help` lists, and every `--flag`
//    on those lines appears in the agent source.
// 3. The MCP handshake answers initialize and lists the Editor tool set.
// 4. scripts/install.sh parses under sh.
// Exit 1 on any failure.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const agentDir = process.env.OBMP_AGENT_DIR;
if (!agentDir) { console.error("docs/smoke-test.mjs: set OBMP_AGENT_DIR to an obmp-agent checkout (scripts/agent-suite.sh does)"); process.exit(2); }
const bin = join(agentDir, "bin/obmp-agent.mjs");
const TRANSCRIPT_DOCS = ["README.md", "docs/quickstart.md", "docs/integration-guide.md"];
const ALL_DOCS = [...TRANSCRIPT_DOCS, "docs/AGENTS-template.md", "SKILL.md", "llms.txt"];

let failed = 0;
const ok = (m) => console.log(`ok   ${m}`);
const bad = (m, detail = "") => (failed++, console.log(`FAIL ${m}${detail ? `\n${detail}` : ""}`));

// Sandbox: HOME holds the vault at ~/vault (the guide's path) and a PATH shim for `obmp-agent`.
const home = mkdtempSync(join(tmpdir(), "obmp-docs-"));
const vault = join(home, "vault");
const shim = join(home, "bin");
mkdirSync(join(vault, "notes"), { recursive: true });
mkdirSync(join(vault, ".obsidian"));
mkdirSync(shim);
writeFileSync(join(vault, "notes/plan.md"), "# Plan\n\n## Today\n- draft\n");
writeFileSync(join(vault, ".env"), "TOKEN=not-a-real-secret\n");
writeFileSync(join(shim, "obmp-agent"), `#!/bin/sh\nexec node "${bin}" "$@"\n`);
chmodSync(join(shim, "obmp-agent"), 0o755);
const env = { ...process.env, HOME: home, OBMP_HOME: join(home, ".obmp"), PATH: `${shim}:${process.env.PATH}`, NO_COLOR: "1" };

// Volatile tokens, compared by shape.
const SHAPES = [
  [/n1\.[A-Za-z0-9_-]+(\.\.\.)?/g, "n1.<version>"],
  [/local:\d+:[A-Za-z0-9_-]+/g, "local:<cut>"],
  [/h_[A-Za-z0-9_-]{8,}/g, "h_<id>"],
];
const shape = (s) => SHAPES.reduce((acc, [re, to]) => acc.replace(re, to), s);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function matches(expected, actual) {
  const e = shape(expected).trimEnd();
  const a = shape(actual).trimEnd();
  if (!e.includes("...")) return e === a;
  return new RegExp(`^${e.split("...").map(escapeRe).join("[\\s\\S]*?")}$`).test(a);
}

/** Pull `$ ` commands and their expected output out of the ```sh blocks of one doc. */
function transcripts(text) {
  const out = [];
  const blocks = text.matchAll(/^```sh\n([\s\S]*?)^```/gm);
  for (const [, body] of blocks) {
    const lines = body.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith("$ ")) continue;
      let cmd = lines[i].slice(2);
      // continuation: trailing backslash or an open double/single quote
      const open = (s) => (s.match(/"/g) ?? []).length % 2 === 1 || (s.replace(/"[^"]*"/g, "").match(/'/g) ?? []).length % 2 === 1;
      while ((cmd.endsWith("\\") || open(cmd)) && i + 1 < lines.length) cmd += "\n" + lines[++i];
      const expected = [];
      while (i + 1 < lines.length && lines[i + 1] !== "" && !lines[i + 1].startsWith("$ ")) expected.push(lines[++i]);
      out.push({ cmd, expected: expected.join("\n") });
    }
  }
  return out;
}

// 1. Transcripts
const vars = { V: "" };
const ids = new Map(); // doc handoff id -> real one
for (const doc of TRANSCRIPT_DOCS) {
  for (const { cmd, expected } of transcripts(readFileSync(join(root, doc), "utf8"))) {
    if (!/\bobmp-agent\b/.test(cmd)) continue;
    let run = cmd;
    for (const [docId, realId] of ids) run = run.split(docId).join(realId);
    const r = spawnSync("bash", ["-c", run], { cwd: vault, env: { ...env, ...vars }, encoding: "utf8", timeout: 30_000 });
    const actual = (r.stdout ?? "") + (r.stderr ?? "");
    const label = `${doc}: $ ${cmd.split("\n")[0].slice(0, 90)}`;
    if (!expected) {
      if (cmd.includes(" mcp ")) checkMcp(label, r);
      else if (r.status === 0) ok(label);
      else bad(label, actual);
      continue;
    }
    if (matches(expected, actual)) ok(label);
    else bad(label, `  expected:\n${expected}\n  actual (exit ${r.status}):\n${actual}`);
    // carry state forward the way a reader would
    const v = r.stdout.match(/"version":"(n1\.[^"]+)"/);
    if (/\bread\b.*--json/.test(cmd) && v) vars.V = v[1];
    const h = r.stdout.match(/"handoff_id":"(h_[^"]+)"/);
    const docH = expected.match(/"handoff_id":"(h_[^"]+)"/);
    if (h && docH) ids.set(docH[1], h[1]);
  }
}

// 3. MCP handshake
function checkMcp(label, r) {
  const msgs = r.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const init = msgs.find((m) => m.id === 1)?.result;
  const tools = msgs.find((m) => m.id === 2)?.result?.tools ?? [];
  const names = new Set(tools.map((t) => t.name));
  const editor = ["share_info", "list_files", "read_file", "search_grep", "get_presence", "set_presence", "watch_events",
    "propose_edit", "propose_file", "handoff_signal", "claim_handoff", "renew_claim",
    "write_file", "edit_file", "patch_section", "append_jsonl", "upsert_csv_row", "restore_file", "move_file", "delete_file"];
  const missing = editor.filter((n) => !names.has(n));
  if (init?.serverInfo?.name === "obsidian-multiplayer" && init?.protocolVersion === "2025-06-18" && tools.length === editor.length && !missing.length)
    ok(`${label} (initialize 2025-06-18, ${tools.length} tools)`);
  else bad(label, `  server ${init?.serverInfo?.name} protocol ${init?.protocolVersion} tools ${tools.length} missing ${missing.join(",")}\n${r.stderr}`);
}

// 2. Verbs and flags
const help = execFileSync("node", [bin, "help"], { env, encoding: "utf8" });
const verbs = new Set(help.match(/<([a-z|-]+)>/)[1].split("|").concat("help"));
const srcText = walk(join(agentDir, "src")).map((f) => readFileSync(f, "utf8")).join("\n");
const seen = new Set();
for (const doc of ALL_DOCS) {
  const text = readFileSync(join(root, doc), "utf8");
  // only code: fenced blocks and inline `spans`, so prose like "an obmp-agent alias" is not read as a command
  const code = [...text.matchAll(/^```[a-z]*\n([\s\S]*?)^```/gm)].map((m) => m[1])
    .concat([...text.replace(/^```[\s\S]*?^```/gm, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]));
  for (const line of code.join("\n").split("\n")) {
    for (const m of line.matchAll(/(?:^|[\s`"(|$])obmp-agent ([a-z][a-z-]*)([^`|#\n]*)/g)) {
      const [, verb, rest] = m;
      if (!verbs.has(verb)) { bad(`${doc}: obmp-agent ${verb} is not a command`); continue; }
      seen.add(verb);
      for (const [flag] of rest.matchAll(/--[a-z][a-z-]*/g)) {
        const name = flag.slice(2);
        const known = srcText.includes(`args.f["${name}"]`) || srcText.includes(`"${name}"`) || (!name.includes("-") && new RegExp(`args\\.f\\.${name}\\b`).test(srcText));
        if (!known)
          bad(`${doc}: obmp-agent ${verb} ${flag} is not a flag in obmp-agent src`);
      }
    }
  }
}
ok(`verbs named in docs all exist (${[...seen].sort().join(", ")})`);

// 4. Installer syntax
const sh = spawnSync("sh", ["-n", join(root, "scripts/install.sh")], { encoding: "utf8" });
sh.status === 0 ? ok("scripts/install.sh parses (sh -n)") : bad("scripts/install.sh parses", sh.stderr);

console.log(failed ? `\n${failed} check(s) failed` : "\nall docs checks passed");
process.exit(failed ? 1 : 0);

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|mjs|js)$/.test(n) ? [p] : [];
  });
}
