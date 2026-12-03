// design C28: the plugin talks only to the relay set under Settings, Relay, by default the project relay; nothing
// connects before a share exists (kill-suite worker-engine, 4.3 item 1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../src/controller.ts";

test("C28: the default relay is https://mp-relay.abhaymettu.com", () => {
  assert.equal(DEFAULT_SETTINGS.relayUrl, "https://mp-relay.abhaymettu.com");
});
