// Adds Subresource Integrity (sha384) to every script and stylesheet in dist/index.html (SPEC 9).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dist = join(import.meta.dirname, "..", "dist");
let html = readFileSync(join(dist, "index.html"), "utf8");
const sri = (p) => "sha384-" + createHash("sha384").update(readFileSync(join(dist, p))).digest("base64");
html = html.replace(/<script([^>]*?)\ssrc="(\/[^"]+)"([^>]*)><\/script>/g, (m, a, src, b) => {
  if (/integrity=/.test(m)) return m;
  const attrs = (a + b).replace(/\s*crossorigin(="[^"]*")?/g, "");
  return `<script${attrs} src="${src}" integrity="${sri(src)}" crossorigin="anonymous"></script>`;
});
html = html.replace(/<link([^>]*?)\shref="(\/[^"]+\.css)"([^>]*)>/g, (m, a, href, b) => {
  if (/integrity=/.test(m)) return m;
  const attrs = (a + b).replace(/\s*crossorigin(="[^"]*")?/g, "");
  return `<link${attrs} href="${href}" integrity="${sri(href)}" crossorigin="anonymous">`;
});
if (/<script(?![^>]*\ssrc=)[^>]*>/.test(html)) throw new Error("inline script in dist/index.html breaks CSP script-src 'self'");
writeFileSync(join(dist, "index.html"), html);
console.log("SRI added:", (html.match(/integrity=/g) || []).length, "resources");
