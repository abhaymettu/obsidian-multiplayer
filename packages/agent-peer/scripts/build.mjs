// Bundle the CLI (and core) into dist/obmp-agent.mjs exporting run() (UNIFIED-SPEC 4.6: core bundled by esbuild).
// loro-crdt stays external: its Node build loads a .wasm file beside its own module. esbuild is the workspace's pinned
// copy (the plugin's 0.28.2), so this package adds no dependency of its own.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
let esbuild;
try { esbuild = createRequire(import.meta.url)("esbuild"); }
catch { esbuild = createRequire(here("../../plugin/package.json"))("esbuild"); }
await esbuild.build({
  entryPoints: [here("../src/cli/run.ts")],
  outfile: process.argv[2] ?? here("../dist/obmp-agent.mjs"),
  bundle: true, platform: "node", format: "esm", target: "node22",
  external: ["loro-crdt"],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: "none", logLevel: "warning",
});
console.log(`built ${process.argv[2] ?? "dist/obmp-agent.mjs"}`);
