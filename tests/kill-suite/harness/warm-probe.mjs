// Entry of the warm-up probe isolate: the .ts resolve hook first, then the probe body.
import "./ts-hooks.mjs";
await import("./warm-probe-main.ts");
