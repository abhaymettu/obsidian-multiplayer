// Bundle budget: the guest's JS and CSS, measured with gzip -9 (the tool the baseline was taken with), stay within the 0.2.3 baseline plus 40 KB for the editor layer.
import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const BASELINE_GZ = 2_362_051 + 3_353;   // 0.2.4 base bfa5974: index js + style css
const BUDGET_GZ = 40 * 1024;
const dir = join(import.meta.dirname, "..", "dist", "assets");
let total = 0;
for (const f of readdirSync(dir)) if (/\.(js|css)$/.test(f)) total += execFileSync("gzip", ["-9c", join(dir, f)], { maxBuffer: 64 << 20 }).length;
const delta = total - BASELINE_GZ;
console.log(`guest gz ${total} B, delta ${delta >= 0 ? "+" : ""}${delta} B of ${BUDGET_GZ} B budget`);
if (delta > BUDGET_GZ) process.exit(1);
