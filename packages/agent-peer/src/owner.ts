// Process model (UNIFIED-SPEC 4.3): one owner process per (room, cap); its socket path is keyed by a hash so a long
// $OBMP_HOME never overflows the unix socket limit (104 bytes on macOS, 108 on Linux). T8.
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

export const SUN_PATH_MAX = 103;   // macOS sun_path is 104 bytes including the NUL
export function ownerKey(roomId: string, capId: string): string {
  return createHash("sha256").update(`obmp-owner-v1\0${roomId}\0${capId}`).digest("hex").slice(0, 24);
}
export function ownerSocketPath(home: string, roomId: string, capId: string, uid = typeof process.getuid === "function" ? process.getuid() : 0): string {
  const k = ownerKey(roomId, capId);
  const p = path.join(home, "run", `${k}.sock`);
  if (Buffer.byteLength(p) <= SUN_PATH_MAX) return p;
  // fallbacks: the temp folder (TMPDIR can be long too), then /tmp, then a shorter key in /tmp
  for (const c of [path.join(os.tmpdir(), `obmp-${uid}`, `${k}.sock`), path.join("/tmp", `obmp-${uid}`, `${k}.sock`)]) if (Buffer.byteLength(c) <= SUN_PATH_MAX) return c;
  return path.join("/tmp", `o${uid}`, `${k.slice(0, 16)}.s`);
}
