//! B5 single-use edit-link boxes: first-write-wins put, atomic burn on first claim, unauthenticated
//! claim path, role enforcement on the put.
mod common;
use common::*;

fn box_body() -> Vec<u8> {
    // nonce 24 || u32 epoch || kEpoch 32 || tag 16, opaque ciphertext to the relay
    rand::<108>().to_vec()
}

#[tokio::test]
async fn box_put_claim_burn() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let reader = room.member(1);
    let lk = b64u(&rand::<16>());
    let body = box_body();

    // role 3 writer stores the box
    let path = format!("/v1/rooms/{}/box/{}", b64u(&room.id), lk);
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s(), body.clone()).await.status(), 201);
    // first write wins: a second put conflicts (fresh ts so it is not the replay guard's exact-duplicate drop)
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s() + 1, body.clone()).await.status(), 409);
    // a read-only cap cannot store boxes
    let lk2 = b64u(&rand::<16>());
    let path2 = format!("/v1/rooms/{}/box/{}", b64u(&room.id), lk2);
    assert_eq!(http_send(&r.http, &reader, "PUT", &path2, r.now_s(), body.clone()).await.status(), 403);

    // the claim is unauthenticated: the lookup key is the capability
    let res = client().get(format!("{}/v1/box/{}", r.http, lk)).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().to_vec(), body);
    // burned: the second claim is a 404
    let res = client().get(format!("{}/v1/box/{}", r.http, lk)).send().await.unwrap();
    assert_eq!(res.status(), 404);
    // never written: also 404
    let res = client().get(format!("{}/v1/box/{}", r.http, b64u(&rand::<16>()))).send().await.unwrap();
    assert_eq!(res.status(), 404);
}


#[tokio::test]
async fn boxes_expire_after_24h_in_maintenance() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let lk = b64u(&rand::<16>());
    let path = format!("/v1/rooms/{}/box/{}", b64u(&room.id), lk);
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s(), box_body()).await.status(), 201);
    let count = || {
        let db = r.sh.as_ref().unwrap().db.lock().unwrap();
        db.query_row("SELECT COUNT(*) FROM boxes WHERE room_id=?1", rusqlite::params![&room.id[..]], |x| x.get::<_, i64>(0)).unwrap()
    };
    assert_eq!(count(), 1);
    r.advance_ms(24 * 3600 * 1000 + 1);
    r.tick(&room.id).await;
    assert_eq!(count(), 0, "unclaimed box older than 24 h is swept");
}

async fn post_claim(r: &Relay, lk: &str, nonce: &[u8]) -> reqwest::Response {
    client().post(format!("{}/v1/box/{}", r.http, lk)).header("content-type", "application/octet-stream").body(nonce.to_vec()).send().await.unwrap()
}

/// P1-7: a claim by POST with a client nonce keeps the box readable to that nonce for 10 min, so a
/// dropped claim response or a tab closed mid-join does not burn the link.
#[tokio::test]
async fn box_nonce_claim_is_retryable_by_the_same_nonce_for_10_min() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let lk = b64u(&rand::<16>());
    let body = box_body();
    let path = format!("/v1/rooms/{}/box/{}", b64u(&room.id), lk);
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s(), body.clone()).await.status(), 201);
    let (na, nb) = (rand::<16>(), rand::<16>());

    let res = post_claim(&r, &lk, &na).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().to_vec(), body);
    // the same nonce again: the same bytes
    let res = post_claim(&r, &lk, &na).await;
    assert_eq!(res.status(), 200);
    assert_eq!(res.bytes().await.unwrap().to_vec(), body);
    // another nonce, or a 0.2.3 GET: spent
    assert_eq!(post_claim(&r, &lk, &nb).await.status(), 404);
    assert_eq!(client().get(format!("{}/v1/box/{}", r.http, lk)).send().await.unwrap().status(), 404);
    // still the owner's at 9 min, gone past 10 min (a minute of margin for real time under load)
    r.advance_ms(9 * 60 * 1000);
    assert_eq!(post_claim(&r, &lk, &na).await.status(), 200);
    r.advance_ms(60 * 1000 + 1);
    assert_eq!(post_claim(&r, &lk, &na).await.status(), 404);
    // the maintenance pass removes the claimed row once its window is over
    r.tick(&room.id).await;
    let n: i64 = r.sh.as_ref().unwrap().db.lock().unwrap().query_row("SELECT COUNT(*) FROM boxes", [], |x| x.get(0)).unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
async fn box_nonce_claim_after_get_is_spent_and_bad_nonce_is_400() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let lk = b64u(&rand::<16>());
    let path = format!("/v1/rooms/{}/box/{}", b64u(&room.id), lk);
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s(), box_body()).await.status(), 201);
    assert_eq!(post_claim(&r, &lk, &[7u8; 15]).await.status(), 400);
    assert_eq!(post_claim(&r, &lk, &[7u8; 17]).await.status(), 400);
    // a bad nonce claimed nothing: the GET still opens it once
    assert_eq!(client().get(format!("{}/v1/box/{}", r.http, lk)).send().await.unwrap().status(), 200);
    assert_eq!(post_claim(&r, &lk, &rand::<16>()).await.status(), 404);
    assert_eq!(post_claim(&r, &b64u(&rand::<16>()), &rand::<16>()).await.status(), 404);
}

#[tokio::test]
async fn box_post_passes_cors_preflight() {
    let r = Relay::inproc().await;
    let lk = b64u(&rand::<16>());
    for origin in ["https://mp-share.abhaymettu.com", "app://obsidian.md"] {
        let res = client()
            .request(reqwest::Method::OPTIONS, format!("{}/v1/box/{}", r.http, lk))
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type")
            .send()
            .await
            .unwrap();
        assert!(res.status().is_success(), "{origin}: {}", res.status());
        let h = res.headers();
        assert_eq!(h.get("access-control-allow-origin").and_then(|v| v.to_str().ok()), Some(origin));
        assert!(h.get("access-control-allow-methods").and_then(|v| v.to_str().ok()).unwrap_or("").contains("POST"));
        assert!(h.get("access-control-allow-headers").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase().contains("content-type"));
    }
}
