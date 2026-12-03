//! P0-5 (0.2.4): an ADMIN renews a claimed Edit link's cert (same cap_id, subject keys, role, flags and issuer; only
//! a later expires_at and its signature differ). The relay takes the renewed chain at AUTH and over HTTP, stores it,
//! and still refuses any other second chain for the cap_id (NEG-23).
mod common;
use common::*;

fn renewed(room: &TRoom, m: &Member, expires_at: u64) -> Member {
    let leaf = m.leaf();
    let kx: [u8; 32] = leaf[81..113].try_into().unwrap();
    let c = make_cert(&room.id, &m.cap_id, &m.pubk(), &kx, leaf[113], u32::from_be_bytes(leaf[114..118].try_into().unwrap()), expires_at, leaf[126], &room.admin.sk);
    Member { sk: m.sk.clone(), cap_id: m.cap_id, role: m.role, chain: [&[1u8][..], &c].concat() }
}

#[tokio::test]
async fn renewed_edit_link_chain_is_accepted_and_others_refused() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let link = room.member_opts(3, 0, r.now_s() + 86_400, 1);
    drop(room.connect(&link).await.expect("the first chain joins"));
    let later = renewed(&room, &link, r.now_s() + 30 * 86_400);
    drop(room.connect(&later).await.expect("the renewed chain joins"));
    let path = format!("/v1/rooms/{}/blobs/presign-put", b64u(&room.id));
    let body = || format!("{{\"blob_id\":\"{}\",\"size\":64}}", b64u(&rand::<16>())).into_bytes();
    assert_eq!(http_send(&r.http, &later, "POST", &path, r.now_s(), body()).await.status(), 200, "the renewed chain over HTTP");
    // the stored chain is now the renewed one: past the first cert's end the cap still joins
    r.advance_ms(2 * 86_400_000);
    drop(room.connect(&later).await.expect("the renewed chain joins after the first cert ended"));
    // a second chain that changes more than the expiry is still refused (NEG-23)
    let mut other = renewed(&room, &link, r.now_s() + 40 * 86_400);
    let kx2 = rand::<32>();
    let c = make_cert(&room.id, &link.cap_id, &link.pubk(), &kx2, 3, 0, r.now_s() + 40 * 86_400, 1, &room.admin.sk);
    other.chain = [&[1u8][..], &c].concat();
    assert!(room.connect(&other).await.is_err(), "a chain with another kx key for the cap_id");
    // a View link (role 1) is not renewable
    let view = room.member_opts(1, 0, r.now_s() + 86_400, 1);
    drop(room.connect(&view).await.expect("view joins"));
    assert!(room.connect(&renewed(&room, &view, r.now_s() + 30 * 86_400)).await.is_err(), "a View link's cert is not renewed");
}
