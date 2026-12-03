// Node resolve hook so plain `node` can run the harness .ts sources: a relative `.js` import that has a
// sibling `.ts` file resolves to the `.ts` file (TypeScript NodeNext convention), and so does an extensionless one
// (the bundler convention of the web guest's sources). Type stripping is Node's own.
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
registerHooks({
  resolve(spec, ctx, next) {
    if ((spec.startsWith(".") || spec.startsWith("/")) && spec.endsWith(".js") && ctx.parentURL) {
      const u = new URL(spec.slice(0, -3) + ".ts", ctx.parentURL);
      if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
    }
    if ((spec.startsWith(".") || spec.startsWith("/")) && !/\.[cm]?[jt]s$/.test(spec) && ctx.parentURL) {
      const u = new URL(spec + ".ts", ctx.parentURL);
      if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
    }
    return next(spec, ctx);
  },
});
