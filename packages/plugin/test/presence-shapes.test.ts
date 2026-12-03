import { test } from "node:test";
import assert from "node:assert/strict";
import { badgeText, hashIndex, presenceIndex, settleAgentShapes } from "../src/shared/presence.ts";

const capId = (i: number) => Buffer.from(Uint8Array.from({ length: 16 }, (_, k) => (i * 31 + k * 7) & 255)).toString("base64url");

test("agents in one room get distinct shapes up to 8, same on every device", () => {
  const ids = Array.from({ length: 8 }, (_, i) => capId(i));
  assert.ok(new Set(ids.map(hashIndex)).size < 8, "fixture has hash collisions");
  settleAgentShapes([...ids].reverse());
  const a = ids.map(presenceIndex);
  assert.equal(new Set(a).size, 8);
  settleAgentShapes(ids); // order of the policy list does not matter
  assert.deepEqual(ids.map(presenceIndex), a);
  assert.equal(badgeText({ capIdB64u: ids[0]!, name: "Claude", initials: "", agent: true }), "[AI: Claude]");
});

test("a person never shares an agent's colour and shape (AI Claude vs AM Abhay), people probe around agents", () => {
  const agent = capId(1);
  let person = "";
  for (let i = 100; i < 400 && !person; i++) if (hashIndex(capId(i)) === hashIndex(agent)) person = capId(i);
  assert.ok(person, "fixture: a person cap whose hash slot equals the agent's");
  settleAgentShapes([agent], [person]);
  assert.notEqual(presenceIndex(person), presenceIndex(agent));
  assert.equal(presenceIndex(agent), hashIndex(agent), "the agent keeps its own slot");
  // Eight peers, mixed: all distinct.
  const people = Array.from({ length: 5 }, (_, i) => capId(200 + i));
  const agents = Array.from({ length: 3 }, (_, i) => capId(i));
  settleAgentShapes(agents, people);
  assert.equal(new Set([...agents, ...people].map(presenceIndex)).size, 8);
});

const lum = (h: string) => {
  const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

test("agent glyph outline and shape reach 3:1 non-text contrast on light and dark themes (AUDIT F10)", async () => {
  const fs = await import("node:fs");
  const css = fs.readFileSync(new URL("../src/shared/presence.css", import.meta.url), "utf8");
  for (let n = 0; n < 8; n++) {
    const light = new RegExp(`^\\.obmp-c${n} \\{[^}]*--obmp-line: (#[0-9A-Fa-f]{6})`, "m").exec(css)?.[1];
    const dark = new RegExp(`^\\.theme-dark \\.obmp-c${n} \\{[^}]*--obmp-line: (#[0-9A-Fa-f]{6})`, "m").exec(css)?.[1];
    assert.ok(light && dark, `slot ${n} defines --obmp-line for light and dark`);
    assert.ok(contrast(light, "#FFFFFF") >= 3, `slot ${n} light ${light} ${contrast(light, "#FFFFFF").toFixed(2)}:1 on white`);
    assert.ok(contrast(dark, "#1E1E1E") >= 3, `slot ${n} dark ${dark} ${contrast(dark, "#1E1E1E").toFixed(2)}:1 on #1E1E1E`);
  }
  for (const f of ["../src/plugin.css", "../../web-guest/src/guest.css"]) {
    const s = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    const rules = [...s.matchAll(/\.obmp-agent-glyph[^{]*\{[^}]*\}/g)].map((m) => m[0]).join("\n");
    assert.ok(!/var\(--obmp-c\)/.test(rules), `${f}: agent glyph draws with --obmp-line, not the fill colour`);
    assert.ok(/var\(--obmp-line\)/.test(rules), `${f}: agent glyph uses --obmp-line`);
  }
});
