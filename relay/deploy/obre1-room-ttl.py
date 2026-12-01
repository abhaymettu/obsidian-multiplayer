#!/usr/bin/env python3
"""obre1-room-ttl: delete demo-relay rooms idle longer than --days, after a backup.

Run with the relay stopped (obre1-room-ttl.service stops it and starts it again), so no room actor holds a
room while its rows go. A room's last activity is the newest of: created_ms, its log ts_ms, blob
created_ms, checkpoint verified_ms, and the mtime of any file under ckpt/<hex> or blobs/<hex>.
Also takes the relay's nightly backup (backups/relay-<ts>.db, 0600, newest 7 kept): the relay's own
24 h backup loop restarts with the process and has not run on hearth.
Prints counts only, never room ids.
"""
import argparse, os, shutil, sqlite3, sys, time

TABLES = ("log", "op_ids", "revoked", "checkpoints", "attests", "caps", "stamps", "blobs", "rooms")


def newest_mtime_ms(path):
    best = 0
    if not os.path.isdir(path):
        return 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                best = max(best, int(os.stat(os.path.join(root, f)).st_mtime * 1000))
            except OSError:
                pass
    return best


def dir_bytes(path):
    n = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                n += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return n


def backup(data, keep):
    d = os.path.join(data, "backups")
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    dst_path = os.path.join(d, "relay-%d.db" % int(time.time()))
    src = sqlite3.connect("file:%s?mode=ro" % os.path.join(data, "relay.db"), uri=True)
    old = os.umask(0o077)
    try:
        dst = sqlite3.connect(dst_path)
        src.backup(dst)
        dst.close()
    finally:
        os.umask(old)
        src.close()
    os.chmod(dst_path, 0o600)
    allb = sorted(f for f in os.listdir(d) if f.endswith(".db"))
    while len(allb) > keep:
        os.remove(os.path.join(d, allb.pop(0)))
    return dst_path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.expanduser("~/.local/state/obre1-relay"))
    ap.add_argument("--days", type=float, default=14.0)
    ap.add_argument("--keep-backups", type=int, default=7)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-backup", action="store_true")
    ap.add_argument("--now-ms", type=int, default=None, help="test clock")
    a = ap.parse_args()
    dbp = os.path.join(a.data, "relay.db")
    if not os.path.exists(dbp):
        print("obre1-room-ttl: no relay.db at data dir", file=sys.stderr)
        return 1
    if not a.dry_run and not a.no_backup:
        backup(a.data, a.keep_backups)
    now = a.now_ms if a.now_ms is not None else int(time.time() * 1000)
    cutoff = now - int(a.days * 86400 * 1000)
    c = sqlite3.connect(dbp, timeout=30)
    rooms = [r[0] for r in c.execute("SELECT room_id FROM rooms")]
    gone, freed = [], 0
    for rid in rooms:
        hx = rid.hex()
        last = max(
            c.execute("SELECT created_ms FROM rooms WHERE room_id=?", (rid,)).fetchone()[0] or 0,
            c.execute("SELECT COALESCE(MAX(ts_ms),0) FROM log WHERE room_id=?", (rid,)).fetchone()[0],
            c.execute("SELECT COALESCE(MAX(created_ms),0) FROM blobs WHERE room_id=?", (rid,)).fetchone()[0],
            c.execute("SELECT COALESCE(MAX(verified_ms),0) FROM checkpoints WHERE room_id=?", (rid,)).fetchone()[0],
            newest_mtime_ms(os.path.join(a.data, "ckpt", hx)),
            newest_mtime_ms(os.path.join(a.data, "blobs", hx)),
        )
        if last < cutoff:
            gone.append(rid)
            freed += dir_bytes(os.path.join(a.data, "ckpt", hx)) + dir_bytes(os.path.join(a.data, "blobs", hx))
    if a.dry_run:
        print("obre1-room-ttl: dry-run rooms=%d idle_over_%gd=%d file_bytes=%d" % (len(rooms), a.days, len(gone), freed))
        return 0
    with c:
        for rid in gone:
            for t in TABLES:
                c.execute("DELETE FROM %s WHERE room_id=?" % t, (rid,))
    for rid in gone:
        for kind in ("ckpt", "blobs"):
            shutil.rmtree(os.path.join(a.data, kind, rid.hex()), ignore_errors=True)
    if gone:
        c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        c.execute("VACUUM")
    c.close()
    print("obre1-room-ttl: rooms=%d deleted=%d file_bytes_freed=%d" % (len(rooms), len(gone), freed))
    return 0


if __name__ == "__main__":
    sys.exit(main())
