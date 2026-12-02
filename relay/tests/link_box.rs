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
