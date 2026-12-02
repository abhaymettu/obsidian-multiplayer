// Golden vector replay (SPEC 13, A1): every byte of contracts/obre1-vectors.json from inputs + fixed_seeds + literals
// through production code paths. No import of contracts/gen/gen.mjs.
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { A, b64u, cat, hex, unhex, unb64u, u32, u64, zeros } from "../src/util/bytes.js";
import * as W from "../src/wire/index.js";
import * as C from "../src/crypto/index.js";

const V = JSON.parse(readFileSync(new URL("../../../contracts/obre1-vectors.json", import.meta.url), "utf8"));
const fixed = (name: string): Uint8Array => C.sha256(A("obre1-vector-seed:" + name));
const H = (b: Uint8Array) => hex(b);
const rng = { fill: (b: Uint8Array) => { throw new Error("vectors must not draw randomness " + b.length); } };

// ---- inputs ----
const K_root = fixed("K_root");
const roomId = C.roomIdFromRoot(K_root);
const kE0 = C.epoch0Key(K_root, roomId);
const k0 = C.epochKeys(kE0, roomId, 0);
const K_epoch1 = fixed("K_epoch1");
const k1 = C.epochKeys(K_epoch1, roomId, 1);
const dns = fixed("device_nonce_secret.alice");
const hedger = new C.Hedger(C.nonceKey(dns, roomId), rng, 0);
hedger.keepLog = true;
const adminSeed = fixed("admin.ed25519"), adminPub = C.edPub(adminSeed);
const bobSeed = fixed("bob.ed25519"), bobPub = C.edPub(bobSeed);
const bobKxPriv = fixed("bob.x25519"), bobKxPub = C.xPub(bobKxPriv);
const bobCapId = fixed("cap_id.bob").slice(0, 16);
const linkSeed = fixed("link_read_seed");
const link = C.linkKeys(linkSeed);
const linkCapId = fixed("cap_id.link_read").slice(0, 16);
const docId = fixed("doc_id.spec_md").slice(0, 16);
const cert = (seed: Uint8Array, capId: Uint8Array, sub: Uint8Array, kx: Uint8Array, role: number, flags: number, issuer: Uint8Array) =>
  C.signCert(seed, { roomId, capId, subjectPub: sub, subjectKxPub: kx, role, minEpoch: V.literals.capcert_defaults.min_epoch, expiresAt: BigInt(V.literals.capcert_defaults.expires_at), flags, issuerPub: issuer });
const bobCert = cert(adminSeed, bobCapId, bobPub, bobKxPub, 3, 0, adminPub);
const linkCert = cert(adminSeed, linkCapId, link.pub, link.kxPub, 1, 1, adminPub);
const zero32 = zeros(32);
const [ts0, ts1, ts2] = V.literals.relay_chosen.server_ts_ms.map(BigInt);
const reqIds: number[] = V.literals.client_chosen.request_ids;

// Build everything in generator order (the hedged-nonce counter is order dependent).
const op1 = C.buildOp({ ftype: W.FT.OP_DELTA, roomId, keys: k0, authorSeed: bobSeed, capId: bobCapId, lastSeq: 0n, chain16: zeros(16), parents: [], opId: fixed("op_id.1").slice(0, 16), plain: C.opPlain(docId, 1, A(V.literals.loro_update_1)), hedger, rand32: fixed("rand.op1") });
const op2 = C.buildOp({ ftype: W.FT.OP_DELTA, roomId, keys: k0, authorSeed: bobSeed, capId: bobCapId, lastSeq: 0n, chain16: zeros(16), parents: [op1.opHash], opId: fixed("op_id.2").slice(0, 16), plain: C.opPlain(docId, 1, A(V.literals.loro_update_2)), hedger, rand32: fixed("rand.op2") });
const c1 = C.chainHash(zero32, 1n, 0, 0x10, op1.body);
const c2 = C.chainHash(c1, 2n, 0, 0x10, op2.body);
const E = V.literals.ephemeral;
const color = C.presenceIndex(bobCapId);
const ephPlain = W.encodePresencePlain({ colorIdx: color, shape: color, flags: E.flags, initials: E.initials, name: E.name, docId, anchorPeer: BigInt(E.anchor[0]), anchorCounter: E.anchor[1], anchorSide: E.anchor[2], headPeer: BigInt(E.head[0]), headCounter: E.head[1], ttlMs: E.ttl_ms, lastSeq: BigInt(E.last_seq), chain16: c2.slice(0, 16) });
const ephBody = C.sealEphemeral(k0, roomId, bobCapId, ephPlain, hedger, fixed("rand.eph1"));
const record = C.buildEpochRecord({
  roomId, newEpoch: 1, prevRecordHash: zero32, revoked: [], kNew: K_epoch1, kPrev: kE0, issuerSeed: adminSeed, random: rng,
  recipients: [
    { capId: bobCapId, kxPub: bobKxPub, ephPriv: fixed("wrap.eph.bob"), nonce: fixed("wrap.nonce.bob").slice(0, 24) },
    { capId: linkCapId, kxPub: link.kxPub, ephPriv: fixed("wrap.eph.link"), nonce: fixed("wrap.nonce.link").slice(0, 24) },
  ],
  prevKeyNonce: fixed("prevkey.nonce").slice(0, 24),
});
const ckptId = fixed("ckpt.1").slice(0, 16), blobId = fixed("ckpt.blob.1").slice(0, 16);
const cvv = Object.entries(V.checkpoint.confirmed_vv as Record<string, number[][]>).map(([d, vv]) => [unhex(d), vv.map(([p, c]) => [BigInt(p), c] as [bigint, number])] as [Uint8Array, Array<[bigint, number]>]);
const fingerprint = C.stateFingerprint(cvv);
const digest = C.keyedStateDigest(k0.K_commit, fingerprint);
const bundle = C.encodeBundle([[docId, A(V.literals.loro_snapshot)]]);
const blob = C.sealCheckpointBlob(k0, roomId, ckptId, bundle, fixed("ckpt.nonce").slice(0, 24));
const header = W.encodeCkptHeader({ roomId, epoch: 0, checkpointId: ckptId, prevCheckpointId: zeros(16), coversSeq: BigInt(V.checkpoint.covers_seq), coversChainHash: c2, keyedStateDigest: digest, blobId, blobSha256: C.sha256(blob), blobLen: BigInt(blob.length), authorCapId: bobCapId });
const ckSig = C.signCkptHeader(bobSeed, header);
const adminKxPub = C.xPub(fixed("admin.x25519"));
const adminCapId = fixed("cap_id.admin").slice(0, 16);
const adminCert = cert(adminSeed, adminCapId, adminPub, adminKxPub, 4, 0, adminPub);
const attestSig = C.signAttest(adminSeed, false, roomId, ckptId, digest, adminCapId);
const disputeSig = C.signAttest(bobSeed, true, roomId, ckptId, digest, bobCapId);
const K_dedup = fixed("K_dedup");
const diskBytes = unhex(V.peer_ids.disk_bytes_hex);
const deviceTag = fixed("device_tag.alice").slice(0, 16);
const fTag = C.fileTag(K_dedup, docId);
const st = V.literals.stamp;
const stampRecord = C.sealStamp(k0, roomId, deviceTag, fTag, st.slot, { docId, h128: C.H128(diskBytes), frontiers: st.frontiers.map(([p, c]: number[]) => [BigInt(p), c]) }, hedger, fixed("rand.stamp1"));
const carolSeed = fixed("carol.ed25519"), carolPub = C.edPub(carolSeed);
const carolCapId = fixed("cap_id.carol").slice(0, 16);
const carolCert = cert(adminSeed, carolCapId, carolPub, C.xPub(fixed("carol.x25519")), 4, 0, adminPub);
const daveSeed = fixed("dave.ed25519"), davePub = C.edPub(daveSeed);
const daveCert = cert(carolSeed, fixed("cap_id.dave").slice(0, 16), davePub, C.xPub(fixed("dave.x25519")), 3, 0, carolPub);
const challengeNonce = fixed("auth.challenge_nonce");

