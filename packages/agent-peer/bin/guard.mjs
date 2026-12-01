// S1 (UNIFIED-SPEC 4.2): a key on argv exits 11 before any module that can open a socket is loaded. Kept in sync with
// src/keystore.ts SECRET_ARG (the CLI checks again in main()).
const SECRET_ARG = /(?:#|%23)(?:v1|i1|p1)\.|^(?:v1|i1|p1)\.[A-Za-z0-9_-]{40,}|(?:^|[^a-z0-9])(?:v1|i1|p1)\.[A-Za-z0-9_-]{100,}/;
export function argvGuardOrExit(argv) {
  for (const a of argv) {
    if (/^--key(=|$)/.test(a) || SECRET_ARG.test(a)) {
      const json = argv.includes("--json");
      const msg = "a key on the command line is refused: use --stdin, --from-file or OBMP_KEY_FILE";
      process.stderr.write(json ? JSON.stringify({ error: { code: "ARGV_SECRET", exit: 11, message: msg } }) + "\n" : `obmp-agent: ARGV_SECRET: ${msg}\n`);
      process.exit(11);
    }
  }
}
