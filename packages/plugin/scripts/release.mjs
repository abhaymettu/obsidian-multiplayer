// Day-1 release assets: dist/plugin-release/{main.js, manifest.json, styles.css} flat (GitHub release assets for
// BRAT and the community plugin store, curl / PowerShell installers) plus <id>-<v>.zip holding the
// same three files under <id>/ (drop into <vault>/.obsidian/plugins). BRAT and the store read
// manifest.json and versions.json from the repo root, so the root copies must match this package's.
// Run after `pnpm --filter obsidian-multiplayer build`. Exit 1 on any failed check.
import { readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { crc32, gzipSync } from "node:zlib";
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
check(manifest.isDesktopOnly === true, "isDesktopOnly true (stays until a physical phone run passes RSS and IME checks)");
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
const entries = [];
for (const f of FILES) {
  const buf = readFileSync(join(pkgDir, f));
  writeFileSync(join(out, f), buf);
  entries.push({ name: `${manifest.id}/${f}`, buf });
  console.log(`size ${f.padEnd(14)} ${String(buf.length).padStart(9)} B  gzip ${String(gzipSync(buf).length).padStart(8)} B`);
}
const zipName = `${manifest.id}-${manifest.version}.zip`;
writeFileSync(join(out, zipName), storeZip(entries));
console.log(`size ${zipName.padEnd(14)} ${String(statSync(join(out, zipName)).size).padStart(9)} B`);
console.log(`out  ${out}`);
if (fail.length) {
  console.log(`\n${fail.length} check(s) failed`);
  process.exit(1);
}

/** Minimal stored (uncompressed) zip: every unzip, Finder and Explorer opens it. */
function storeZip(files) {
  const parts = [];
  const central = [];
  let off = 0;
  for (const { name, buf } of files) {
    const n = Buffer.from(name, "utf8");
    const crc = crc32(buf) >>> 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(buf.length, 18);
    h.writeUInt32LE(buf.length, 22); h.writeUInt16LE(n.length, 26); h.writeUInt16LE(0, 28);
    parts.push(h, n, buf);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10); c.writeUInt16LE(0, 12); c.writeUInt16LE(0x21, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(buf.length, 20); c.writeUInt32LE(buf.length, 24); c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(off, 42);
    central.push(c, n);
    off += 30 + n.length + buf.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
