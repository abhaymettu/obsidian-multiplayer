// Connect agent writes the key where the merged obmp-agent CLI reads it (packages/agent-peer/src/keystore.ts):
// $OBMP_HOME/agents/<alias>.key, 0600 file in a 0700 dir, every alias the plugin picks passes the CLI's alias rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { storeAgentKey, slugify } from "../src/agents.ts";
import { loadAliasKey, listAliases } from "../../agent-peer/src/keystore.ts";

test("plugin key file loads through obmp-agent's keystore under the alias it returns", () => {
  const home = mkdtempSync(path.join(tmpdir(), "obmp-cli-"));
  const names = ["Claude", "Claude", "Codex Ünïcode ✨", "--", "x".repeat(80)];
  const got: string[] = [];
  names.forEach((n, i) => {
    const alias = storeAgentKey(fs, path, home, slugify(n), `v1.KEY${i}`);
    got.push(alias);
    assert.equal(loadAliasKey(home, alias), `v1.KEY${i}`);
  });
  assert.deepEqual(listAliases(home), [...got].sort());
});
