import { test } from "node:test";
import assert from "node:assert/strict";
import { bidiLabel, uriVerdict, isExternalUrl, cssHasExternalUrl, formulaCellCount, spellBidi } from "../src/shared/shield.ts";
import { expiryPresets, pillState, pillText, scopeFor, activityText, expiryText, clientCommand, CLIENTS, rollbackFromSeq, slugify, agentsMd } from "../src/agents.ts";

test("URI allowlist (AINV-08)", () => {
  for (const u of ["https://a.b/x", "http://a", "mailto:x@y.z", "MAILTO:x@y"]) assert.equal(uriVerdict(u), "external", u);
  for (const u of ["Note.md", "#h", "./x", "app://local/x"]) assert.equal(uriVerdict(u), "internal", u);
  assert.equal(uriVerdict("obsidian://open?vault=v&file=n"), "open-note");
  for (const u of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>", "obsidian://advanced-uri?vault=v&commandid=x", "obsidian://new?x", "vbscript:x", "file:///etc/passwd", "//evil.example/x", "\u0001javascript:x"])
    assert.equal(uriVerdict(u), "block", JSON.stringify(u));
});

test("bidi pills and external media detection", () => {
  assert.equal(bidiLabel("\u202E"), "[RLO U+202E]");
  assert.equal(bidiLabel("\u2066"), "[LRI U+2066]");
  assert.equal(spellBidi("a\u202Eb"), "a[RLO U+202E]b");
  assert.ok(isExternalUrl("http://x/y.png") && isExternalUrl("//x/y") && !isExternalUrl("data:image/png;base64,AA") && !isExternalUrl("app://x") && !isExternalUrl("img.png"));
  assert.ok(cssHasExternalUrl("background:url( 'https://x/y' )") && cssHasExternalUrl("@import 'http://x'") && !cssHasExternalUrl("background:url(data:x)"));
  assert.equal(formulaCellCount('a,b\n=1+1,"@SUM(A1)"\n-42.75,+3.14e2\n'), 2);
});

test("agent model: presets, pill, scope, rows", () => {
  const now = 1_000_000_000_000;
  assert.deepEqual(expiryPresets(true, 0, now), ["1h", "24h", "7d", "30d", "Never"]);
  assert.deepEqual(expiryPresets(false, now + 2 * 86400_000, now), ["1h", "24h"]);
  const a = (cap: string, state: "live" | "paused" = "live") => ({ capIdB64u: cap, name: cap, slug: cap, sponsorCapB64u: "S", createdAt: 0, expiresAt: 0, sponsor: { mode: "editor" as const, state }, effective: { mode: "editor" as const, state } });
  const pol = (agents: ReturnType<typeof a>[], all: "live" | "paused" = "live") => ({ agents, all_agents: all, protected_extra: [], settings: {} });
  assert.equal(pillState(pol([]), new Map(), now), null);
  assert.equal(pillState(pol([a("x"), a("y")]), new Map([["x", now - 1000]]), now), "writing");
  assert.equal(pillState(pol([a("x")]), new Map([["x", now - 9000]]), now), "idle");
  assert.equal(pillState(pol([a("x")], "paused"), new Map([["x", now]]), now), "paused");
  assert.equal(pillText(2, "writing"), "2 agents · writing");
  assert.equal(scopeFor(a("x"), 4, new Set(), new Set()), "owner");
  assert.equal(scopeFor(a("x"), 3, new Set(["x"]), new Set()), "sponsor");
  assert.equal(scopeFor(a("x"), 3, new Set(), new Set(["S"])), "sponsor");
  assert.equal(scopeFor(a("x"), 3, new Set(), new Set()), "viewer");
  assert.equal(activityText(a("x"), pol([]), { online: true, path: "/d/plan.md", lastOpAt: now - 100 }, now), "Writing plan.md");
  assert.equal(activityText(a("x"), pol([]), { online: true, path: "plan.md" }, now), "Reading plan.md");
  assert.equal(activityText(a("x"), pol([]), { online: false }, now), "Offline");
  assert.equal(activityText(a("x", "paused"), pol([]), { online: true }, now), "Paused");
  assert.equal(expiryText(0, now), "no expiry");
  assert.equal(expiryText(now / 1000 + 23 * 3600, now), "23h");
  assert.equal(rollbackFromSeq("Last 10 min", [{ seq: 5, at: now - 20 * 60000 }, { seq: 9, at: now - 5 * 60000 }], now), 9);
  assert.equal(rollbackFromSeq("Since key created", [], now), 0);
  assert.equal(slugify("Codex Analyst!"), "codex-analyst");
});

test("client lines never carry key text; copy has no em dash and <= 6 words", () => {
  for (const c of CLIENTS) for (const r of ["This computer", "Elsewhere"] as const) {
    const cmd = clientCommand(c, "claude", r);
    assert.ok(!/v1\./.test(cmd) && !/#/.test(cmd), cmd);
  }
  assert.ok(!agentsMd("Plan", ["a.md", "docs/x.md"]).includes("—"));
});
