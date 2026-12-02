// C5: a note share joined through the Join dialog is mounted under a folder; at first sync the engine learns it is a
// note and moves its path to <folder>/<name>.md. The share records follow that path. Pure, so the plugin tests run it.
export interface RootRec { room_id_b64u: string; root_path: string }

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
