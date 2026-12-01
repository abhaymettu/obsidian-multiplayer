// Body of the engine Worker (SPEC 4.3): every LoroDoc lives here, the UI thread keeps only CM6 views and ports.
// Bundled on its own by esbuild.config.mjs and carried in main.js as text (Obsidian loads one file).
import { serveEngine } from "@obsidian-mp/core/worker";

// Core's ProposalInfo.base carries Loro peers as bigint (engine.ts proposalList) where Frontiers says a decimal
// string; the host's snapshot dedupe runs JSON.stringify, which throws on bigint and stops the snapshot poll at the
// first pending proposal. Serialize bigint as its decimal string in this worker realm only (core ask in RESULT).
(BigInt.prototype as unknown as { toJSON(): string }).toJSON = function (this: bigint) {
  return this.toString();
};

const scope = self as unknown as { postMessage(m: unknown): void; addEventListener(t: "message", f: (e: MessageEvent) => void): void };
serveEngine({ post: (m) => scope.postMessage(m), onMessage: (cb) => scope.addEventListener("message", (e) => cb(e.data)) });
