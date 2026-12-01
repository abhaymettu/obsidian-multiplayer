#!/usr/bin/env node
// Unscoped shim: `npx obmp-agent` runs the scoped package's CLI unchanged (argv, stdio and exit code pass through).
import "@obsidian-mp/agent/bin";
