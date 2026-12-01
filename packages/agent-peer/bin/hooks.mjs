// Resolve hook so `node` runs the TypeScript sources directly: a relative `.js` import with a sibling `.ts` file
// resolves to the `.ts` file. Type stripping is Node's own (Node >= 22.18 / 23.6). The published package is
// bundled by esbuild (scripts/build.mjs) and does not need this hook.
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
registerHooks({
  resolve(spec, ctx, next) {
    if ((spec.startsWith(".") || spec.startsWith("/")) && spec.endsWith(".js") && ctx.parentURL) {
      const u = new URL(spec.slice(0, -3) + ".ts", ctx.parentURL);
      if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
    }
    return next(spec, ctx);
  },
});
