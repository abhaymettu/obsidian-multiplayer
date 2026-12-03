#!/usr/bin/env node
// Checks the READMEs that GitHub, community.obsidian.md and Obsidian's in-app plugin viewer render.
//
//   node scripts/check-readme.mjs [file.md ...]      (default: README.md packages/plugin/README.md)
//
// Rules, each from how those three surfaces render a README:
// - Images use https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/<path>. The in-app viewer
//   and the community site rewrite relative paths against the repo root, so a raw URL is the one form that
//   resolves the same everywhere, from any README in the tree. <path> exists on disk.
// - Each image is at most 2 MB and docs/assets/ holds at most 5 MB in all.
// - No raw HTML outside code: the community site drops it.
// - No em dash, no placeholder link or TODO marker.
// - Relative links resolve to a file on disk; #anchors resolve to a heading (GitHub slug rules).
// - Links from docs/**/*.md into a checked README's #anchors resolve too.
// - The Obsidian network-use disclosure stays: relay URL, what the relay sees, account and telemetry, local storage.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const RAW = "https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/";
const MAX_IMAGE = 2 * 1024 * 1024;
const MAX_ASSETS = 5 * 1024 * 1024;
const REQUIRED = [
  [/https:\/\/mp-relay\.abhaymettu\.com/, "default relay URL"],
  [/ciphertext, room ids and timing/, "what the relay sees"],
  [/no account or payment and sends no telemetry/, "account, payment and telemetry line"],
  [/`data\.json`/, "data.json contents"],
  [/IndexedDB `obmp-<vault id>`/, "IndexedDB store"],
  [/SELF-HOST\.md/, "self-hosted relay link"],
];

const files = process.argv.slice(2).length ? process.argv.slice(2) : ["README.md", "packages/plugin/README.md"];
const errors = [];
const fail = (file, line, msg) => errors.push(`${path.relative(ROOT, file) || file}:${line}: ${msg}`);

// Prose lines with fenced code blocks blanked and inline code spans removed.
function proseLines(text) {
  let fence = false;
  return text.split("\n").map((l) => {
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return ""; }
    return fence ? "" : l.replace(/`[^`]*`/g, "");
  });
}

// GitHub heading slugs: lowercase, drop punctuation except - and _, spaces to -, dedupe with -1, -2.
function slugs(lines) {
  const seen = new Map(), out = new Set();
  for (const l of lines) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(l);
    if (!m) continue;
    let s = m[1].replace(/\*\*|__|\*|_(?=\s)|\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase().trim()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    out.add(n ? `${s}-${n}` : s);
  }
  return out;
}

function headingsOf(file) {
  // Slugs come from the raw text so inline code inside a heading still counts.
  const text = fs.readFileSync(file, "utf8");
  let fence = false;
  const lines = text.split("\n").map((l) => { if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return ""; } return fence ? "" : l; });
  return slugs(lines.map((l) => l.replace(/`/g, "")));
}

const links = (line) => [...line.matchAll(/(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)]
  .map((m) => ({ image: m[1] === "!", text: m[2], url: m[3] }));

function checkLocalLink(file, n, url) {
  const [p, anchor] = url.split("#");
  const target = p ? path.resolve(path.dirname(file), decodeURIComponent(p)) : file;
  if (!fs.existsSync(target)) return fail(file, n, `dead link: ${url}`);
  if (anchor !== undefined && /\.md$/i.test(target) && !headingsOf(target).has(anchor.toLowerCase()))
    fail(file, n, `no heading for #${anchor} in ${path.relative(ROOT, target)}`);
}

for (const rel of files) {
  const file = path.resolve(rel);
  if (!fs.existsSync(file)) { fail(file, 0, "file not found"); continue; }
  const text = fs.readFileSync(file, "utf8");
  const raw = text.split("\n");
  const prose = proseLines(text);

  raw.forEach((l, i) => { if (l.includes("—")) fail(file, i + 1, "em dash"); });

  prose.forEach((l, i) => {
    const n = i + 1;
    if (/<\/?(img|picture|source|p|div|br|details|summary|table|a|span|sup|sub|center|video)\b[^>]*>/i.test(l))
      fail(file, n, "raw HTML (community.obsidian.md drops it)");
    if (/\b(TODO|TBD|FIXME|XXX)\b|lorem ipsum/i.test(l)) fail(file, n, "placeholder text");
    for (const { image, url } of links(l)) {
      if (url === "#" || /^(TODO|https?:\/\/(www\.)?example\.(com|org))/i.test(url)) { fail(file, n, `placeholder link: ${url}`); continue; }
      if (image) {
        if (!url.startsWith(RAW)) { fail(file, n, `image must use ${RAW}<path>: ${url}`); continue; }
        const asset = path.join(ROOT, url.slice(RAW.length).split(/[?#]/)[0]);
        if (!fs.existsSync(asset)) { fail(file, n, `image not on disk: ${path.relative(ROOT, asset)}`); continue; }
        const size = fs.statSync(asset).size;
        if (size > MAX_IMAGE) fail(file, n, `image over 2 MB: ${path.relative(ROOT, asset)} is ${size} bytes`);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(url)) continue; // external link
      checkLocalLink(file, n, url);
    }
  });

  const flat = text.replace(/\s+/g, " ");
  for (const [re, what] of REQUIRED) if (!re.test(flat)) fail(file, 0, `network disclosure missing: ${what}`);
}

// docs/**/*.md links into a checked README's anchors
const checked = new Set(files.map((f) => path.resolve(f)));
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".md") ? [path.join(d, e.name)] : []);
if (fs.existsSync(path.join(ROOT, "docs"))) {
  for (const doc of walk(path.join(ROOT, "docs"))) {
    proseLines(fs.readFileSync(doc, "utf8")).forEach((l, i) => {
      for (const { url } of links(l)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(url) || !url.includes("#")) continue;
        const target = path.resolve(path.dirname(doc), url.split("#")[0]);
        if (checked.has(target)) checkLocalLink(doc, i + 1, url);
      }
    });
  }
}

const assets = path.join(ROOT, "docs/assets");
if (fs.existsSync(assets)) {
  const total = fs.readdirSync(assets).reduce((a, f) => a + fs.statSync(path.join(assets, f)).size, 0);
  if (total > MAX_ASSETS) fail(assets, 0, `docs/assets is ${total} bytes, over 5 MB`);
}

if (errors.length) {
  console.error(errors.join("\n"));
  console.error(`check-readme: ${errors.length} problem(s)`);
  process.exit(1);
}
console.log(`check-readme: ${files.join(", ")} ok`);