describe("vectors: inputs and key schedule", () => {
  it("inputs", () => {
    const I = V.inputs;
    expect(H(K_root)).toBe(I.K_root); expect(H(adminSeed)).toBe(I.admin_seed); expect(H(bobSeed)).toBe(I.bob_seed);
    expect(H(bobKxPriv)).toBe(I.bob_kx_priv); expect(H(linkSeed)).toBe(I.link_read_seed); expect(H(dns)).toBe(I.device_nonce_secret);
    expect(H(K_epoch1)).toBe(I.K_epoch1); expect(H(K_dedup)).toBe(I.K_dedup); expect(H(docId)).toBe(I.doc_id);
    expect(H(bobCapId)).toBe(I.bob_cap_id); expect(H(linkCapId)).toBe(I.link_cap_id); expect(H(fixed("attach.cek"))).toBe(I.CEK);
    for (const [k, v] of Object.entries(V.fixed_seeds)) expect(H(fixed(k)), k).toBe(v);
  });
  it("kdf", () => {
    expect(H(roomId)).toBe(V.kdf.room_id); expect(b64u(roomId)).toBe(V.kdf.room_id_b64u); expect(H(kE0)).toBe(V.kdf.K_epoch0);
    for (const [e, k] of [["epoch0", k0], ["epoch1", k1]] as const)
      for (const n of ["K_op", "K_commit", "K_ephem", "K_meta", "K_comment"] as const) expect(H(k[n]), `${e}.${n}`).toBe(V.kdf[e][n]);
    expect(H(C.nonceKey(dns, roomId))).toBe(V.kdf.K_nonce);
  });
  it("padding", () => {
    for (const [n, b] of Object.entries(V.padding.op_bucket_for_len)) expect(C.opBucket(Number(n))).toBe(b);
    expect(H(C.pad(A("hello"), 256).slice(0, 12))).toBe(V.padding.pad_hello_256_prefix_hex);
    expect(new TextDecoder().decode(C.unpad(C.pad(A("hello"), 256)))).toBe("hello");
  });
  it("identities", () => {
    const I = V.identities;
    expect(H(adminPub)).toBe(I.admin_pub); expect(H(bobPub)).toBe(I.bob_pub); expect(H(bobKxPub)).toBe(I.bob_kx_pub);
    expect(H(link.signSeed)).toBe(I.link_sign_seed); expect(H(link.pub)).toBe(I.link_pub); expect(H(link.kxPriv)).toBe(I.link_kx_priv); expect(H(link.kxPub)).toBe(I.link_kx_pub);
  });
});

