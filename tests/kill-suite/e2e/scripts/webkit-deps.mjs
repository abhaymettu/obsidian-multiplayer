// Rootless WebKit runtime for Playwright on Ubuntu 24.04 hosts without sudo (hearth): resolves the
// shared libraries the WebKit build is missing, fetches their packages with `apt-get download` (plus
// any not-installed Depends), and unpacks them into DEPS. playwright.config.ts puts DEPS on
// LD_LIBRARY_PATH for the guest-webkit project. Usage: node scripts/webkit-deps.mjs
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEPS = process.env.OBMP_WEBKIT_DEPS ?? join(homedir(), ".cache", "ms-playwright", "obmp-webkit-deps");
export const depLibPath = () => [join(DEPS, "usr/lib/x86_64-linux-gnu"), join(DEPS, "lib/x86_64-linux-gnu"), join(DEPS, "usr/lib/x86_64-linux-gnu/blas"), join(DEPS, "usr/lib/x86_64-linux-gnu/lapack")].join(":");

// Not caught by ldd: EGL vendor ICD for the surfaceless WPE display, GLES, GStreamer libav (Playwright's host check).
const EXTRA = ["libegl-mesa0", "libegl1", "libglx-mesa0", "libgles2", "gstreamer1.0-libav", "libwebpmux3"];
const require = createRequire(import.meta.url);
const pwTest = dirname(require.resolve("@playwright/test/package.json"));
const pw = dirname(require.resolve("playwright/package.json", { paths: [pwTest] }));
const core = readFileSync(join(dirname(require.resolve("playwright-core/package.json", { paths: [pw] })), "lib", "coreBundle.js"), "utf8");
const at = core.indexOf('"ubuntu24.04-x64"');
const mapStart = core.indexOf("lib2package:", core.indexOf("webkit", at));
const map = {};
for (const m of core.slice(mapStart, mapStart + 20000).split("}")[0].matchAll(/"([^"]+)":\s*"([^"]+)"/g)) map[m[1]] = m[2];
Object.assign(map, { "libwebpmux.so.3": "libwebpmux3", "libwebpdemux.so.2": "libwebpdemux2" });

function wkDir() {
  const base = join(homedir(), ".cache", "ms-playwright");
  const d = readdirSync(base).filter((x) => /^webkit-\d+$/.test(x)).sort().pop();
  if (!d) throw new Error("run: npx playwright install webkit");
  return join(base, d);
}

function missingLibs() {
  const wk = wkDir();
  const files = execSync(`find ${wk} -type f \\( -name '*.so*' -o -perm -u+x \\)`, { encoding: "utf8" }).trim().split("\n");
  const bundled = ["minibrowser-wpe", "minibrowser-gtk"].flatMap((m) => [join(wk, m, "lib"), join(wk, m, "sys/lib")]).join(":");
  const env = { ...process.env, LD_LIBRARY_PATH: depLibPath() + ":" + bundled };
  const miss = new Set();
  for (const f of files) {
    let out = "";
    try {
      out = execFileSync("ldd", [f], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      continue;
    }
    for (const m of out.matchAll(/^\s*(\S+) => not found/gm)) miss.add(m[1]);
  }
  return [...miss];
}

const installed = (p) => {
  try {
    return /Status: install ok installed/.test(execFileSync("dpkg", ["-s", p], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return false;
  }
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const debs = join(DEPS, "debs");
  mkdirSync(debs, { recursive: true });
  const fetched = new Set(readdirSync(debs).map((f) => f.split("_")[0]));
  for (let round = 1; round <= 8; round++) {
    const libs = missingLibs();
    if (!libs.length) {
      console.log(`webkit deps complete: ${DEPS}`);
      process.exit(0);
    }
    let want = libs.map((l) => map[l]).filter(Boolean);
    const unknown = libs.filter((l) => !map[l]);
    // also pull Depends of what we fetched that the host lacks
    for (const f of readdirSync(debs)) {
      const dep = execFileSync("dpkg-deb", ["-f", join(debs, f), "Depends"], { encoding: "utf8" });
      for (const alt of dep.split(",")) {
        const name = alt.split("|")[0].trim().split(/[ :(]/)[0];
        if (name && !installed(name) && !fetched.has(name)) want.push(name);
      }
    }
    if (round === 1) want.push(...EXTRA);
    want = [...new Set(want)].filter((p) => !fetched.has(p) && !installed(p));
    console.log(`round ${round}: ${libs.length} libs missing; fetching ${want.length} packages${unknown.length ? `; unmapped: ${unknown.join(" ")}` : ""}`);
    if (!want.length) break;
    for (const p of want) {
      try {
        execFileSync("apt-get", ["download", p], { cwd: debs, stdio: "ignore" });
      } catch {
        console.log(`  skip ${p}`);
      }
      fetched.add(p);
    }
    for (const f of readdirSync(debs)) execFileSync("dpkg", ["-x", join(debs, f), DEPS]);
  }
  const left = missingLibs();
  console.log(left.length ? `still missing: ${left.join(" ")}` : `webkit deps complete: ${DEPS}`);
  process.exit(left.length ? 1 : 0);
}
