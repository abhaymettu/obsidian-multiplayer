import { defineConfig } from "vite";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

// core imports "loro-crdt"; the guest swaps in src/loro.ts, which loads Loro's web build and its WASM file.
const loroWeb = createRequire(resolve(import.meta.dirname, "..", "core", "package.json")).resolve("loro-crdt/web");

// Self-contained static build: no third-party origins, no inline scripts (CSP script-src 'self').
const WASM_ID = "loro-web-wasm";
const loroWasm = {
  name: "obmp-loro-wasm",
  resolveId: (id: string) => (id === WASM_ID ? "\0" + WASM_ID : null),
  load: (id: string) => (id === "\0" + WASM_ID ? `export default ${JSON.stringify(readFileSync(resolve(dirname(loroWeb), "loro_wasm_bg.wasm")).toString("base64"))};` : null),
  // init() always gets the bytes; drop its fallback URL so the build emits no unused .wasm file
  transform: (code: string, id: string) =>
    id.endsWith("loro-crdt/web/loro_wasm.js") ? code.replace("new URL('loro_wasm_bg.wasm', import.meta.url)", "undefined") : null,
};

export default defineConfig({
  plugins: [loroWasm],
  base: "/",
  resolve: {
    alias: [
      { find: /^loro-crdt$/, replacement: resolve(import.meta.dirname, "src", "loro.ts") },
      { find: /^loro-web$/, replacement: loroWeb },
    ],
    dedupe: ["@codemirror/state", "@codemirror/view", "@codemirror/language", "@lezer/common", "@lezer/highlight", "@noble/hashes"],
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: false,
    modulePreload: { polyfill: false },
    cssCodeSplit: false,
    rollupOptions: { input: resolve(import.meta.dirname, "index.html"), output: { inlineDynamicImports: true } },
  },
  server: { fs: { allow: [resolve(import.meta.dirname, "..", "..")] } },
});