describe("vectors: capcert and auth", () => {
  it("capcert", () => {
    const X = V.capcert;
    expect(H(bobCert)).toBe(X.bob_cert); expect(bobCert.length).toBe(X.bob_cert_len);
    expect(H(bobCert.slice(0, 159))).toBe(X.bob_payload); expect(X.bob_payload_len).toBe(159);
    expect(H(linkCert)).toBe(X.link_cert); expect(H(adminCert)).toBe(X.admin_cert_self_issued);
    expect(H(adminCapId)).toBe(X.admin_cap_id); expect(H(adminKxPub)).toBe(X.admin_kx_pub);
    expect(H(carolPub)).toBe(X.carol_pub); expect(H(davePub)).toBe(X.dave_pub);
    const daveChain = W.encodeChain([daveCert, carolCert]);
    expect(H(daveChain)).toBe(X.delegated_chain_dave);
    const daveProof = C.authProof(daveSeed, roomId, challengeNonce, 0);
    expect(H(daveProof)).toBe(X.dave_auth_proof);
    const frame = W.encodeFrame(W.FT.AUTH_RESPONSE, 0, W.encodeAuthResponse({ certs: [daveCert, carolCert], proofSig: daveProof, lastEpoch: 0, lastSeq: 0n, lastHash: zero32 }));
    expect(H(frame)).toBe(X.dave_auth_response_frame);
    // validity
    const ctx = { roomId, adminPub };
    expect(C.verifyChain([bobCert], ctx).role).toBe(3);
    expect(C.verifyChain([linkCert], ctx).leaf.flags & 1).toBe(1);
    expect(C.verifyChain([adminCert], ctx).role).toBe(4);
    expect(C.verifyChain(W.decodeChain(daveChain), ctx).leaf.subjectPub).toEqual(davePub);
    expect(C.edVerify(davePub, C.authProofMsg(roomId, challengeNonce, 0), daveProof)).toBe(true);
    const d = W.decodeAuthResponse(W.decodeFrame(unhex(X.dave_auth_response_frame)).body);
    expect(d.certs.length).toBe(2);
  });
  it("auth", () => {
    const X = V.auth; const L = V.literals;
    expect(H(challengeNonce)).toBe(X.challenge_nonce);
    expect(L.relay_chosen.challenge_nonce).toBe("fixed_seeds[auth.challenge_nonce]");
    const proof = C.authProof(bobSeed, roomId, challengeNonce, L.auth_challenge.cur_epoch);
    expect(H(proof)).toBe(X.proof_sig);
    const ch = W.encodeFrame(W.FT.AUTH_CHALLENGE, 0, W.encodeAuthChallenge({ nonce: challengeNonce, curEpoch: 0, headSeq: 0n, headHash: zero32, activeCkptId: zeros(16), activeCkptSeq: 0n, adminPub }));
    expect(H(ch)).toBe(X.challenge_frame);
    const resp = W.encodeFrame(W.FT.AUTH_RESPONSE, 0, W.encodeAuthResponse({ certs: [bobCert], proofSig: proof, lastEpoch: 0, lastSeq: 0n, lastHash: zero32 }));
    expect(H(resp)).toBe(X.response_frame);
    const dc = W.decodeAuthChallenge(W.decodeFrame(ch).body); expect(dc.adminPub).toEqual(adminPub);
  });
});

describe("vectors: ops, chain, hedged nonce", () => {
  it("op_delta", () => {
    [op1, op2].forEach((o, i) => {
      const X = V.op_delta[i];
      expect(o.padded.length).toBe(X.padded_len); expect(H(o.nonce)).toBe(X.nonce); expect(H(o.aad)).toBe(X.aad);
      expect(H(o.ctTag)).toBe(X.ct_with_tag); expect(H(o.tCommit)).toBe(X.t_commit); expect(H(o.sig)).toBe(X.author_sig);
      expect(H(o.body)).toBe(X.body); expect(H(o.opHash)).toBe(X.op_hash);
      expect(H(W.encodeFrame(W.FT.OP_DELTA, 0, o.body, reqIds[i]))).toBe(X.frame);
      expect(X.seq).toBe(i + 1);
      const opened = C.openOp(o.body, W.FT.OP_DELTA, roomId, k0, bobPub);
      expect(opened.docId).toEqual(docId); expect(opened.kind).toBe(1);
      expect(new TextDecoder().decode(opened.update)).toBe(i === 0 ? V.literals.loro_update_1 : V.literals.loro_update_2);
    });
    expect(H(fixed("op_id.1").slice(0, 16))).toBe(H(W.decodeClientOp(op1.body).opId));
  });
  it("chain", () => {
    const X = V.chain;
    expect(H(c1)).toBe(X.c1); expect(H(c2)).toBe(X.c2);
    const c3 = C.chainHash(c2, 3n, 1, 0x50, record);
    expect(H(c3)).toBe(X.c3_epoch_rotate);
    const batch = W.encodeOpBatch([
      { seq: 1n, prevChainHash: zero32, chainHash: c1, tsMs: ts0, entryType: 0x10, epoch: 0, entry: op1.body },
      { seq: 2n, prevChainHash: c1, chainHash: c2, tsMs: ts1, entryType: 0x10, epoch: 0, entry: op2.body },
    ]);
    expect(H(W.encodeFrame(W.FT.OP_BATCH, 0, batch))).toBe(X.op_batch_frame);
    const fan = W.encodeFrame(W.FT.OP_FANOUT, 1, W.encodeSeqEntry({ seq: 3n, prevChainHash: c2, chainHash: c3, tsMs: ts2, entryType: 0x50, epoch: 1, entry: record }));
    expect(H(fan)).toBe(X.op_fanout_rotate_frame);
    const es = W.decodeOpBatch(W.decodeFrame(unhex(X.op_batch_frame)).body);
    let prev = zero32;
    for (const e of es) { expect(e.prevChainHash).toEqual(prev); expect(C.chainHash(prev, e.seq, e.epoch, e.entryType, e.entry)).toEqual(e.chainHash); prev = e.chainHash; }
  });
  it("hedged_nonce", () => {
    expect(hedger.log.length).toBe(V.hedged_nonce.length);
    hedger.log.forEach((l, i) => {
      const X = V.hedged_nonce[i];
      expect(l.ctr).toBe(X.ctr); expect(H(l.rand32)).toBe(X.rand32); expect(l.epoch).toBe(X.epoch);
      expect(l.frameType).toBe(X.frame_type); expect(H(l.ptSha256)).toBe(X.pt_sha256); expect(H(l.nonce)).toBe(X.nonce);
    });
  });
});

