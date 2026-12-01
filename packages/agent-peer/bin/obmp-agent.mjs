#!/usr/bin/env node
// obmp-agent entry. The argv secret guard runs before the CLI module (and anything that could open a socket) loads.
import { argvGuardOrExit } from "./guard.mjs";
argvGuardOrExit(process.argv.slice(2));
const bundled = new URL("../dist/obmp-agent.mjs", import.meta.url);
let run;
try { ({ run } = await import(bundled.href)); }
catch (e) {
  if (e?.code !== "ERR_MODULE_NOT_FOUND" || !String(e.message).includes("dist/obmp-agent.mjs")) throw e;
  await import("./hooks.mjs");
  ({ run } = await import("../src/cli/run.ts"));
}
process.exit(await run());
