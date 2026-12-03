// Release assets: dist/plugin-release/{main.js, manifest.json, styles.css}, the only files Obsidian downloads
// (community directory, BRAT, curl / PowerShell installers). BRAT and the store read manifest.json and
// versions.json from the repo root, so the root copies must match this package's.
// Run after `pnpm build`. Exit 1 on any failed check. .github/workflows/release.yml runs it on a tag push.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

const pkgDir = new URL("..", import.meta.url).pathname;
const root = join(pkgDir, "../..");
const out = join(root, "dist/plugin-release");
const FILES = ["main.js", "manifest.json", "styles.css"];
const fail = [];
const check = (ok, msg) => (ok ? console.log(`ok   ${msg}`) : (fail.push(msg), console.log(`FAIL ${msg}`)));

const manifest = JSON.parse(readFileSync(join(pkgDir, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
check(/^[a-z-]+$/.test(manifest.id) && !/obsidian/.test(manifest.id) && !/plugin$/.test(manifest.id), `manifest id ${manifest.id} (directory: lowercase and hyphens, no "obsidian", not ending in "plugin")`);
check(!/obsidian/i.test(manifest.name), `manifest name "${manifest.name}" (store: no "Obsidian" in the name)`);
check(manifest.version === pkg.version, `manifest version ${manifest.version} = package ${pkg.version}`);
check(/^\d+\.\d+\.\d+$/.test(manifest.version) && /^\d+\.\d+\.\d+$/.test(manifest.minAppVersion), "plain x.y.z version and minAppVersion");
check(manifest.isDesktopOnly === false, "isDesktopOnly false (desktop and mobile since 0.2.4; the Web Guest passes phone-sized WebKit and Chromium runs)");
check(manifest.description.length <= 250 && !manifest.description.includes("—"), "description <= 250 chars, no em dash");

const main = readFileSync(join(pkgDir, "main.js"), "utf8");
check(!/sourceMappingURL/.test(main), "main.js carries no source map");
check(/require\("obsidian"\)/.test(main), "main.js keeps obsidian external");
check(!/\bnode_modules\//.test(main.slice(0, 2000)), "main.js head has no dev paths");
const css = readFileSync(join(pkgDir, "styles.css"), "utf8");
check(css.length > 1000 && !/@import|url\(\s*["']?https?:/i.test(css), "styles.css has no @import or remote url()");
check(!/animation:[^;]*infinite/.test(css), "styles.css has no infinite (pulsing) animation");

const rootManifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
check(JSON.stringify(rootManifest) === JSON.stringify(manifest), "repo-root manifest.json matches packages/plugin/manifest.json");
const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8"));
check(versions[manifest.version] === manifest.minAppVersion, `versions.json ${manifest.version} -> ${manifest.minAppVersion}`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of FILES) {
  const buf = readFileSync(join(pkgDir, f));
  writeFileSync(join(out, f), buf);
  console.log(`size ${f.padEnd(14)} ${String(buf.length).padStart(9)} B  gzip ${String(gzipSync(buf).length).padStart(8)} B`);
}
console.log(`out  ${out}`);
if (fail.length) {
  console.log(`\n${fail.length} check(s) failed`);
  process.exit(1);
}