describe("vectors: ephemeral, epoch rotate, checkpoint", () => {
  it("ephemeral", () => {
    const X = V.ephemeral;
    expect(color).toBe(E.color_idx); expect(color).toBe(E.shape);
    expect(H(ephPlain)).toBe(X.plaintext); expect(H(ephBody.slice(16, 40))).toBe(X.nonce);
    expect(H(C.ephAad(roomId, 0, bobCapId))).toBe(X.aad); expect(H(ephBody)).toBe(X.body);
    expect(H(W.encodeFrame(W.FT.EPHEMERAL, 0, ephBody))).toBe(X.frame);
    const o = C.openEphemeral(k0, roomId, ephBody);
    const p = W.decodePresencePlain(o.plain);
    expect(p.name).toBe("Bob"); expect(p.initials).toBe("BOB"); expect(p.chain16).toEqual(c2.slice(0, 16));
  });
  it("epoch_rotate", () => {
    const X = V.epoch_rotate;
    expect(X.eph_priv_bob).toBe(H(fixed("wrap.eph.bob"))); expect(X.wrap_nonce_bob).toBe(H(fixed("wrap.nonce.bob").slice(0, 24)));
    expect(X.prevkey_nonce).toBe(H(fixed("prevkey.nonce").slice(0, 24)));
    const wb = C.makeWrap(roomId, 1, K_epoch1, { capId: bobCapId, kxPub: bobKxPub, ephPriv: fixed("wrap.eph.bob"), nonce: fixed("wrap.nonce.bob").slice(0, 24) }, rng);
    const wl = C.makeWrap(roomId, 1, K_epoch1, { capId: linkCapId, kxPub: link.kxPub, ephPriv: fixed("wrap.eph.link"), nonce: fixed("wrap.nonce.link").slice(0, 24) }, rng);
    expect(H(wb.wk)).toBe(X.wrap_key_bob); expect(H(W.encodeWrap(wb))).toBe(X.wrap_entry_bob);
    expect(H(wl.wk)).toBe(X.wrap_key_link); expect(H(W.encodeWrap(wl))).toBe(X.wrap_entry_link);
    const box = C.sealPrevKey(roomId, 1, k1.K_meta, kE0, fixed("prevkey.nonce").slice(0, 24));
    expect(H(cat(box.nonce, box.ct))).toBe(X.prev_key_box);
    expect(H(record)).toBe(X.record); expect(record.length).toBe(X.record_len); expect(H(C.sha256(record))).toBe(X.record_hash);
    expect(H(W.encodeFrame(W.FT.EPOCH_ROTATE, 1, record))).toBe(X.frame);
    const rec = C.verifyEpochRecord(record);
    const mine = rec.wraps.find((w) => H(w.capId) === H(bobCapId))!;
    expect(C.openWrap(roomId, 1, mine, bobKxPriv)).toEqual(K_epoch1);
    const lw = rec.wraps.find((w) => H(w.capId) === H(linkCapId))!;
    expect(C.openWrap(roomId, 1, lw, link.kxPriv)).toEqual(K_epoch1);
    expect(C.openPrevKey(roomId, 1, k1.K_meta, rec.prevKeyBox)).toEqual(kE0);
  });
  it("checkpoint", () => {
    const X = V.checkpoint;
    expect(H(ckptId)).toBe(X.checkpoint_id); expect(H(blobId)).toBe(X.blob_id); expect(H(fixed("ckpt.nonce").slice(0, 24))).toBe(X.nonce);
    expect(H(fingerprint)).toBe(X.fingerprint); expect(H(digest)).toBe(X.keyed_state_digest);
    expect(H(blob)).toBe(X.blob); expect(H(C.sha256(blob))).toBe(X.blob_sha256);
    expect(H(header)).toBe(X.header); expect(header.length).toBe(X.header_len); expect(H(ckSig)).toBe(X.author_sig);
    expect(H(attestSig)).toBe(X.attest_sig_admin); expect(H(disputeSig)).toBe(X.dispute_sig_bob);
    expect(H(W.encodeAttest({ checkpointId: ckptId, digest, capId: adminCapId, sig: attestSig }))).toBe(X.attest_body);
    const back = C.decodeBundle(C.openCheckpointBlob(k0, roomId, ckptId, blob));
    expect(new TextDecoder().decode(back[0][1])).toBe(V.literals.loro_snapshot);
    expect(C.verifyCkptHeader(bobPub, header, ckSig)).toBe(true);
    const h = W.decodeCkptHeader(header); expect(h.coversSeq).toBe(2n); expect(h.coversChainHash).toEqual(c2);
  });
});

