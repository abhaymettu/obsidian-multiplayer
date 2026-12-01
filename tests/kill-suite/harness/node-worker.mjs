// Entry of a real node:worker_threads engine Worker. The resolve hook goes in first, so the .ts sources load under
// plain Node (type stripping is Node's own); then the Worker body.
import "./ts-hooks.mjs";
await import("./node-worker-main.ts");
