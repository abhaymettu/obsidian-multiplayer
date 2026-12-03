// Safe defaults for a real vault (launch bar 4): app and history folders and secret-looking files never reach an
// agent. obmp-agent hides them from list, grep and watch, refuses them on read and write (PROTECTED_PATH) and never
// syncs them up from a mount folder; the plugin never puts them into a share, since every agent holds the room key.
// Any path segment counts, so `sub/.git/config` and `notes/.env.local` are covered too.
import appDirs from "./app-dirs.json" with { type: "json" };

/** Obsidian's default config folder name (app-dirs.json). A vault can rename it (Vault#configDir); agents never see
 * the owner's setting, so the protected-path contract and the default ignores use this default. */
export const CONFIG_DIR = appDirs.defaultConfigDir;

// Built by a pure call so bundles that never read the list (plugin, engine worker) drop it: a template literal at
// top level counts as a side effect to esbuild.
const ignores = (configDir: string) => [
  `${configDir}/`, ".git/", ".trash/", ".ssh/", ".aws/", ".gnupg/", ".env*", "*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx",
  "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", ".npmrc", ".netrc", "_netrc", ".pgpass", ".git-credentials",
  "credentials", "credentials.json",
] as const;
export const DEFAULT_IGNORES = /* @__PURE__ */ ignores(CONFIG_DIR);

const HIDDEN_DIRS = new Set([CONFIG_DIR, ".git", ".trash", ".ssh", ".aws", ".gnupg"]);
const SECRET_NAMES = new Set([".npmrc", ".netrc", "_netrc", ".pgpass", ".git-credentials", "credentials", "credentials.json"]);
const SECRET_EXTS = [".pem", ".key", ".p12", ".pfx", ".kdbx"];
// id_rsa*, id_dsa*, id_ecdsa*, id_ed25519*: suffixed keys (id_ed25519_work) and backups too (C38)
const SSH_KEY = /^id_(rsa|dsa|ecdsa|ed25519)/;

export function ignoredByDefault(rel: string): boolean {
  const segs = rel.normalize("NFC").split("/");
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i].toLowerCase();
    if (HIDDEN_DIRS.has(s)) return true;
    if (i === segs.length - 1) {
      if (s.startsWith(".env") || SECRET_NAMES.has(s) || SSH_KEY.test(s) || SECRET_EXTS.some((x) => s.endsWith(x))) return true;
    }
  }
  return false;
}

/**
 * P0-8 (CARBON-SYSTEMS-CRITIQUE row 14): names that editors, sync tools and the OS leave next to a note for a moment
 * or by accident: vim backup, swap and probe files, Emacs locks, JetBrains safe-write temps, Syncthing and Dropbox
 * conflict copies, iCloud placeholders, Finder metadata. The disk peer never shares one and never reads a rename onto
 * one as a move (a safe-write save renames the note away and writes it back).
 */
const ARTIFACT = /~$|\.sw[a-p]$|^\.#|^4913$|___jb_(tmp|old)___$|\.sync-conflict-|\(Conflicted copy|^\..+\.icloud$|^\.DS_Store$/;
export function artifactName(rel: string): boolean {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return ARTIFACT.test(name);
}