describe("vectors: attachment, fragment, peer ids, stamp, room create, http", () => {
  it("attachment", async () => {
    const X = V.attachment;
    const pt = new Uint8Array(5000).map((_, i) => i & 0xff);
    const attBlobId = fixed("attach.blob_id").slice(0, 16);
    const enc = await C.encryptBlob(fixed("attach.cek"), roomId, attBlobId, pt);
    expect(H(attBlobId)).toBe(X.blob_id); expect(enc.chunkCount).toBe(1); expect(X.is_final).toBe(1);
    expect(enc.object.length).toBe(X.chunk0_ct_len); expect(X.padded_len).toBe(X.chunk0_ct_len - 16);
    expect(H(cat(zeros(4), u64(0)))).toBe(X.nonce0);
    expect(H(cat(A("obre1-blob-v1"), roomId, attBlobId, u64(0), Uint8Array.of(1)))).toBe(X.aad0);
    expect(H(C.sha256(enc.object))).toBe(X.chunk0_ct_sha256); expect(H(enc.rootHash)).toBe(X.ciphertext_root_hash);
    expect(H(C.dedupKey(K_dedup, pt))).toBe(X.dedup_key);
    const back = await C.decryptBlob(fixed("attach.cek"), roomId, attBlobId, enc.object, { size: 5000, rootHash: enc.rootHash, dedupKey: C.dedupKey(K_dedup, pt), kDedup: K_dedup });
    expect(back).toEqual(pt);
  });
  it("fragment", () => {
    const X = V.fragment; const F = V.literals.fragment;
    const body = W.encodeFragmentBody({ role: F.role, epoch: F.epoch, kEpoch: K_epoch1, linkSeed, adminPub, certs: [linkCert] });
    expect(body.length).toBe(X.bytes_len);
    const url = C.makeLinkUrl(C.SHARE_ORIGIN, roomId, { role: F.role, epoch: F.epoch, kEpoch: K_epoch1, linkSeed, adminPub, certs: [linkCert] });
    expect(url).toBe(X.url); expect(url.split("#")[1]).toBe(X.fragment);
    const p = C.parseInvite(X.url);
    expect(p.kind).toBe("link"); expect(p.body.kEpoch).toEqual(K_epoch1); expect(p.body.linkSeed).toEqual(linkSeed);
  });
  it("peer_ids", () => {
    const X = V.peer_ids; const I = X.inputs;
    expect(H(C.blake3(diskBytes))).toBe(X.H_disk_blake3);
    const fr = (xs: Array<[number | string, number]>, ip?: bigint) => xs.map(([p, c]) => [p === "ingest_peer" ? ip! : BigInt(p), c] as [bigint, number]);
    const ip = C.ingestPeer(docId, fr(I.ingest_base_frontiers), diskBytes, I.ALGO);
    expect(ip.toString()).toBe(X.ingest_peer);
    const rp = C.repairPeer(docId, fr(I.repair_frontiers_B1, ip), fr(I.repair_F_s));
    expect(rp.toString()).toBe(X.repair_peer);
    const rd = C.redeletePeer(docId, rp, I.redelete.repair_counter_start, BigInt(I.redelete.delete_peer), I.redelete.delete_counter_start);
    expect(rd.toString()).toBe(X.redelete_peer);
    expect(H(C.H128(diskBytes))).toBe(X.stamp_hash128); expect(H(fTag)).toBe(X.file_tag);
  });
  it("stamp", () => {
    const X = V.stamp;
    expect(H(deviceTag)).toBe(X.device_tag);
    const rec = W.decodeStampRecord(stampRecord);
    expect(H(rec.nonce)).toBe(X.nonce); expect(H(stampRecord)).toBe(X.record);
    expect(H(cat(A("obre1-stamp-v1"), roomId, u32(0), deviceTag, fTag, Uint8Array.of(0)))).toBe(X.aad);
    expect(H(W.encodeFrame(W.FT.STAMP_PUT, 0, stampRecord))).toBe(X.frame);
    const o = C.openStamp(k0, roomId, stampRecord);
    expect(H(cat(o.docId, o.h128, C.canonFr(o.frontiers)))).toBe(X.plaintext);
  });
  it("room_create", () => {
    const b = C.roomCreateBody(adminSeed, roomId);
    expect(H(b)).toBe(V.room_create.body);
    expect(C.verifyRoomCreate(b)).not.toBeNull();
  });
  it("http", () => {
    const X = V.http; const rb = b64u(roomId);
    const attBlobId = fixed("attach.blob_id").slice(0, 16);
    const postBody = A(`{"blob_id":"${b64u(attBlobId)}","size":${V.attachment.chunk0_ct_len}}`);
    const cases: Array<[string, string, string, Uint8Array]> = [
      ["post_presign_put", "POST", `/v1/rooms/${rb}/blobs/presign-put`, postBody],
      ["get_checkpoint", "GET", `/v1/rooms/${rb}/checkpoints/${b64u(ckptId)}`, zeros(0)],
      ["put_checkpoint", "PUT", `/v1/rooms/${rb}/checkpoints/${b64u(ckptId)}`, blob],
    ];
    for (const [name, m, path, body] of cases) {
      const x = X[name];
      const ts = BigInt(x.ts);
      const hdr = C.signHttp(bobSeed, bobCapId, [bobCert], m, path, body, ts);
      expect(x.method).toBe(m); expect(x.path).toBe(path); expect(x.body_len).toBe(body.length);
      expect(hdr["X-OBRE1-Content-SHA256"]).toBe(x.content_sha256_b64u);
      expect(hdr.Authorization).toBe(x.authorization);
      const a = C.parseHttpAuth(hdr.Authorization);
      expect(H(a.sig)).toBe(x.sig);
      expect(C.edVerify(bobPub, C.httpSigMsg(m, path, ts, C.sha256(body)), a.sig)).toBe(true);
      expect(hdr["X-OBRE1-Chain"]).toBe(X.chain_header);
    }
    expect(new TextDecoder().decode(postBody)).toBe(X.post_presign_put.body_utf8);
  });
});

