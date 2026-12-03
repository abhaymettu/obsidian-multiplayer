// Share roots as the plugin records them. Pure, so the plugin tests run it.
// C5: a note share joined through the Join dialog is mounted under a folder; at first sync the engine learns it is a
// note and moves its path to <folder>/<name>.md. The share records follow that path.
export interface RootRec { room_id_b64u: string; root_path: string }

/** P0-3: the recorded root that `candidate` equals, lies inside or contains, or null when it overlaps none */
export function rootConflict(recs: RootRec[], candidate: string): string | null {
  const c = candidate.replace(/\/+$/, "");
  return recs.find((r) => c === r.root_path || c.startsWith(r.root_path + "/") || r.root_path.startsWith(c + "/"))?.root_path ?? null;
}

/** P0-3: the Join dialog's default folder, the first of "Shared", "Shared 2", "Shared 3", ... that overlaps no share
 *  root and that the vault does not hold yet */
export function freeFolder(recs: RootRec[], taken: (path: string) => boolean): string {
  for (let i = 1; ; i++) { const f = i === 1 ? "Shared" : `Shared ${i}`; if (!rootConflict(recs, f) && !taken(f)) return f; }
}

/** P0-1, P0-2: the records after `oldPath` was renamed to `newPath` in the vault: a root that is `oldPath` or lies
 *  under it moves with it. Null when no record changed. */
export function followRename<R extends RootRec>(recs: R[], oldPath: string, newPath: string): R[] | null {
  let changed = false;
  const out = recs.map((r) => {
    if (r.root_path !== oldPath && !r.root_path.startsWith(oldPath + "/")) return r;
    changed = true; return { ...r, root_path: newPath + r.root_path.slice(oldPath.length) };
  });
  return changed ? out : null;
}

/** the records with each folder-mounted note share moved to its note path, or null when none changed */
export function reconcileRoots<R extends RootRec>(recs: R[], rootOf: (room: string) => string | undefined): R[] | null {
  let changed = false;
  const out = recs.map((r) => {
    const root = rootOf(r.room_id_b64u);
    if (!root || root === r.root_path || /\.(md|canvas|base)$/i.test(r.root_path) || !/\.(md|canvas|base)$/i.test(root)) return r;
    const rest = root.startsWith(r.root_path + "/") ? root.slice(r.root_path.length + 1) : "";
    if (!rest || rest.includes("/")) return r;
    changed = true;
    return { ...r, root_path: root };
  });
  return changed ? out : null;
}
