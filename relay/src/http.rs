//! HTTP endpoints (SPEC 5.15): room create, checkpoint blobs, presigned attachment URLs, health, WebSocket upgrade.

use crate::room::Cmd;
use crate::wire::{self, b64d, b64e};
use crate::{sig, store, ws, Shared};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::Router;
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;
use tokio::sync::oneshot;
use tower_http::cors::{AllowOrigin, CorsLayer};

type R = Response;

fn status(s: StatusCode) -> R {
    (s, [("content-type", "application/json")], format!("{{\"error\":\"{}\"}}", s.as_u16())).into_response()
}
fn json(s: StatusCode, body: String) -> R {
    (s, [("content-type", "application/json")], body).into_response()
}

pub fn router(sh: Arc<Shared>) -> Router {
    let mut origins: Vec<HeaderValue> = ["https://mp-share.abhaymettu.com", "app://obsidian.md", "capacitor://localhost", "http://localhost"].iter().map(|o| HeaderValue::from_static(o)).collect();
    if let Some(o) = sh.public_origin.as_ref().and_then(|o| HeaderValue::from_str(o).ok()) {
        origins.push(o);
    }
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::GET, Method::PUT, Method::POST])
        .allow_headers([
            axum::http::header::AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderName::from_static("x-obre1-chain"),
            axum::http::HeaderName::from_static("x-obre1-content-sha256"),
        ]);
    Router::new()
        .route("/v1/health", get(|| async { json(StatusCode::OK, format!("{{\"ok\":true,\"version\":\"{}\"}}", crate::VERSION)) }))
        .route("/v1/ws", get(ws_upgrade))
        .route("/v1/rooms", post(create_room))
        .route("/v1/rooms/{room}/checkpoints/{id}", put(put_ckpt).get(get_ckpt))
        .route("/v1/rooms/{room}/box/{lookup}", put(put_box))
        .route("/v1/box/{lookup}", get(get_box).post(post_box))
        .route("/v1/rooms/{room}/blobs/presign-put", post(presign_put))
        .route("/v1/rooms/{room}/blobs/presign-get", post(presign_get))
        .route("/v1/blob/{room}/{blob}", put(put_blob).get(get_blob))
        .layer(cors)
        .with_state(sh)
}

async fn ws_upgrade(State(sh): State<Arc<Shared>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, up: WebSocketUpgrade) -> R {
    let Some(room) = q.get("room").and_then(|r| b64d(r)).filter(|v| v.len() == 32) else { return status(StatusCode::BAD_REQUEST) };
    let room = wire::a32(&room);
    let ip = crate::client_ip(peer, &headers);
    let Some(guard) = ws::PreauthGuard::acquire(&sh, room, ip) else { return status(StatusCode::TOO_MANY_REQUESTS) };
    up.read_buffer_size(8 * 1024).write_buffer_size(8 * 1024).max_message_size(2 * wire::MIB).max_frame_size(2 * wire::MIB).on_upgrade(move |s| ws::run(sh, s, room, guard))
}

async fn create_room(State(sh): State<Arc<Shared>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, body: axum::body::Bytes) -> R {
    // AINV-06: POST /v1/rooms room_create_per_min per client IP per minute.
    {
        let ip = crate::client_ip(peer, &headers);
        let now = sh.clock.now_ms();
        let mut m = sh.room_creates.lock().unwrap();
        if m.len() > 10_000 {
            m.retain(|_, v| v.back().is_some_and(|t| now < t + 60_000));
        }
        let q = m.entry(ip).or_default();
        while q.front().is_some_and(|t| now >= t + 60_000) {
            q.pop_front();
        }
        if q.len() >= sh.limits.room_create_per_min {
            return status(StatusCode::TOO_MANY_REQUESTS);
        }
        q.push_back(now);
    }
    // AUDIT F2: a relay past its relay-wide storage cap makes no new rooms.
    if sh.storage_used() >= sh.limits.storage_max {
        return json(StatusCode::INSUFFICIENT_STORAGE, "{\"error\":\"QUOTA_EXCEEDED\"}".into());
    }
    if body.len() != 128 {
        return status(StatusCode::BAD_REQUEST);
    }
    let (rid, apub, s) = (wire::a32(&body), wire::a32(&body[32..]), &body[64..128]);
    let msg = [&b"obre1-room-create-v1"[..], &rid, &apub].concat();
    if !sig::verify(&apub, &msg, s.try_into().unwrap()) {
        return status(StatusCode::UNAUTHORIZED);
    }
    let created = { crate::store::create_room(&sh.db.lock().unwrap(), &rid, &apub, sh.clock.now_ms()) };
    match created {
        Ok(true) => {
            tracing::info!(room = %crate::room::tag(&rid), "room created");
            json(StatusCode::CREATED, "{}".into())
        }
        Ok(false) => status(StatusCode::CONFLICT),
        Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

struct Authd {
    /// Holds the room actor for the request (no idle eviction mid-upload, see Shared::room).
    _pin: crate::RoomRef,
    is_agent: bool,
    /// cap_ids of the request's chain (AINV-09: a presigned URL is bound to them).
    caps: Vec<[u8; 16]>,
    room: [u8; 32],
    content_sha: [u8; 32],
}

fn hval<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k).and_then(|v| v.to_str().ok())
}