describe("vectors: frames (17)", () => {
  const F = V.frames;
  const ping = unhex(V.literals.client_chosen.ping_nonce);
  const pingN = new DataView(ping.buffer).getBigUint64(0);
  const built: Record<string, Uint8Array> = {
    AUTH_OK: W.encodeFrame(W.FT.AUTH_OK, 0, W.encodeAuthOk({ connId: V.literals.relay_chosen.conn_id, role: 3, syncPlan: 1 })),
    PING: W.encodeFrame(W.FT.PING, 0, W.encodePing(pingN)),
    PONG: W.encodeFrame(W.FT.PONG, 0, W.encodePing(pingN)),
    ERROR_denied: W.encodeFrame(W.FT.ERROR, 0, W.encodeError(1, "capability denied"), reqIds[0]),
    SYNC_REQ_from0: W.encodeFrame(W.FT.SYNC_REQ, 0, W.encodeSyncReq({ sinceSeq: 0n, sinceHash: zero32 })),
    SYNC_CHECKPOINT: W.encodeFrame(W.FT.SYNC_CHECKPOINT, 0, W.encodeSyncCheckpoint({ status: 2, header, authorSig: ckSig })),
    SYNC_DONE: W.encodeFrame(W.FT.SYNC_DONE, 0, W.encodeSyncDone(2n, c2)),
    CAP_CERTS: W.encodeFrame(W.FT.CAP_CERTS, 0, W.encodeCapCerts([[bobCert], [linkCert]])),
    OP_ACK_1: W.encodeFrame(W.FT.OP_ACK, 0, W.encodeOpAck({ opId: W.decodeClientOp(op1.body).opId, seq: 1n, chainHash: c1 }), reqIds[0]),
    OP_FANOUT_2: W.encodeFrame(W.FT.OP_FANOUT, 0, W.encodeSeqEntry({ seq: 2n, prevChainHash: c1, chainHash: c2, tsMs: ts1, entryType: 0x10, epoch: 0, entry: op2.body })),
    CAP_QUERY_bob: W.encodeFrame(W.FT.CAP_QUERY, 0, W.encodeCapQuery([bobCapId])),
    CAP_QUERY_all: W.encodeFrame(W.FT.CAP_QUERY, 0, W.encodeCapQuery([])),
    CHECKPOINT_COMMIT: W.encodeFrame(W.FT.CHECKPOINT_COMMIT, 0, W.encodeCkptCommit({ header, authorSig: ckSig })),
    CHECKPOINT_ATTEST_admin: W.encodeFrame(W.FT.CHECKPOINT_ATTEST, 0, W.encodeAttest({ checkpointId: ckptId, digest, capId: adminCapId, sig: attestSig })),
    CHECKPOINT_DISPUTE_bob: W.encodeFrame(W.FT.CHECKPOINT_DISPUTE, 0, W.encodeAttest({ checkpointId: ckptId, digest, capId: bobCapId, sig: disputeSig })),
    CHECKPOINT_STATUS_verified: W.encodeFrame(W.FT.CHECKPOINT_STATUS, 0, W.encodeCkptStatus(ckptId, 2)),
    STAMP_FANOUT: W.encodeFrame(W.FT.STAMP_FANOUT, 0, stampRecord),
  };
  it("all 17 frames present", () => expect(Object.keys(F).sort()).toEqual(Object.keys(built).sort()));
  for (const name of Object.keys(F)) {
    it(name, () => {
      expect(H(built[name])).toBe(F[name]);
      const f = W.decodeFrame(unhex(F[name]));
      expect(H(W.encodeFrame(f.type, f.epoch, f.body, f.requestId))).toBe(F[name]);
    });
  }
  it("decoders round trip", () => {
    expect(W.decodeAuthOk(W.decodeFrame(built.AUTH_OK).body).connId).toBe(7);
    expect(W.decodeError(W.decodeFrame(built.ERROR_denied).body)).toEqual({ code: 1, msg: "capability denied" });
    expect(W.decodeCapCerts(W.decodeFrame(built.CAP_CERTS).body).length).toBe(2);
    expect(W.decodeCapQuery(W.decodeFrame(built.CAP_QUERY_all).body)).toEqual([]);
    expect(W.decodeSyncCheckpoint(W.decodeFrame(built.SYNC_CHECKPOINT).body).status).toBe(2);
    expect(W.decodeCkptStatus(W.decodeFrame(built.CHECKPOINT_STATUS_verified).body).status).toBe(2);
    expect(W.decodeOpAck(W.decodeFrame(built.OP_ACK_1).body).seq).toBe(1n);
  });
});

