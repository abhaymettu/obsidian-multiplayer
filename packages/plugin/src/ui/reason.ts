import type { ShareState } from "../api";
import { COPY } from "../shared/copy";

interface RoomAlert { code: string; roomIdB64u: string }
const FALLBACK = "This share stopped syncing to protect your notes.";
/** a detach Rejoin cannot undo: the same cap re-authenticates and meets the same refusal */
const FINAL = new Set(["REVOKED", "KEY_REJECTED", "ROOM_NOT_FOUND", "UNSUPPORTED_VERSION"]);
const lastAlert = (alerts: readonly RoomAlert[] | undefined, room: string) => [...(alerts ?? [])].reverse().find((a) => a.roomIdB64u === room && (FINAL.has(a.code) || a.code in COPY || a.code.startsWith("ERR_RELAY")));

/** C17 (SECURITY.md Ordering): a paused share stays off the disk until the person chooses Rejoin, which drops the
 *  relay state, keeps every note and unsent edit, re-authenticates and mounts the folder again. P0-4: Rejoin is
 *  offered only when it can succeed, so never after REVOKED, KEY_REJECTED, a deleted room or an unsupported relay version. */
export function reasonActions(ctrl: { handle(room: string): { state: ShareState; rejoin(): Promise<void> } | undefined; alerts?: readonly RoomAlert[] }, room: string): Array<{ label: string; run: () => Promise<void> }> {
  const h = ctrl.handle(room), a = lastAlert(ctrl.alerts, room);
  if (!h || h.state !== "detached") return [];
  return a && FINAL.has(a.code) ? [] : [{ label: "Rejoin", run: () => h.rejoin() }];
}

/** The Paused modal's one line: the copy table's words for the room's last alert, never a raw detail */
export function reasonLine(alerts: readonly RoomAlert[], room: string): string {
  const a = lastAlert(alerts, room); return a && a.code in COPY ? COPY[a.code as keyof typeof COPY] : FALLBACK;
}
