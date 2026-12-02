// P0-5 (design-gate C29): what Obsidian Sync syncs, as the plugin reads it from Sync's settings. The engine holds it
// from creation (EngineOptions.syncScope) and on every change (Engine.setSyncScope), so a share applies dual-channel
// mode before its first disk scan and follows Sync being turned off or a folder being excluded.
export interface SyncScope {
  /** Sync is enabled with a remote vault connected */
  on: boolean;
  /** Sync's excluded folders (vault paths) */
  ignore: string[];
}
/** Sync covers `root` (a share root, vault path): on, and no excluded folder holds it. Per-type toggles never exclude
 *  Markdown, and every share holds Markdown, so they do not change the answer. */
export function scopeCovers(s: SyncScope | null | undefined, root: string): boolean {
  if (!s?.on) return false;
  const r = root.normalize("NFC");
  return !s.ignore.some((f0) => { const f = f0.normalize("NFC").replace(/\/+$/, ""); return f === "" ? false : r === f || r.startsWith(f + "/"); });
}