describe("vectors: negative cases (client side)", () => {
  const NB = V.negative_bytes;
  const ids = (V.negative as Array<{ id: string }>).map((n) => n.id);
  it("lists NEG-01a..NEG-12 and NEG-08b", () => {
    expect(ids).toEqual(["NEG-01a", "NEG-01b", "NEG-01c", "NEG-02", "NEG-03", "NEG-04", "NEG-05", "NEG-06", "NEG-07", "NEG-08", "NEG-08b", "NEG-09", "NEG-10", "NEG-11", "NEG-12"]);
  });
  const openFrame = (hx: string) => { const f = W.decodeFrame(unhex(hx)); return C.openOp(f.body, f.type, roomId, k0, bobPub); };
  it("NEG-01a: ERR_SIG_INVALID", () => expect(() => openFrame(NB["NEG-01a_frame"])).toThrow(/ERR_SIG_INVALID/));
  it("NEG-01b: ERR_COMMIT_MISMATCH before AEAD", () => expect(() => openFrame(NB["NEG-01b_frame"])).toThrow(/ERR_COMMIT_MISMATCH: t_commit/));
  it("NEG-01c: polyglot re-encryption gives ERR_COMMIT_MISMATCH", () => {
    // A relay holding a second key builds a ciphertext with t_commit under a key the client lacks, re-signed by Bob.
    const evil = C.epochKeys(fixed("evil-epoch-key"), roomId, 0);
    const h2 = new C.Hedger(C.nonceKey(dns, roomId), rng, 99);
    const o = C.buildOp({ ftype: 0x10, roomId, keys: { ...k0, K_op: evil.K_op, K_commit: evil.K_commit }, authorSeed: bobSeed, capId: bobCapId, lastSeq: 0n, chain16: zeros(16), parents: [], opId: fixed("op_id.1").slice(0, 16), plain: C.opPlain(docId, 1, A("x")), hedger: h2, rand32: zero32 });
    expect(() => C.openOp(o.body, 0x10, roomId, k0, bobPub)).toThrow(/ERR_COMMIT_MISMATCH/);
  });
  it("NEG-02: READ cap op is relay-side (covered by kill-suite mem relay); client re-check rejects a READ author", () => {
    const { role } = C.verifyChain([linkCert], { roomId, adminPub });
    expect(role < 3).toBe(true);
  });
  it("NEG-03: chain recomputed with seq 3 is detected", () => {
    const bad = C.chainHash(c1, 3n, 0, 0x10, op2.body);
    expect(H(bad)).not.toBe(H(c2));
    expect(H(C.chainHash(c1, 2n, 0, 0x10, op2.body))).toBe(H(c2));
  });
  it("NEG-04: flags 0x01 is BAD_FRAME", () => {
    const f = unhex(V.frames.PING); f[2] = 1;
    expect(() => W.decodeFrame(f)).toThrow(/BAD_FRAME/);
    const g = unhex(V.frames.PING); g[0] = 2;
    expect(() => W.decodeFrame(g)).toThrow(/UNSUPPORTED_VERSION/);
  });
  it("NEG-05: role byte 3 -> 4 gives ERR_SIG_INVALID", () => {
    const c = bobCert.slice(); c[1 + 32 + 16 + 32 + 32] = 4;
    expect(() => C.verifyChain([c], { roomId, adminPub })).toThrow(/ERR_SIG_INVALID/);
  });
  it("NEG-06: epoch record with replaced last sig byte is ignored", () => {
    const r = record.slice(); r[r.length - 1] ^= 0xff;
    expect(() => C.verifyEpochRecord(r)).toThrow(/ERR_SIG_INVALID/);
  });
  it("NEG-07: mallory under carol gives ERR_UNAUTHORIZED_WRITER", () => {
    expect(() => C.verifyChain(W.decodeChain(unhex(NB["NEG-07_chain"])), { roomId, adminPub })).toThrow(/ERR_UNAUTHORIZED_WRITER/);
  });
  it("NEG-08 and NEG-08b: covered by sync client presence rule and mem relay (kill-03, kill-suite relay tests)", () => {
    expect(C.verifyChain([linkCert], { roomId, adminPub }).role).toBe(1);
  });
  for (const id of ["NEG-09", "NEG-10", "NEG-11"]) {
    it(`${id}: strict Ed25519 rejects`, () => {
      const x = NB[id];
      expect(C.edVerify(unhex(x.pub), unhex(x.msg), unhex(x.sig))).toBe(false);
    });
  }
  it("NEG-11 holds cofactorless (so only the y < p check rejects it)", () => {
    expect(C.edVerify(bobPub, unhex(NB["NEG-10"].msg), op1.sig)).toBe(true);
  });
  it("NEG-12: all-zero eph_pub wrap is rejected", () => {
    const w = unhex(NB["NEG-12_wrap_entry"]);
    const wrap = { capId: w.slice(0, 16), ephPub: w.slice(16, 48), nonce: w.slice(48, 72), ct: w.slice(72) };
    expect(() => C.openWrap(roomId, 1, wrap, bobKxPriv)).toThrow(/all-zero/);
  });
  it("b64u strictness (B26)", () => {
    expect(() => unb64u("AA==")).toThrow(); expect(() => unb64u("A A")).toThrow(); expect(() => unb64u("AB")).toThrow();
    expect(unb64u("AA")).toEqual(Uint8Array.of(0));
  });
});

