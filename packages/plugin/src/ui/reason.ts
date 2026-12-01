import type { ShareState } from "../api";

/** C17 (SECURITY.md Ordering): a paused share stays off the disk until the person chooses Rejoin, which drops the
 *  relay state, keeps every note and unsent edit, re-authenticates and mounts the folder again. */
export function reasonActions(ctrl: { handle(room: string): { state: ShareState; rejoin(): Promise<void> } | undefined }, room: string): Array<{ label: string; run: () => Promise<void> }> {
  const h = ctrl.handle(room);
  return h && h.state === "detached" ? [{ label: "Rejoin", run: () => h.rejoin() }] : [];
}
