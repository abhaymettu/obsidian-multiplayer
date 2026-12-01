// Runs one AKILL-07 depth arm in its own process (own Loro WASM instance): the noDepthCap null arm can kill the
// instance ("memory access out of bounds"), which must not poison the test process. Prints one JSON line.
import "../../harness/ts-hooks.mjs";
const { depthPoison } = await import("./akill-07.ts");
const m = JSON.parse(process.argv[2] ?? "{}");
try { console.log("RESULT " + JSON.stringify(depthPoison(m))); } catch (e) { console.log("RESULT " + JSON.stringify({ crashed: String(e).slice(0, 200) })); }