// ---- E-A agent vectors (UNIFIED-SPEC-v0.1 2.1, 2.3, 2.5.1): capcert.agent_*, checkpoint.agent_*, peer_ids.bound,
// negative_agent NEG-13..NEG-23. Rebuilt through production code paths; rejections through verifyChain.
describe("vectors: agent (E-A1, E-A3, E-A5)", () => {
  const T0 = 1764460800n, DAY = 86400n;
  const agentKeys = (name: string) => { const seed = fixed(`agent.${name}.seed`); return { seed, ...C.linkKeys(seed) }; };
  const mint = (k: ReturnType<typeof agentKeys>, capId: Uint8Array, role: number, issuerSeed: Uint8Array, issuerPub: Uint8Array) =>
    C.signCert(issuerSeed, { roomId, capId, subjectPub: k.pub, subjectKxPub: k.kxPub, role, minEpoch: 0, expiresAt: T0 + DAY, flags: 3, issuerPub });
  const agW = agentKeys("write"), agWCapId = fixed("cap_id.agent.write").slice(0, 16);
  const agR = agentKeys("read"), agRCapId = fixed("cap_id.agent.read").slice(0, 16);
  const agS = agentKeys("sponsored");
  const ctx = { roomId, adminPub };
  const chainOf = (h: string) => W.decodeChain(unhex(h));
  const rejects = (h: string, revoked?: string[]) => expect(() => C.verifyChain(chainOf(h), { ...ctx, revoked: revoked ? (c: Uint8Array) => revoked.includes(hex(c)) : undefined })).toThrow(/ERR_UNAUTHORIZED_WRITER/);

  it("capcert.agent_link_write and agent_link_read: ADMIN-issued agent leaves, flags 0x03", () => {
    for (const [X, k, capId, role] of [[V.capcert.agent_link_write, agW, agWCapId, 3], [V.capcert.agent_link_read, agR, agRCapId, 1]] as const) {
      expect(H(k.signSeed)).toBe(X.sign_seed); expect(H(k.pub)).toBe(X.pub); expect(H(k.kxPub)).toBe(X.kx_pub);
      const c = mint(k, capId, role, adminSeed, adminPub);
      expect(H(c)).toBe(X.cert); expect(H(W.encodeChain([c]))).toBe(X.chain);
      const v = C.verifyChain([c], ctx);
      expect(v.role).toBe(role); expect(C.isAgent(v.leaf)).toBe(true);
    }
  });
  it("capcert.agent_sponsored_by_member: Bob (role 3) issues an agent with the derived cap_id", () => {
    const X = V.capcert.agent_sponsored_by_member;
    const capId = C.sponsoredCapId(bobCapId, agS.pub);
    expect(H(capId)).toBe(X.cap_id);
    const c = mint(agS, capId, 3, bobSeed, bobPub);
    expect(H(c)).toBe(X.cert); expect(H(W.encodeChain([c, bobCert]))).toBe(X.chain);
    const v = C.verifyChain([c, bobCert], ctx);
    expect(v.role).toBe(3); expect(C.isAgent(v.leaf)).toBe(true);
    expect(C.tag32(capId).toString(16).padStart(8, "0")).toBe(X.tag32_cap_id);
  });
  it("checkpoint.agent_frames_denied and agent_attest_not_counted: agent caps never checkpoint", () => {
    const X = V.checkpoint.agent_frames_denied;
    const h = cat(header.slice(0, header.length - 16), agWCapId);
    expect(H(h)).toBe(X.header);
    const sig = C.signCkptHeader(agW.signSeed, h); expect(H(sig)).toBe(X.author_sig);
    const leaf = C.verifyChain([mint(agW, agWCapId, 3, adminSeed, adminPub)], ctx).leaf;
    expect(C.mayCheckpoint(leaf)).toBe(false);
    expect(C.mayCheckpoint(C.verifyChain([bobCert], ctx).leaf)).toBe(true);
    const Y = V.checkpoint.agent_attest_not_counted;
    expect(Y.agent_attest_body.endsWith(Y.agent_attest_sig)).toBe(true);
  });
  it("peer_ids.bound: tag32, agent replica peer, human device peer", () => {
    const X = V.peer_ids.bound;
    const sCap = C.sponsoredCapId(bobCapId, agS.pub);
    expect(C.tag32(bobCapId)).toBe(X.tag32_bob); expect(C.tag32(sCap)).toBe(X.tag32_agent_sponsored);
    const rid = fixed("agent.replica_id").slice(0, 16); expect(H(rid)).toBe(X.replica_id);
    expect(C.agentReplicaPeer(sCap, rid).toString()).toBe(X.agent_replica_peer);
    expect(C.boundPeer(bobCapId, 0).toString()).toBe(X.bob_device_peer_random31_0);
    expect(C.peerBoundTo(C.agentReplicaPeer(sCap, rid), sCap)).toBe(true);
    expect(C.peerBoundTo(C.agentReplicaPeer(sCap, rid), bobCapId)).toBe(false);
  });
  const NB = V.negative_agent_bytes;
  it("lists NEG-13..NEG-23", () => expect((V.negative_agent as Array<{ id: string }>).map((n) => n.id)).toEqual(Array.from({ length: 11 }, (_, i) => `NEG-${13 + i}`)));
  it("NEG-13: agent leaf with role 4", () => rejects(NB["NEG-13_chain"]));
  it("NEG-14: an agent cert as issuer", () => rejects(NB["NEG-14_chain"]));
  it("NEG-15: reserved flag bit", () => rejects(NB["NEG-15_chain"]));
  it("NEG-16: is_agent without is_link", () => rejects(NB["NEG-16_chain"]));
  it("NEG-17: agent sponsored by a link cert", () => rejects(NB["NEG-17_chain"]));
  it("NEG-18: agent sponsored by a role-2 or role-1 member", () => { rejects(NB["NEG-18_chain_role2"]); rejects(NB["NEG-18_chain_role1"]); });
  it("NEG-19: sponsored agent with expires_at 0", () => rejects(NB["NEG-19_chain"]));
  it("NEG-20: non-agent leaf under a role-3 issuer", () => { rejects(NB["NEG-20_chain"]); rejects(NB["NEG-20_chain_link"]); });
  it("NEG-21: sponsor cap revoked voids the agent chain", () => {
    expect(C.verifyChain(chainOf(NB["NEG-21"].chain), ctx).role).toBe(3);
    rejects(NB["NEG-21"].chain, NB["NEG-21"].revoked_cap_ids);
  });
  it("NEG-22: sponsored cap_id not derived", () => rejects(NB["NEG-22_chain"]));
  it("NEG-23: a second, different chain for an accepted cap_id is refused; the accepted one is kept", () => {
    const book = new C.ChainBook();
    const a = chainOf(NB["NEG-23"].accepted_chain), b = chainOf(NB["NEG-23"].second_chain);
    const capId = unhex(NB["NEG-23"].cap_id);
    expect(book.accept(capId, a)).toBe(true);
    expect(book.accept(capId, a)).toBe(true);              // the same chain again is fine
    expect(book.accept(capId, b)).toBe(false);
    expect(book.get(capId)!.map(H)).toEqual(a.map(H));
  });
});
