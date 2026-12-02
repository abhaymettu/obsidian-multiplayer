// Process entry: wire main() to the real stdio and environment, with stdout/stderr redaction installed.
import { main } from "./main.js";
import { obmpHome } from "../keystore.js";

export async function run(argv = process.argv.slice(2)): Promise<number> {
  const code = await main(argv, {
    stdout: (s) => { process.stdout.write(s); },
    stderr: (s) => { process.stderr.write(s); },
    stdin: async () => { let s = ""; process.stdin.setEncoding("utf8"); for await (const c of process.stdin) s += c; return s; },
    stdinStream: process.stdin,
    env: process.env, cwd: process.cwd(),
  }, {
    installStdio: true,
    async backendFor(alias, key, o = {}) {
      const { openObre } = await import("../node/open.js");   // loads the core engine only when a relay is used
      return (await openObre({ alias, key, home: obmpHome(process.env), slug: o.slug ?? "agent", relay: o.relay, dir: o.dir, onKey: o.onKey })).backend;
    },
  });
  // a one-shot command is done once main returns: flush stdio, then the bin exits even if an engine timer or socket
  // still holds the event loop
  await Promise.all([process.stdout, process.stderr].map((w) => new Promise<void>((r) => w.write("", () => r()))));
  return code;
}
