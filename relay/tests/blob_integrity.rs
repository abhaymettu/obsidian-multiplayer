//! KILL-10 relay half (SPEC 5.12, 5.15): signed URL expiry and replay, length mismatch, streamed I/O,
//! and B10 request authentication with the content hash header.
mod common;
use common::*;

fn url_of(v: &serde_json::Value) -> String {
    v["url"].as_str().unwrap().to_string()
}

async fn presign(r: &Relay, room: &TRoom, m: &Member, kind: &str, blob: &[u8; 16], size: Option<u64>) -> reqwest::Response {
    let path = format!("/v1/rooms/{}/blobs/presign-{kind}", b64u(&room.id));
    let body = match size {
        Some(s) => format!("{{\"blob_id\":\"{}\",\"size\":{s}}}", b64u(blob)),
        None => format!("{{\"blob_id\":\"{}\"}}", b64u(blob)),
    };
    http_send(&r.http, m, "POST", &path, r.now_s(), body.into_bytes()).await
}

#[tokio::test]
async fn signed_urls_expiry_replay_length_and_streaming() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let link = room.link();
    let http = reqwest::Client::new();
    let blob_id: [u8; 16] = rand();
    let size: usize = 20 * 1024 * 1024 + 17;
    let data: Vec<u8> = (0..size).map(|i| (i * 31 % 251) as u8).collect();
    // READ cannot presign a PUT.
    assert_eq!(presign(&r, &room, &link, "put", &blob_id, Some(size as u64)).await.status(), 403);
    let v: serde_json::Value = presign(&r, &room, &bob, "put", &blob_id, Some(size as u64)).await.bytes().await.map(|b| serde_json::from_slice(&b).unwrap()).unwrap();
    let put = url_of(&v);
    // Tampered signature: 403.
    let bad = format!("{}x", &put[..put.len() - 1]);
    assert_eq!(http.put(format!("{}{bad}", r.http)).body(data.clone()).send().await.unwrap().status(), 403);
    // Length mismatch: 400 and nothing stored.
    assert_eq!(http.put(format!("{}{put}", r.http)).body(data[..size - 1].to_vec()).send().await.unwrap().status(), 400);
    // Streamed upload of the exact size: 201.
    let stream = futures_util::stream::iter(data.chunks(1 << 20).map(|c| Ok::<_, std::io::Error>(c.to_vec())).collect::<Vec<_>>());
    let st = http.put(format!("{}{put}", r.http)).header("content-length", size.to_string()).body(reqwest::Body::wrap_stream(stream)).send().await.unwrap().status();
    assert_eq!(st, 201);
    // Replay of the same PUT URL: refused (409 exists or 403 consumed).
    let st = http.put(format!("{}{put}", r.http)).body(data.clone()).send().await.unwrap().status();
    assert!(st == 409 || st == 403, "{st}");
    // A second presign for the same blob id: 409.
    assert_eq!(presign(&r, &room, &bob, "put", &blob_id, Some(4)).await.status(), 409);
    // READ may presign a GET; the body streams back byte-identical.
    let g: serde_json::Value = presign(&r, &room, &link, "get", &blob_id, None).await.bytes().await.map(|b| serde_json::from_slice(&b).unwrap()).unwrap();
    let get = url_of(&g);
    let got = http.get(format!("{}{get}", r.http)).send().await.unwrap();
    assert_eq!(got.status(), 200);
    assert_eq!(got.bytes().await.unwrap().len(), size);
    let got = http.get(format!("{}{get}", r.http)).send().await.unwrap().bytes().await.unwrap();
    assert!(got[..] == data[..], "bytes differ");
    // A GET URL does not authorise a PUT on the same path.
    assert_eq!(http.put(format!("{}{get}", r.http)).body(vec![1]).send().await.unwrap().status(), 403);
    // Expiry: the URL dies after 300 s.
    r.advance_ms(301_000);
    assert_eq!(http.get(format!("{}{get}", r.http)).send().await.unwrap().status(), 403);
    // Unknown blob: 404 on presign-get.
    assert_eq!(presign(&r, &room, &link, "get", &rand(), None).await.status(), 404);
}

#[tokio::test]
async fn http_auth_content_hash_ts_and_replay() {
    let r = Relay::inproc().await;
    let room = r.create_room().await;
    let bob = room.member(3);
    let id: [u8; 16] = rand();
    let path = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&id));
    let http = reqwest::Client::new();
    let body = rand::<32>().repeat(4);
    // Signed for one body, sent with another: the content hash check refuses it (400) and stores nothing.
    let mut rq = http.put(format!("{}{path}", r.http));
    for (k, v) in http_auth(&bob, "PUT", &path, r.now_s(), &body) {
        rq = rq.header(k, v);
    }
    let mut other = body.clone();
    other[3] ^= 1;
    assert_eq!(rq.body(other).send().await.unwrap().status(), 400);
    // Missing content header: 401.
    let mut rq = http.put(format!("{}{path}", r.http));
    for (k, v) in http_auth(&bob, "PUT", &path, r.now_s(), &body) {
        if k != "x-obre1-content-sha256" {
            rq = rq.header(k, v);
        }
    }
    assert_eq!(rq.body(body.clone()).send().await.unwrap().status(), 401);
    // ts more than 300 s off: 401.
    assert_eq!(http_send(&r.http, &bob, "PUT", &path, r.now_s() - 301, body.clone()).await.status(), 401);
    // Good request, then the exact same signed request again: replay refused. (A ts of its own: the
    // 400 above was authenticated with now_s(), so its (cap_id, ts, sig) is already remembered.)
    let hs = http_auth(&bob, "PUT", &path, r.now_s() - 2, &body);
    let send = |hs: &Vec<(&'static str, String)>| {
        let mut rq = http.put(format!("{}{path}", r.http));
        for (k, v) in hs {
            rq = rq.header(*k, v);
        }
        rq.body(body.clone()).send()
    };
    assert_eq!(send(&hs).await.unwrap().status(), 201);
    assert_eq!(send(&hs).await.unwrap().status(), 401);
    // COMMENT role cannot upload a checkpoint.
    let cm = room.member(2);
    let p2 = format!("/v1/rooms/{}/checkpoints/{}", b64u(&room.id), b64u(&rand::<16>()));
    assert_eq!(http_send(&r.http, &cm, "PUT", &p2, r.now_s(), body.clone()).await.status(), 403);
    // GET reads it back.
    let got = http_send(&r.http, &bob, "GET", &path, r.now_s(), vec![]).await;
    assert_eq!(got.bytes().await.unwrap().to_vec(), body);
}
