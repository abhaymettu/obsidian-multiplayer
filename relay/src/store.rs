//! SQLite WAL storage, schema exactly SPEC 5.18.

use crate::wire::SeqEntry;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS rooms(room_id BLOB PRIMARY KEY, admin_pub BLOB NOT NULL, cur_epoch INTEGER NOT NULL, head_seq INTEGER NOT NULL,
      head_hash BLOB NOT NULL, active_ckpt BLOB, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS log(room_id BLOB, seq INTEGER, epoch INTEGER, entry_type INTEGER, op_id BLOB, cap_id BLOB, chain_hash BLOB,
    ts_ms INTEGER, entry BLOB, PRIMARY KEY(room_id, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS op_ids(room_id BLOB, op_id BLOB, seq INTEGER, PRIMARY KEY(room_id, op_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS revoked(room_id BLOB, cap_id BLOB, at_seq INTEGER, PRIMARY KEY(room_id, cap_id));
CREATE TABLE IF NOT EXISTS checkpoints(room_id BLOB, ckpt_id BLOB, prev BLOB, epoch INTEGER, covers_seq INTEGER, header BLOB, sig BLOB,
            status INTEGER, verified_ms INTEGER, author_cap BLOB, PRIMARY KEY(room_id, ckpt_id));
CREATE TABLE IF NOT EXISTS attests(room_id BLOB, ckpt_id BLOB, cap_id BLOB, kind INTEGER /* 1 attest, 2 dispute */, PRIMARY KEY(room_id, ckpt_id, cap_id));
CREATE TABLE IF NOT EXISTS caps(room_id BLOB, cap_id BLOB, chain BLOB NOT NULL, first_seq INTEGER, PRIMARY KEY(room_id, cap_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS stamps(room_id BLOB, device_tag BLOB, file_tag BLOB, slot INTEGER, record BLOB, PRIMARY KEY(room_id, device_tag, file_tag, slot)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blobs(room_id BLOB, blob_id BLOB, size INTEGER, created_ms INTEGER, PRIMARY KEY(room_id, blob_id));
CREATE TABLE IF NOT EXISTS boxes(lookup BLOB PRIMARY KEY, room_id BLOB NOT NULL, body BLOB NOT NULL, created_ms INTEGER NOT NULL, claim_nonce BLOB, claimed_ms INTEGER) WITHOUT ROWID;
";

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let c = Connection::open(path)?;
    c.pragma_update(None, "journal_mode", "WAL")?;
    c.pragma_update(None, "synchronous", "FULL")?;
    c.busy_timeout(std::time::Duration::from_secs(10))?;
    c.execute_batch(SCHEMA)?;
    migrate(&c)?;
    Ok(c)
}

fn columns(c: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    let mut st = c.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = st.query_map([], |r| r.get::<_, String>(1))?;
    rows.collect()
}

/// Columns added after a table's first release (a live database made before them gains them; SQLite has no
/// ADD COLUMN IF NOT EXISTS): E-A2 `caps.is_agent`, `caps.sponsor`; P1-7 `boxes.claim_nonce`, `boxes.claimed_ms`.
fn migrate(c: &Connection) -> rusqlite::Result<()> {
    let have = columns(c, "caps")?;
    if !have.iter().any(|n| n == "is_agent") {
        c.execute_batch("ALTER TABLE caps ADD COLUMN is_agent INTEGER NOT NULL DEFAULT 0")?;
    }
    if !have.iter().any(|n| n == "sponsor") {
        c.execute_batch("ALTER TABLE caps ADD COLUMN sponsor BLOB")?;
    }
    let have = columns(c, "boxes")?;
    if !have.iter().any(|n| n == "claim_nonce") {
        c.execute_batch("ALTER TABLE boxes ADD COLUMN claim_nonce BLOB")?;
    }
    if !have.iter().any(|n| n == "claimed_ms") {
        c.execute_batch("ALTER TABLE boxes ADD COLUMN claimed_ms INTEGER")?;
    }
    Ok(())
}

/// A room actor's writer connection: WAL as `open`, page cache 256 KiB (one room's rows).
pub fn open_room(path: &Path) -> rusqlite::Result<Connection> {
    let c = open(path)?;
    c.pragma_update(None, "cache_size", -256i64)?;
    Ok(c)
}

/// A read-only connection for work done off the room actors (join syncs); page cache 1 MiB.
pub fn open_reader(path: &Path) -> rusqlite::Result<Connection> {
    let c = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    c.busy_timeout(std::time::Duration::from_secs(10))?;
    c.pragma_update(None, "cache_size", -1024i64)?;
    Ok(c)
}

/// Up to 512 entries with from < seq <= to, in order, at most `budget` bytes of entries (at least
/// one entry). `prev`: chain hash at `from`.
pub fn entries_chunk(c: &Connection, room_id: &[u8], from: u64, prev: [u8; 32], to: u64, budget: usize) -> rusqlite::Result<Vec<SeqEntry>> {
    let mut st = c.prepare_cached("SELECT seq, epoch, entry_type, chain_hash, ts_ms, entry FROM log WHERE room_id=?1 AND seq>?2 AND seq<=?3 ORDER BY seq LIMIT 512")?;
    let mut rows = st.query(params![room_id, from as i64, to as i64])?;
    let mut out = Vec::new();
    let (mut prev, mut bytes) = (prev, 0usize);
    while let Some(r) = rows.next()? {
        let (seq, epoch, et, ch, ts, entry) = row_entry(r)?;
        if !out.is_empty() && bytes + entry.len() > budget {
            break;
        }
        bytes += entry.len();
        out.push(SeqEntry { seq, prev_chain_hash: prev, chain_hash: ch, ts_ms: ts, entry_type: et, epoch, entry });
        prev = ch;
    }
    Ok(out)
}

/// Distinct op cap_ids with from < seq <= to (no entry bodies read).
pub fn cap_ids_between(c: &Connection, room_id: &[u8], from: u64, to: u64) -> rusqlite::Result<Vec<[u8; 16]>> {
    let mut st = c.prepare_cached("SELECT DISTINCT cap_id FROM log WHERE room_id=?1 AND seq>?2 AND seq<=?3 AND cap_id IS NOT NULL")?;
    let v = st.query_map(params![room_id, from as i64, to as i64], |r| r.get::<_, Vec<u8>>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(v.into_iter().map(arr).collect())
}

/// Stamp records after the key (device_tag, file_tag, slot), at most `n`, in key order.
pub fn stamps_after(c: &Connection, room_id: &[u8], after: Option<&([u8; 16], [u8; 16], u8)>, n: usize) -> rusqlite::Result<Vec<(([u8; 16], [u8; 16], u8), Vec<u8>)>> {
    let row = |r: &rusqlite::Row| -> rusqlite::Result<(([u8; 16], [u8; 16], u8), Vec<u8>)> { Ok(((arr(r.get(0)?), arr(r.get(1)?), r.get::<_, i64>(2)? as u8), r.get(3)?)) };
    match after {
        None => {
            let mut st = c.prepare_cached("SELECT device_tag, file_tag, slot, record FROM stamps WHERE room_id=?1 ORDER BY device_tag, file_tag, slot LIMIT ?2")?;
            let v = st.query_map(params![room_id, n as i64], row)?.collect();
            v
        }
        Some((d, f, s)) => {
            let mut st = c.prepare_cached(
                "SELECT device_tag, file_tag, slot, record FROM stamps WHERE room_id=?1 AND (device_tag, file_tag, slot) > (?2, ?3, ?4) ORDER BY device_tag, file_tag, slot LIMIT ?5",
            )?;
            let v = st.query_map(params![room_id, &d[..], &f[..], *s as i64, n as i64], row)?.collect();
            v
        }
    }
}

pub struct RoomRow {
    pub admin_pub: [u8; 32],
    pub cur_epoch: u32,
    pub head_seq: u64,
    pub head_hash: [u8; 32],
    pub active_ckpt: Option<[u8; 16]>,
}

fn arr<const N: usize>(v: Vec<u8>) -> [u8; N] {
    v.try_into().unwrap_or([0u8; N])
}

pub fn room(c: &Connection, room_id: &[u8]) -> rusqlite::Result<Option<RoomRow>> {
    c.query_row("SELECT admin_pub, cur_epoch, head_seq, head_hash, active_ckpt FROM rooms WHERE room_id=?1", [room_id], |r| {
        Ok(RoomRow {
            admin_pub: arr(r.get(0)?),
            cur_epoch: r.get::<_, i64>(1)? as u32,
            head_seq: r.get::<_, i64>(2)? as u64,
            head_hash: arr(r.get(3)?),
            active_ckpt: r.get::<_, Option<Vec<u8>>>(4)?.map(arr),
        })
    })
    .optional()
}

pub fn create_room(c: &Connection, room_id: &[u8], admin_pub: &[u8], now_ms: u64) -> rusqlite::Result<bool> {
    let n = c.execute(
        "INSERT OR IGNORE INTO rooms(room_id, admin_pub, cur_epoch, head_seq, head_hash, active_ckpt, created_ms) VALUES (?1, ?2, 0, 0, ?3, NULL, ?4)",
        params![room_id, admin_pub, &[0u8; 32][..], now_ms as i64],
    )?;
    Ok(n == 1)
}

fn row_entry(r: &rusqlite::Row) -> rusqlite::Result<(u64, u32, u8, [u8; 32], u64, Vec<u8>)> {
    Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u32, r.get::<_, i64>(2)? as u8, arr(r.get(3)?), r.get::<_, i64>(4)? as u64, r.get(5)?))
}

/// Entries with seq in (from, to], rebuilt with prev_chain_hash from the preceding row.
/// `prev_known`: the chain hash at `from` if the caller knows it (from a checkpoint header), else looked up.
pub fn entries_after(c: &Connection, room_id: &[u8], from: u64, prev_known: Option<[u8; 32]>) -> rusqlite::Result<Vec<SeqEntry>> {
    entries_between(c, room_id, from, prev_known, i64::MAX as u64)
}

/// Log entries with from < seq <= to, in order, each with its prev_chain_hash.
pub fn entries_between(c: &Connection, room_id: &[u8], from: u64, prev_known: Option<[u8; 32]>, to: u64) -> rusqlite::Result<Vec<SeqEntry>> {
    let mut prev = match prev_known {
        Some(h) => h,
        None => chain_at(c, room_id, from)?.unwrap_or([0u8; 32]),
    };
    let mut st = c.prepare_cached("SELECT seq, epoch, entry_type, chain_hash, ts_ms, entry FROM log WHERE room_id=?1 AND seq>?2 AND seq<=?3 ORDER BY seq")?;
    let rows = st.query_map(params![room_id, from as i64, to as i64], row_entry)?;
    let mut out = Vec::new();
    for r in rows {
        let (seq, epoch, et, ch, ts, entry) = r?;
        out.push(SeqEntry { seq, prev_chain_hash: prev, chain_hash: ch, ts_ms: ts, entry_type: et, epoch, entry });
        prev = ch;
    }
    Ok(out)
}

/// Every 0x50 entry with seq <= to (never pruned), with its stored prev hash rebuilt from the row before it when present.
pub fn epoch_entries_upto(c: &Connection, room_id: &[u8], to: u64) -> rusqlite::Result<Vec<SeqEntry>> {
    let mut st = c.prepare_cached("SELECT seq, epoch, entry_type, chain_hash, ts_ms, entry FROM log WHERE room_id=?1 AND entry_type=80 AND seq<=?2 ORDER BY seq")?;
    let rows: Vec<_> = st.query_map(params![room_id, to as i64], row_entry)?.collect::<Result<_, _>>()?;
    let mut out = Vec::new();
    for (seq, epoch, et, ch, ts, entry) in rows {
        let prev = chain_at(c, room_id, seq - 1)?.unwrap_or([0u8; 32]);
        out.push(SeqEntry { seq, prev_chain_hash: prev, chain_hash: ch, ts_ms: ts, entry_type: et, epoch, entry });
    }
    Ok(out)
}

pub fn chain_at(c: &Connection, room_id: &[u8], seq: u64) -> rusqlite::Result<Option<[u8; 32]>> {
    if seq == 0 {
        return Ok(Some([0u8; 32]));
    }
    c.query_row("SELECT chain_hash FROM log WHERE room_id=?1 AND seq=?2", params![room_id, seq as i64], |r| Ok(arr(r.get(0)?))).optional()
}

/// covers_chain_hash of any committed checkpoint covering `seq` (the CAS checked it against the
/// chain at commit, so it stays a true anchor after the rows below it are pruned).
pub fn ckpt_covers_hash(c: &Connection, room_id: &[u8], seq: u64) -> rusqlite::Result<Option<Vec<u8>>> {
    c.query_row("SELECT header FROM checkpoints WHERE room_id=?1 AND covers_seq=?2 LIMIT 1", params![room_id, seq as i64], |r| r.get(0)).optional()
}

/// The newest seq in `1..=head` with no log row (0 if none is missing).
pub fn newest_missing_seq(c: &Connection, room_id: &[u8], head: u64) -> rusqlite::Result<u64> {
    let mut st = c.prepare("SELECT seq FROM log WHERE room_id=?1 ORDER BY seq DESC")?;
    let mut rows = st.query([room_id])?;
    let mut want = head;
    while want > 0 {
        match rows.next()? {
            Some(r) if r.get::<_, i64>(0)? as u64 == want => want -= 1,
            _ => return Ok(want),
        }
    }
    Ok(0)
}

/// Non-0x50 log rows with `lo < seq <= hi`.
pub fn op_rows_between(c: &Connection, room_id: &[u8], lo: u64, hi: u64) -> rusqlite::Result<u64> {
    c.query_row("SELECT COUNT(*) FROM log WHERE room_id=?1 AND entry_type!=80 AND seq>?2 AND seq<=?3", params![room_id, lo as i64, hi as i64], |r| r.get::<_, i64>(0)).map(|n| n as u64)
}

pub fn op_ack_for(c: &Connection, room_id: &[u8], op_id: &[u8]) -> rusqlite::Result<Option<(u64, [u8; 32])>> {
    c.query_row(
        "SELECT o.seq, l.chain_hash FROM op_ids o JOIN log l ON l.room_id=o.room_id AND l.seq=o.seq WHERE o.room_id=?1 AND o.op_id=?2",
        params![room_id, op_id],
        |r| Ok((r.get::<_, i64>(0)? as u64, arr(r.get(1)?))),
    )
    .optional()
}

/// Append one entry, its op_id and the new head in one transaction (5.18).
#[allow(clippy::too_many_arguments)]
pub fn append(c: &mut Connection, room_id: &[u8], e: &SeqEntry, op_id: Option<&[u8]>, cap_id: Option<&[u8]>, new_epoch: Option<u32>, revoked: &[[u8; 16]]) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    append_in_tx(&tx, room_id, e, op_id, cap_id, new_epoch, revoked)?;
    tx.commit()
}

fn append_in_tx(tx: &rusqlite::Transaction<'_>, room_id: &[u8], e: &SeqEntry, op_id: Option<&[u8]>, cap_id: Option<&[u8]>, new_epoch: Option<u32>, revoked: &[[u8; 16]]) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO log(room_id, seq, epoch, entry_type, op_id, cap_id, chain_hash, ts_ms, entry) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![room_id, e.seq as i64, e.epoch as i64, e.entry_type as i64, op_id, cap_id, &e.chain_hash[..], e.ts_ms as i64, &e.entry],
    )?;
    if let Some(op) = op_id {
        tx.execute("INSERT INTO op_ids(room_id, op_id, seq) VALUES (?1,?2,?3)", params![room_id, op, e.seq as i64])?;
    }
    for r in revoked {
        tx.execute("INSERT OR IGNORE INTO revoked(room_id, cap_id, at_seq) VALUES (?1,?2,?3)", params![room_id, &r[..], e.seq as i64])?;
    }
    match new_epoch {
        Some(ep) => tx.execute("UPDATE rooms SET head_seq=?2, head_hash=?3, cur_epoch=?4 WHERE room_id=?1", params![room_id, e.seq as i64, &e.chain_hash[..], ep as i64])?,
        None => tx.execute("UPDATE rooms SET head_seq=?2, head_hash=?3 WHERE room_id=?1", params![room_id, e.seq as i64, &e.chain_hash[..]])?,
    };
    Ok(())
}

pub struct OpAppend<'a> {
    pub entry: &'a SeqEntry,
    pub op_id: &'a [u8],
    pub cap_id: &'a [u8],
}

/// Append one batch of ops in a single transaction, so their commit shares one WAL fsync.
pub fn append_ops(c: &mut Connection, room_id: &[u8], ops: &[OpAppend<'_>]) -> rusqlite::Result<()> {
    if ops.is_empty() {
        return Ok(());
    }
    let tx = c.transaction()?;
    for op in ops {
        append_in_tx(&tx, room_id, op.entry, Some(op.op_id), Some(op.cap_id), None, &[])?;
    }
    tx.commit()
}

pub fn revoked(c: &Connection, room_id: &[u8]) -> rusqlite::Result<Vec<[u8; 16]>> {
    let mut st = c.prepare("SELECT cap_id FROM revoked WHERE room_id=?1")?;
    let v = st.query_map([room_id], |r| Ok(arr(r.get(0)?)))?.collect();
    v
}

pub fn put_cap(c: &Connection, room_id: &[u8], cap_id: &[u8], chain: &[u8], first_seq: u64, is_agent: bool, sponsor: &[u8]) -> rusqlite::Result<()> {
    c.execute(
        "INSERT OR IGNORE INTO caps(room_id, cap_id, chain, first_seq, is_agent, sponsor) VALUES (?1,?2,?3,?4,?5,?6)",
        params![room_id, cap_id, chain, first_seq as i64, is_agent as i64, sponsor],
    )?;
    Ok(())
}

/// P0-5: the renewed chain of a claimed Edit link replaces the stored one (the caller checked `sig::renews`).
pub fn renew_cap(c: &Connection, room_id: &[u8], cap_id: &[u8], chain: &[u8]) -> rusqlite::Result<()> {
    c.execute("UPDATE caps SET chain=?3 WHERE room_id=?1 AND cap_id=?2", params![room_id, cap_id, chain])?;
    Ok(())
}

pub fn cap_chain(c: &Connection, room_id: &[u8], cap_id: &[u8]) -> rusqlite::Result<Option<Vec<u8>>> {
    c.query_row("SELECT chain FROM caps WHERE room_id=?1 AND cap_id=?2", params![room_id, cap_id], |r| r.get(0)).optional()
}

pub fn all_caps(c: &Connection, room_id: &[u8]) -> rusqlite::Result<Vec<([u8; 16], Vec<u8>)>> {
    let mut st = c.prepare("SELECT cap_id, chain FROM caps WHERE room_id=?1 ORDER BY cap_id")?;
    let v = st.query_map([room_id], |r| Ok((arr(r.get(0)?), r.get(1)?)))?.collect();
    v
}

pub struct CkptRow {
    pub id: [u8; 16],
    pub prev: [u8; 16],
    pub epoch: u32,
    pub covers_seq: u64,
    pub header: Vec<u8>,
    pub sig: Vec<u8>,
    pub status: u8,
    pub verified_ms: Option<u64>,
    pub author_cap: [u8; 16],
}

pub fn ckpt(c: &Connection, room_id: &[u8], id: &[u8]) -> rusqlite::Result<Option<CkptRow>> {
    c.query_row(
        "SELECT ckpt_id, prev, epoch, covers_seq, header, sig, status, verified_ms, author_cap FROM checkpoints WHERE room_id=?1 AND ckpt_id=?2",
        params![room_id, id],
        |r| {
            Ok(CkptRow {
                id: arr(r.get(0)?),
                prev: arr(r.get(1)?),
                epoch: r.get::<_, i64>(2)? as u32,
                covers_seq: r.get::<_, i64>(3)? as u64,
                header: r.get(4)?,
                sig: r.get(5)?,
                status: r.get::<_, i64>(6)? as u8,
                verified_ms: r.get::<_, Option<i64>>(7)?.map(|v| v as u64),
                author_cap: arr(r.get(8)?),
            })
        },
    )
    .optional()
}

/// B5 single-use edit-link box: first write wins, a second put of the same lookup key is a conflict.
pub fn box_put(c: &Connection, lookup: &[u8], room_id: &[u8], body: &[u8], now_ms: u64) -> rusqlite::Result<bool> {
    let n = c.execute("INSERT OR IGNORE INTO boxes(lookup, room_id, body, created_ms) VALUES(?1,?2,?3,?4)", params![lookup, room_id, body, now_ms as i64])?;
    Ok(n == 1)
}

/// B5 claim by GET (0.2.3 clients): the read and the burn are one transaction, so two concurrent claims cannot both
/// succeed. A box already claimed by nonce is spent for this path.
pub fn box_claim(c: &mut Connection, lookup: &[u8]) -> rusqlite::Result<Option<Vec<u8>>> {
    let tx = c.transaction()?;
    let body: Option<Vec<u8>> = tx.query_row("SELECT body FROM boxes WHERE lookup=?1 AND claim_nonce IS NULL", params![lookup], |r| r.get(0)).optional()?;
    if body.is_some() {
        tx.execute("DELETE FROM boxes WHERE lookup=?1", params![lookup])?;
    }
    tx.commit()?;
    Ok(body)
}

/// How long a box claimed by nonce stays readable to that nonce (P1-7).
pub const BOX_CLAIM_MS: u64 = 10 * 60 * 1000;

/// P1-7 claim by nonce, one transaction: an unclaimed box is claimed for `nonce` and returned; a box claimed for the
/// same nonce less than BOX_CLAIM_MS ago is returned again; anything else is None.
pub fn box_claim_nonce(c: &mut Connection, lookup: &[u8], nonce: &[u8], now_ms: u64) -> rusqlite::Result<Option<Vec<u8>>> {
    let tx = c.transaction()?;
    let row: Option<(Vec<u8>, Option<Vec<u8>>, Option<i64>)> =
        tx.query_row("SELECT body, claim_nonce, claimed_ms FROM boxes WHERE lookup=?1", params![lookup], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
    let out = match row {
        Some((body, None, _)) => {
            tx.execute("UPDATE boxes SET claim_nonce=?2, claimed_ms=?3 WHERE lookup=?1", params![lookup, nonce, now_ms as i64])?;
            Some(body)
        }
        Some((body, Some(n), Some(at))) if n == nonce && now_ms < at as u64 + BOX_CLAIM_MS => Some(body),
        _ => None,
    };
    tx.commit()?;
    Ok(out)
}

/// Delete unclaimed boxes created before `before_ms` (the link lifetime) and nonce-claimed boxes claimed before
/// `claimed_before_ms` (their window is over); returns how many rows went away.
pub fn boxes_expire(c: &Connection, room_id: &[u8], before_ms: u64, claimed_before_ms: u64) -> rusqlite::Result<usize> {
    c.execute(
        "DELETE FROM boxes WHERE room_id=?1 AND (created_ms<?2 OR (claimed_ms IS NOT NULL AND claimed_ms<?3))",
        params![room_id, before_ms as i64, claimed_before_ms as i64],
    )
}
