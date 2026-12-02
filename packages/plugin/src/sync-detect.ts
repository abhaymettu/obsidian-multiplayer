// P0-5: dual-channel detection from Obsidian Sync's own settings (the .obmp-canary file never crossed: Sync skips
// dot-files). Sync covers a share when the core plugin is on, a remote vault is connected, and no excluded folder
// holds the share root. Sync's per-type toggles (images, audio, video, PDF, other) never exclude Markdown, and every
// share holds Markdown, so they do not change the answer: a covered share runs in dual mode. The controller hands the
// scope to the engine at creation and again whenever it changes (design-gate C29), so dual is set before the first
// scan and turns off with Sync.
import { scopeCovers, type SyncScope } from "../../core/src/sync-scope";
export type SyncInst = { vaultId?: string | null; ignoreFolders?: string[]; filter?: { ignoreFolders?: string[] } };
export type SyncPlugin = { enabled?: boolean; instance?: SyncInst } | null | undefined;

export function syncScope(sync: SyncPlugin): SyncScope {
  const on = !!sync?.enabled && !!sync.instance?.vaultId;   // core plugin on but no remote vault: Sync is not running
  return { on, ignore: on ? [...(sync!.instance!.ignoreFolders ?? sync!.instance!.filter?.ignoreFolders ?? [])] : [] };
}
export function syncCovers(sync: SyncPlugin, root: string): boolean { return scopeCovers(syncScope(sync), root); }
