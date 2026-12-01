// AINV-01 (1) path rules, applied by agent-peer to every path before any port call:
// NFC, no "..", no leading "/", no NUL, no drive letter, no backslash, no empty or "." component, components <= 255 bytes.
import { err } from "../errors.js";

const te = new TextEncoder();
export function validateRelPath(p: string, o?: { allowRoot?: boolean }): string {
  if (typeof p !== "string") throw err("PATH_TRAVERSAL", "path must be a string");
  const n = p.normalize("NFC").replace(/\/+$/, "");
  if (n === "" || n === ".") { if (o?.allowRoot) return ""; throw err("PATH_TRAVERSAL", "empty path"); }
  if (n.includes("\0")) throw err("PATH_TRAVERSAL", "NUL in path");
  if (n.includes("\\")) throw err("PATH_TRAVERSAL", "backslash in path");
  if (n.startsWith("/")) throw err("PATH_TRAVERSAL", "absolute path");
  if (/^[A-Za-z]:/.test(n)) throw err("PATH_TRAVERSAL", "drive letter in path");
  for (const c of n.split("/")) {
    if (c === "" || c === "." || c === "..") throw err("PATH_TRAVERSAL", `bad path component in ${JSON.stringify(n)}`);
    if (te.encode(c).length > 255) throw err("PATH_TRAVERSAL", "path component over 255 bytes");
  }
  return n;
}
/** Canonical match key: NFC then simple case fold (AR2 matching rule). */
export const foldPath = (p: string) => p.normalize("NFC").toLowerCase();
