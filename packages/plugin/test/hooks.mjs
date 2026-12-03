// Node resolve hook for the plugin's node tests: extensionless relative imports (esbuild style) resolve to .ts.
import { registerHooks } from "node:module";
// plugin code calls window.setTimeout and the like (Obsidian's popout rule); under Node the global object stands in
globalThis.window ??= globalThis;
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
registerHooks({
  resolve(spec, ctx, next) {
    // the Obsidian API exists only inside the app: tests get a small stand-in (test/obsidian-stub.ts)
    if (spec === "obsidian") return next(new URL("./obsidian-stub.ts", import.meta.url).href, ctx);
    if (spec === "obmp:engine-payload") return next(new URL("./obmp-engine-payload-stub.ts", import.meta.url).href, ctx);
    if (spec.startsWith(".") && ctx.parentURL && !/\.[cm]?[jt]s$/.test(spec)) {
      const u = new URL(spec + ".ts", ctx.parentURL);
      if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
    }
    // core sources import siblings as ".js" (tsc NodeNext); in-tree they are .ts
    if (spec.startsWith(".") && ctx.parentURL && spec.endsWith(".js")) {
      const u = new URL(spec.slice(0, -3) + ".ts", ctx.parentURL);
      if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
    }
    return next(spec, ctx);
  },
});
