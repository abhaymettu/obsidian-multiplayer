import { test } from "node:test";
import assert from "node:assert/strict";
import { agentExpiryChoices } from "../src/agents.ts";

// P3 hook ownCertExpiry (core-hardening): the Add agent form offers a sponsor only the presets that end inside its own
// cert, and opens on one of them, so Connect never asks core for a key past the sponsor's (D18 ceiling).
test("Add agent expiry follows the viewer's own cert expiry", () => {
  const now = 1_000_000_000_000, s = (x: number) => Math.floor(now / 1000) + x;
  const h = (role: number, exp: number) => ({ role, ownCertExpiry: () => exp });
  assert.deepEqual(agentExpiryChoices(h(4, 0), now), { presets: ["1h", "24h", "7d", "30d", "Never"], initial: "24h" });
  assert.deepEqual(agentExpiryChoices(h(3, s(3 * 86400)), now), { presets: ["1h", "24h"], initial: "24h" });
  assert.deepEqual(agentExpiryChoices(h(3, s(2 * 3600)), now), { presets: ["1h"], initial: "1h" });
  assert.deepEqual(agentExpiryChoices(h(3, s(1800)), now), { presets: [], initial: null });
  assert.deepEqual(agentExpiryChoices(h(3, 0), now), { presets: ["1h", "24h", "7d", "30d"], initial: "24h" });
  assert.deepEqual(agentExpiryChoices({ role: 3 }, now), { presets: ["1h", "24h", "7d", "30d"], initial: "24h" });
});
