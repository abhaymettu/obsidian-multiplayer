// Key storage and argv rules (UNIFIED-SPEC 4.2): keys never on argv (exit 11), stored at
// $OBMP_HOME/agents/<alias>.key with mode 0600 inside a 0700 dir (else exit 3). `--from-file` and `OBMP_KEY_FILE`
// keep the key out of /proc/<pid>/environ; `OBMP_KEY` is visible there by design.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { err } from "./errors.js";
import type { Mutants } from "./mutants.js";

export const obmpHome = (env: NodeJS.ProcessEnv = process.env) => env.OBMP_HOME || path.join(env.HOME || os.homedir(), ".obmp");
const ALIAS = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SECRET_ARG = /(?:#|%23)(?:v1|i1|p1)\.|^(?:v1|i1|p1)\.[A-Za-z0-9_-]{40,}|(?:^|[^a-z0-9])(?:v1|i1|p1)\.[A-Za-z0-9_-]{100,}/;

/** S1: the first thing main() runs. Any argv element that carries key material is refused before anything else. */
export function argvGuard(argv: string[], mutant: Mutants = {}) {
  if (mutant.allowArgvSecret) return;
  for (const a of argv) {
    if (/^--key(=|$)/.test(a) || SECRET_ARG.test(a)) throw err("ARGV_SECRET", "a key on the command line is refused: use --stdin, --from-file or OBMP_KEY_FILE");
  }
}

export function checkAlias(alias: string) { if (!ALIAS.test(alias)) throw err("USAGE", `bad alias ${JSON.stringify(alias)}: [a-z0-9][a-z0-9_-]{0,63}`); }
export const keyPath = (home: string, alias: string) => path.join(home, "agents", `${alias}.key`);

export function ensureHome(home: string) {
  fs.mkdirSync(path.join(home, "agents"), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(home, "agents"), 0o700);
}

export function storeKey(home: string, alias: string, keyText: string, overwrite = false) {
  checkAlias(alias);
  ensureHome(home);
  const p = keyPath(home, alias);
  if (fs.existsSync(p) && !overwrite) throw err("EXISTS", `alias ${alias} exists; remove it first`);
  const tmp = `${p}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.writeSync(fd, keyText.trim() + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
}

export function loadAliasKey(home: string, alias: string): string {
  checkAlias(alias);
  const p = keyPath(home, alias);
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { throw err("KEY_REJECTED", `no key stored for alias ${alias}`); }
  if (!st.isFile()) throw err("KEY_REJECTED", `key path is not a regular file: ${alias}`);
  if ((st.mode & 0o077) !== 0) throw err("KEY_FILE_MODE", `key file for ${alias} has mode ${(st.mode & 0o777).toString(8)}; chmod 600 it`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw err("KEY_FILE_MODE", `key file for ${alias} is owned by another user`);
  return fs.readFileSync(p, "utf8").trim();
}
export function loadKeyFile(p: string): string {
  try { return fs.readFileSync(p, "utf8").trim(); } catch { throw err("KEY_REJECTED", "cannot read the key file"); }
}
export function listAliases(home: string): string[] {
  try { return fs.readdirSync(path.join(home, "agents")).filter((f) => f.endsWith(".key")).map((f) => f.slice(0, -4)).sort(); } catch { return []; }
}
export function removeAlias(home: string, alias: string) {
  checkAlias(alias);
  const p = keyPath(home, alias);
  if (!fs.existsSync(p)) throw err("NOT_FOUND", `no alias ${alias}`);
  fs.rmSync(p);
  fs.rmSync(path.join(home, "replicas", alias), { recursive: true, force: true });
}