/// B10 request authentication; verifies chain, signature, role and ts before the body is read.
async fn authn(sh: &Arc<Shared>, method: &Method, uri: &Uri, headers: &HeaderMap, room_b64: &str, min_role: u8) -> Result<Authd, StatusCode> {
    let path = uri.path();
    if uri.query().is_some() || path.contains('%') || path.ends_with('/') {
        return Err(StatusCode::BAD_REQUEST);
    }
    let room = b64d(room_b64).filter(|v| v.len() == 32).ok_or(StatusCode::BAD_REQUEST)?;
    let room = wire::a32(&room);
    let tx = sh.room(&room).ok_or(StatusCode::NOT_FOUND)?;
    let chain_b = hval(headers, "x-obre1-chain").and_then(b64d).ok_or(StatusCode::UNAUTHORIZED)?;
    let content_sha = hval(headers, "x-obre1-content-sha256").and_then(b64d).filter(|v| v.len() == 32).ok_or(StatusCode::UNAUTHORIZED)?;
    let auth = hval(headers, "authorization").and_then(|a| a.strip_prefix("OBRE1 ")).ok_or(StatusCode::UNAUTHORIZED)?;
    let parts: Vec<&str> = auth.split('.').collect();
    if parts.len() != 3 {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let cap_id = b64d(parts[0]).filter(|v| v.len() == 16).ok_or(StatusCode::UNAUTHORIZED)?;
    let ts_s = parts[1];
    if ts_s.is_empty() || !ts_s.bytes().all(|c| c.is_ascii_digit()) || (ts_s.len() > 1 && ts_s.starts_with('0')) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let ts: u64 = ts_s.parse().map_err(|_| StatusCode::UNAUTHORIZED)?;
    let sigb = b64d(parts[2]).filter(|v| v.len() == 64).ok_or(StatusCode::UNAUTHORIZED)?;
    let now_s = sh.clock.now_ms() / 1000;
    if ts.abs_diff(now_s) > 300 {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let mut r = wire::Rd::new(&chain_b);
    let chain = wire::parse_chain(&mut r).map_err(|_| StatusCode::UNAUTHORIZED)?;
    if r.rest() != 0 || chain[0].cap_id[..] != cap_id[..] {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let (itx, irx) = oneshot::channel();
    tx.send(Cmd::Info { reply: itx }).map_err(|_| StatusCode::NOT_FOUND)?;
    let info = irx.await.map_err(|_| StatusCode::NOT_FOUND)?;
    let leaf = match sig::validate_chain(&chain, &room, &info.admin_pub, |c| info.revoked.contains(c)) {
        Ok(l) => l,
        Err(7) => return Err(StatusCode::FORBIDDEN),
        Err(_) => return Err(StatusCode::UNAUTHORIZED),
    };
    let msg = [&b"obre1-http-v1"[..], method.as_str().as_bytes(), &[0], path.as_bytes(), &[0], &ts.to_be_bytes(), &content_sha].concat();
    if !sig::verify(&leaf.subject_pub, &msg, sigb[..].try_into().unwrap()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    // NEG-23 over HTTP: the first chain stored for a cap_id is the only one it acts with, or its renewal (P0-5).
    let (sh2, cap) = (sh.clone(), wire::a16(&cap_id));
    let stored = tokio::task::spawn_blocking(move || sh2.with_reader(|c| store::cap_chain(c, &room, &cap).ok().flatten()).flatten()).await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if stored.is_some_and(|c| c[..] != chain_b[..] && !sig::renews(&c, &chain_b)) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    {
        let mut rp = sh.replay.lock().unwrap();
        let now_ms = sh.clock.now_ms();
        rp.retain(|_, exp| *exp > now_ms);
        let key = [&cap_id[..], &ts.to_be_bytes(), &sigb].concat();
        if rp.contains_key(&key) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if rp.len() >= sh.limits.replay_max {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        rp.insert(key, now_ms + 600_000);
    }
    // B13 on every cert of the chain, as at AUTH.
    if leaf.role < min_role || chain.iter().any(|c| (c.expires_at != 0 && now_s >= c.expires_at) || c.min_epoch > info.cur_epoch) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Authd { _pin: tx, is_agent: leaf.is_agent, caps: chain.iter().map(|c| c.cap_id).collect(), room, content_sha: wire::a32(&content_sha) })
}

async fn reserve(sh: &Arc<Shared>, room: &[u8; 32], bytes: u64) -> bool {
    let Some(tx) = sh.room(room) else { return false };
    let (rtx, rrx) = oneshot::channel();
    let _ = tx.send(Cmd::Reserve { bytes, reply: rtx });
    rrx.await.unwrap_or(false)
}
fn release(sh: &Arc<Shared>, room: &[u8; 32], bytes: u64) {
    if let Some(tx) = sh.room(room) {
        let _ = tx.send(Cmd::Release { bytes });
    }
}

/// Stream a request body to `path` (via a temp file), at most `max` bytes, hashing as it goes.
/// Ok((len, sha256)); Err(413) over max; Err(400) on a broken stream.
async fn stream_to(body: Body, path: &std::path::Path, max: u64) -> Result<(u64, [u8; 32]), StatusCode> {
    let tmp = path.with_extension("part");
    if let Some(d) = path.parent() {
        let _ = tokio::fs::create_dir_all(d).await;
    }
    let mut f = tokio::fs::File::create(&tmp).await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut h = Sha256::new();
    let mut n = 0u64;
    let mut s = body.into_data_stream();
    let res = loop {
        match s.next().await {
            None => break Ok(()),
            Some(Err(_)) => break Err(StatusCode::BAD_REQUEST),
            Some(Ok(chunk)) => {
                n += chunk.len() as u64;
                if n > max {
                    break Err(StatusCode::PAYLOAD_TOO_LARGE);
                }
                h.update(&chunk);
                if f.write_all(&chunk).await.is_err() {
                    break Err(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
    };
    if let Err(e) = res {
        drop(f);
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }
    let _ = f.flush().await;
    let _ = f.sync_all().await;
    Ok((n, h.finalize().into()))
}

async fn commit_file(path: &std::path::Path) -> bool {
    tokio::fs::rename(path.with_extension("part"), path).await.is_ok()
}

fn content_len(h: &HeaderMap) -> Option<u64> {
    hval(h, "content-length").and_then(|v| v.parse().ok())
}

async fn put_ckpt(State(sh): State<Arc<Shared>>, Path((room, id)): Path<(String, String)>, method: Method, uri: Uri, headers: HeaderMap, body: Body) -> R {
    let a = match authn(&sh, &method, &uri, &headers, &room, 3).await {
        Ok(a) => a,
        Err(s) => return status(s),
    };
    // E-A3: an agent key never writes a checkpoint.
    if a.is_agent && !sh.limits.mutant("agentCheckpointQuorum") {
        return status(StatusCode::FORBIDDEN);
    }
    let Some(id) = b64d(&id).filter(|v| v.len() == 16) else { return status(StatusCode::BAD_REQUEST) };
    let path = sh.ckpt_path(&a.room, &id);
    if path.exists() || path.with_extension("part").exists() {
        return status(StatusCode::CONFLICT);
    }
    let max = sh.limits.checkpoint_max;
    let declared = content_len(&headers);
    if declared.is_some_and(|l| l > max) {
        return status(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let want = declared.unwrap_or(max);
    if !reserve(&sh, &a.room, want).await {
        return json(StatusCode::INSUFFICIENT_STORAGE, "{\"error\":\"QUOTA_EXCEEDED\"}".into());
    }
    match stream_to(body, &path, max).await {
        Ok((n, sha)) if sha == a.content_sha => {
            if n < want {
                release(&sh, &a.room, want - n);
            }
            if !commit_file(&path).await {
                return status(StatusCode::INTERNAL_SERVER_ERROR);
            }
            // The upload's age for the 1 h GC is read from its mtime: stamp it with the relay clock.
            let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(sh.clock.now_ms());
            let _ = std::fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(at));
            json(StatusCode::CREATED, "{}".into())
        }
        Ok(_) => {
            let _ = tokio::fs::remove_file(path.with_extension("part")).await;
            release(&sh, &a.room, want);
            status(StatusCode::BAD_REQUEST)
        }
        Err(s) => {
            release(&sh, &a.room, want);
            status(s)
        }
    }
}

async fn file_response(path: &std::path::Path) -> R {
    let Ok(f) = tokio::fs::File::open(path).await else { return status(StatusCode::NOT_FOUND) };
    let len = f.metadata().await.map(|m| m.len()).unwrap_or(0);
    let stream = tokio_util::io::ReaderStream::new(f);
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/octet-stream")
        .header("content-length", len)
        .body(Body::from_stream(stream))
        .unwrap()
}

async fn get_ckpt(State(sh): State<Arc<Shared>>, Path((room, id)): Path<(String, String)>, method: Method, uri: Uri, headers: HeaderMap) -> R {
    let a = match authn(&sh, &method, &uri, &headers, &room, 1).await {
        Ok(a) => a,
        Err(s) => return status(s),
    };
    if a.content_sha != wire::sha256(&[b""]) {
        return status(StatusCode::BAD_REQUEST);
    }
    let Some(id) = b64d(&id).filter(|v| v.len() == 16) else { return status(StatusCode::BAD_REQUEST) };
    file_response(&sh.ckpt_path(&a.room, &id)).await
}

/// B5 single-use edit-link box upload: the link creator (role >= 3) stores one sealed box under a lookup
/// key derived one-way from the admission secret. The relay sees only ciphertext; first write wins.
async fn put_box(State(sh): State<Arc<Shared>>, Path((room, lookup)): Path<(String, String)>, method: Method, uri: Uri, headers: HeaderMap, body: Body) -> R {
    let a = match authn(&sh, &method, &uri, &headers, &room, 3).await {
        Ok(a) => a,
        Err(s) => return status(s),
    };
    let b = match small_body(body, 4096, &a.content_sha).await {
        Ok(b) => b,
        Err(s) => return status(s),
    };
    if b.len() != 108 {
        return status(StatusCode::BAD_REQUEST);
    }
    let Some(lk) = b64d(&lookup).filter(|v| v.len() == 16) else { return status(StatusCode::BAD_REQUEST) };
    let now = sh.clock.now_ms();
    let put = {
        let db = sh.db.lock().unwrap();
        store::box_put(&db, &lk, &a.room, &b, now)
    };
    match put {
        Ok(true) => status(StatusCode::CREATED),
        Ok(false) => status(StatusCode::CONFLICT),
        Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// B5 single-use claim: the lookup key in the path is the whole capability (128 bits, one-way from the
/// admission secret). The box is burned in the same transaction that reads it; a second claim gets 404.
async fn get_box(State(sh): State<Arc<Shared>>, Path(lookup): Path<String>) -> R {
    let Some(lk) = b64d(&lookup).filter(|v| v.len() == 16) else { return status(StatusCode::BAD_REQUEST) };
    let body = {
        let mut db = sh.db.lock().unwrap();
        store::box_claim(&mut db, &lk)
    };
    match body {
        Ok(Some(b)) => (
            StatusCode::OK,
            [(axum::http::header::CONTENT_TYPE, "application/octet-stream")],
            b,
        ).into_response(),
        Ok(None) => json(StatusCode::NOT_FOUND, "{\"error\":\"LINK_SPENT\"}".into()),
        Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// P1-7 claim by nonce: the body is the client's 16-byte nonce (`application/octet-stream`). The first POST claims the
/// box for that nonce; the same nonce reads the same bytes again for 10 min (a lost response or a reloaded tab); any
/// other nonce, a GET, or the same nonce later gets 404.
async fn post_box(State(sh): State<Arc<Shared>>, Path(lookup): Path<String>, body: Body) -> R {
    let Some(lk) = b64d(&lookup).filter(|v| v.len() == 16) else { return status(StatusCode::BAD_REQUEST) };
    let Ok(nonce) = axum::body::to_bytes(body, 64).await else { return status(StatusCode::BAD_REQUEST) };
    if nonce.len() != 16 {
        return status(StatusCode::BAD_REQUEST);
    }
    let now = sh.clock.now_ms();
    let got = {
        let mut db = sh.db.lock().unwrap();
        store::box_claim_nonce(&mut db, &lk, &nonce, now)
    };
    match got {
        Ok(Some(b)) => (StatusCode::OK, [(axum::http::header::CONTENT_TYPE, "application/octet-stream")], b).into_response(),
        Ok(None) => json(StatusCode::NOT_FOUND, "{\"error\":\"LINK_SPENT\"}".into()),
        Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

async fn small_body(body: Body, max: usize, want_sha: &[u8; 32]) -> Result<Vec<u8>, StatusCode> {
    let b = axum::body::to_bytes(body, max).await.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    if &wire::sha256(&[&b]) != want_sha {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(b.to_vec())
}

/// AINV-09: the URL MAC covers the cap_ids of the chain that asked for it, so revoking any of them
/// voids the URL (checked at use against the room's revoked set).
fn url_sig(sh: &Shared, method: &str, room: &[u8], blob: &[u8], exp: u64, caps: &[u8]) -> String {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(&sh.secret).unwrap();
    m.update(b"obre1-relay-url-v2");
    m.update(method.as_bytes());
    m.update(&[0]);
    m.update(room);
    m.update(blob);
    m.update(&exp.to_be_bytes());
    m.update(caps);
    b64e(&m.finalize().into_bytes())
}

fn signed_url(sh: &Shared, method: &str, room: &[u8; 32], blob: &[u8; 16], caps: &[[u8; 16]]) -> String {
    let exp = sh.clock.now_ms() / 1000 + 300;
    let cb = caps.concat();
    let sig = url_sig(sh, method, room, blob, exp, &cb);
    format!("{{\"url\":\"/v1/blob/{}/{}?exp={}&cap={}&sig={}\",\"exp\":{}}}", b64e(room), b64e(blob), exp, b64e(&cb), sig, exp)
}

fn blob_exists(sh: &Shared, room: &[u8], blob: &[u8]) -> bool {
    let db = sh.db.lock().unwrap();
    db.query_row("SELECT 1 FROM blobs WHERE room_id=?1 AND blob_id=?2", rusqlite::params![room, blob], |_| Ok(())).is_ok()
}

#[derive(serde::Deserialize)]
struct PresignReq {
    blob_id: String,
    size: Option<u64>,
}

async fn presign_put(State(sh): State<Arc<Shared>>, Path(room): Path<String>, method: Method, uri: Uri, headers: HeaderMap, body: Body) -> R {
    let a = match authn(&sh, &method, &uri, &headers, &room, 3).await {
        Ok(a) => a,
        Err(s) => return status(s),
    };
    let b = match small_body(body, 4096, &a.content_sha).await {
        Ok(b) => b,
        Err(s) => return status(s),
    };
    let Ok(req) = serde_json::from_slice::<PresignReq>(&b) else { return status(StatusCode::BAD_REQUEST) };
    let (Some(blob), Some(size)) = (b64d(&req.blob_id).filter(|v| v.len() == 16), req.size) else { return status(StatusCode::BAD_REQUEST) };
    let blob = wire::a16(&blob);
    if size > sh.limits.blob_max {
        return status(StatusCode::PAYLOAD_TOO_LARGE);
    }
    if blob_exists(&sh, &a.room, &blob) || sh.blob_path(&a.room, &blob).exists() {
        return status(StatusCode::CONFLICT);
    }
    if !reserve(&sh, &a.room, 0).await || !reserve(&sh, &a.room, size).await {
        return json(StatusCode::INSUFFICIENT_STORAGE, "{\"error\":\"QUOTA_EXCEEDED\"}".into());
    }
    release(&sh, &a.room, size);
    let exp = sh.clock.now_ms() / 1000 + 300;
    {
        let mut p = sh.presigned.lock().unwrap();
        if p.len() >= sh.limits.presign_max && !p.contains_key(&(a.room, blob)) {
            return status(StatusCode::TOO_MANY_REQUESTS);
        }
        p.insert((a.room, blob), crate::Presigned { size, exp, caps: a.caps.clone() });
    }
    json(StatusCode::OK, signed_url(&sh, "PUT", &a.room, &blob, &a.caps))
}

async fn presign_get(State(sh): State<Arc<Shared>>, Path(room): Path<String>, method: Method, uri: Uri, headers: HeaderMap, body: Body) -> R {
    let a = match authn(&sh, &method, &uri, &headers, &room, 1).await {
        Ok(a) => a,
        Err(s) => return status(s),
    };
    let b = match small_body(body, 4096, &a.content_sha).await {
        Ok(b) => b,
        Err(s) => return status(s),
    };
    let Ok(req) = serde_json::from_slice::<PresignReq>(&b) else { return status(StatusCode::BAD_REQUEST) };
    let Some(blob) = b64d(&req.blob_id).filter(|v| v.len() == 16) else { return status(StatusCode::BAD_REQUEST) };
    let blob = wire::a16(&blob);
    if !blob_exists(&sh, &a.room, &blob) {
        return status(StatusCode::NOT_FOUND);
    }
    json(StatusCode::OK, signed_url(&sh, "GET", &a.room, &blob, &a.caps))
}

/// A presigned URL's room and blob when its MAC holds, it has not expired, and (AINV-09) no cap_id it
/// is bound to is revoked in the room.
async fn check_url(sh: &Arc<Shared>, method: &str, room: &str, blob: &str, q: &HashMap<String, String>) -> Option<([u8; 32], [u8; 16])> {
    let r = b64d(room).filter(|v| v.len() == 32)?;
    let b = b64d(blob).filter(|v| v.len() == 16)?;
    let exp: u64 = q.get("exp")?.parse().ok()?;
    let caps = b64d(q.get("cap")?).filter(|v| !v.is_empty() && v.len() % 16 == 0 && v.len() <= 32)?;
    let sig = q.get("sig")?;
    if sh.clock.now_ms() / 1000 > exp {
        return None;
    }
    let want = url_sig(sh, method, &r, &b, exp, &caps);
    let ok: bool = want.len() == sig.len() && want.bytes().zip(sig.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0;
    if !ok {
        return None;
    }
    let (r, b) = (wire::a32(&r), wire::a16(&b));
    if !sh.limits.mutant("statelessPresignAfterRevoke") {
        let tx = sh.room(&r)?;
        let (itx, irx) = oneshot::channel();
        tx.send(Cmd::Info { reply: itx }).ok()?;
        let info = irx.await.ok()?;
        if caps.chunks(16).any(|c| info.revoked.contains(&wire::a16(c))) {
            return None;
        }
    }
    Some((r, b))
}

async fn put_blob(State(sh): State<Arc<Shared>>, Path((room, blob)): Path<(String, String)>, Query(q): Query<HashMap<String, String>>, headers: HeaderMap, body: Body) -> R {
    let Some((r, b)) = check_url(&sh, "PUT", &room, &blob, &q).await else { return status(StatusCode::FORBIDDEN) };
    let Some(size) = sh.presigned.lock().unwrap().get(&(r, b)).map(|p| p.size) else { return status(StatusCode::FORBIDDEN) };
    let path = sh.blob_path(&r, &b);
    if blob_exists(&sh, &r, &b) || path.exists() || path.with_extension("part").exists() {
        return status(StatusCode::CONFLICT);
    }
    if content_len(&headers).is_some_and(|l| l != size) {
        return status(StatusCode::BAD_REQUEST);
    }
    let Some(_pin) = sh.room(&r) else { return status(StatusCode::NOT_FOUND) };
    if !reserve(&sh, &r, size).await {
        return json(StatusCode::INSUFFICIENT_STORAGE, "{\"error\":\"QUOTA_EXCEEDED\"}".into());
    }
    match stream_to(body, &path, size).await {
        Ok((n, _)) if n == size => {
            if !commit_file(&path).await {
                return status(StatusCode::INTERNAL_SERVER_ERROR);
            }
            sh.presigned.lock().unwrap().remove(&(r, b));
            let now = sh.clock.now_ms() as i64;
            let _ = sh.db.lock().unwrap().execute("INSERT OR IGNORE INTO blobs(room_id, blob_id, size, created_ms) VALUES (?1,?2,?3,?4)", rusqlite::params![&r[..], &b[..], size as i64, now]);
            json(StatusCode::CREATED, "{}".into())
        }
        Ok(_) => {
            let _ = tokio::fs::remove_file(path.with_extension("part")).await;
            release(&sh, &r, size);
            status(StatusCode::BAD_REQUEST)
        }
        Err(s) => {
            release(&sh, &r, size);
            status(if s == StatusCode::PAYLOAD_TOO_LARGE { StatusCode::BAD_REQUEST } else { s })
        }
    }
}

async fn get_blob(State(sh): State<Arc<Shared>>, Path((room, blob)): Path<(String, String)>, Query(q): Query<HashMap<String, String>>) -> R {
    let Some((r, b)) = check_url(&sh, "GET", &room, &blob, &q).await else { return status(StatusCode::FORBIDDEN) };
    if !blob_exists(&sh, &r, &b) {
        return status(StatusCode::NOT_FOUND);
    }
    file_response(&sh.blob_path(&r, &b)).await
}
