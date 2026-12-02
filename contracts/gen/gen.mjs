// OBRE-1 v1 golden vector generator. Spec: ../../SPEC.md section 5. Not production code.
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { gcm } from '@noble/ciphers/aes.js';
import { writeFileSync } from 'node:fs';

const te = new TextEncoder();
const A = (s) => te.encode(s);
const hex = (b) => Buffer.from(b).toString('hex');
const b64u = (b) => Buffer.from(b).toString('base64url');
const cat = (...xs) => { const n = xs.reduce((a, x) => a + x.length, 0); const o = new Uint8Array(n); let p = 0; for (const x of xs) { o.set(x, p); p += x.length; } return o; };
const u8 = (v) => Uint8Array.of(v);
const u16 = (v) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v); return b; };
const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v); return b; };
const u64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v)); return b; };
const fixedSeeds = {};
const fixed = (name) => { const v = sha256(A('obre1-vector-seed:' + name)); fixedSeeds[name] = hex(v); return v; }; // 32 B deterministic test inputs, all logged in fixed_seeds
const H = (k, ...m) => hmac(sha256, k, cat(...m));
const KDF = (ikm, salt, info) => hkdf(sha256, ikm, salt, A(info), 32);

// ---- 5.2 key schedule
const K_root = fixed('K_root');
const room_id = H(K_root, A('obre1-room-id-v1'));
const K_epoch0 = KDF(K_root, room_id, 'obre1-epoch-0-v1');
const sub = (Ke, e) => { const s = cat(room_id, u32(e)); return {
  K_op: KDF(Ke, s, 'obre1-op-aead-v1'), K_commit: KDF(Ke, s, 'obre1-ctx-commit-v1'),
  K_ephem: KDF(Ke, s, 'obre1-ephem-aead-v1'), K_meta: KDF(Ke, s, 'obre1-meta-aead-v1'),
  K_comment: KDF(Ke, s, 'obre1-comment-aead-v1') }; };
const k0 = sub(K_epoch0, 0);
const device_nonce_secret = fixed('device_nonce_secret.alice');
const K_nonce = KDF(device_nonce_secret, room_id, 'obre1-nonce-key-v1');

// ---- 5.4 padding
const pad = (pt, bucket) => { const body = cat(u32(pt.length), pt, u8(0x80)); if (body.length > bucket) throw new Error('bucket'); const o = new Uint8Array(bucket); o.set(body); return o; };
const opBucket = (n) => { let b = 256; while (4 + n + 1 > b) b *= 2; if (b > 1048576) throw new Error('too big'); return b; };

// ---- 5.3 identities
const adminSeed = fixed('admin.ed25519'); const adminPub = ed25519.getPublicKey(adminSeed);
const bobSeed = fixed('bob.ed25519'); const bobPub = ed25519.getPublicKey(bobSeed);
const bobKxPriv = fixed('bob.x25519'); const bobKxPub = x25519.getPublicKey(bobKxPriv);
const ROLE = { READ: 1, COMMENT: 2, WRITE: 3, ADMIN: 4 };
const capPayload = ({ cap_id, subject_pub, subject_kx_pub, role, min_epoch, expires_at, flags, issuer_pub }) =>
  cat(u8(1), room_id, cap_id, subject_pub, subject_kx_pub, u8(role), u32(min_epoch), u64(expires_at), u8(flags), issuer_pub);
const signCap = (p, issuerSeed) => cat(p, ed25519.sign(cat(A('obre1-cap-v1'), p), issuerSeed));
const bobCapId = fixed('cap_id.bob').slice(0, 16);
const bobCapP = capPayload({ cap_id: bobCapId, subject_pub: bobPub, subject_kx_pub: bobKxPub, role: ROLE.WRITE, min_epoch: 0, expires_at: 0, flags: 0, issuer_pub: adminPub });
const bobCap = signCap(bobCapP, adminSeed);

// link (read) capability, keys derived from link seed
const linkSeed = fixed('link_read_seed');
const linkSignSeed = KDF(linkSeed, new Uint8Array(0), 'obre1-link-sign-v1');
const linkKxPriv = KDF(linkSeed, new Uint8Array(0), 'obre1-link-kx-v1');
const linkPub = ed25519.getPublicKey(linkSignSeed); const linkKxPub = x25519.getPublicKey(linkKxPriv);
const linkCapId = fixed('cap_id.link_read').slice(0, 16);
const linkCapP = capPayload({ cap_id: linkCapId, subject_pub: linkPub, subject_kx_pub: linkKxPub, role: ROLE.READ, min_epoch: 0, expires_at: 0, flags: 1, issuer_pub: adminPub });
const linkCap = signCap(linkCapP, adminSeed);
const chain = (...certs) => cat(u8(certs.length), ...certs);

// ---- 5.1 outer header
const header = (ftype, epoch, bodyLen, reqId, suite = 1) => cat(u8(1), u8(ftype), u8(0), u8(suite), u32(epoch), u32(bodyLen), u32(reqId));
const frame = (ftype, epoch, body, reqId = 0, suite = 1) => cat(header(ftype, epoch, body.length, reqId, suite), body);

// ---- 5.5 hedged nonce
let ctr = 0;
const nonceLog = [];
const hedgedNonce = (rand32, epoch, ftype, paddedPt) => {
  const c = ctr++;
  const n = H(K_nonce, A('obre1-nonce-v1'), rand32, u64(c), u32(epoch), u8(ftype), sha256(paddedPt)).slice(0, 24);
  nonceLog.push({ ctr: c, rand32: hex(rand32), epoch, frame_type: ftype, pt_sha256: hex(sha256(paddedPt)), nonce: hex(n) });
  return n;
};

// ---- 5.6 AUTH
const challengeNonce = fixed('auth.challenge_nonce');
const authProof = ed25519.sign(cat(A('obre1-auth-v1'), room_id, challengeNonce, u32(0)), bobSeed);
const zero32 = new Uint8Array(32);
const authChallengeBody = cat(challengeNonce, u32(0), u64(0), zero32, new Uint8Array(16), u64(0), adminPub);
const authResponseBody = cat(chain(bobCap), authProof, u32(0), u64(0), zero32);

// ---- 5.7 OP_DELTA
const opPlain = (docId, kind, update) => cat(docId, u8(kind), update);
const docId = fixed('doc_id.spec_md').slice(0, 16);
const loroUpdate = A('loro-update-placeholder:insert "hello" at 0'); // opaque stand-in for Loro export bytes
const buildOp = ({ ftype, epoch, keys, authorSeed, capId, parents, rand32, opId, plain }) => {
  const padded = pad(plain, opBucket(plain.length));
  const nonce = hedgedNonce(rand32, epoch, ftype, padded);
  // chain binding (5.8 b): the author's head (last_seq u64, chain16) rides inside the signed header.
  // both vector ops are signed before any entry is acked, so the attested head is seq 0, hash zero.
  const lastSeq = 0n, chain16 = new Uint8Array(16);
  const aad = cat(u8(2), u8(ftype), room_id, u32(epoch), opId, capId, u64(lastSeq), chain16, u8(parents.length), ...parents);
  const key = ftype === 0x11 ? keys.K_comment : keys.K_op;
  const ctTag = xchacha20poly1305(key, nonce, aad).encrypt(padded);
  const tag = ctTag.slice(ctTag.length - 16);
  const tCommit = H(keys.K_commit, A('obre1-ctx-v1'), nonce, u32(aad.length), aad, tag);
  const sig = ed25519.sign(cat(A('obre1-op-v1'), aad, sha256(cat(ctTag, tCommit))), authorSeed);
  const body = cat(opId, capId, u64(lastSeq), chain16, u8(parents.length), ...parents, nonce, u32(ctTag.length), ctTag, tCommit, sig);
  return { padded, nonce, aad, ctTag, tCommit, sig, body, op_hash: sha256(body) };
};
const op1 = buildOp({ ftype: 0x10, epoch: 0, keys: k0, authorSeed: bobSeed, capId: bobCapId, parents: [], rand32: fixed('rand.op1'), opId: fixed('op_id.1').slice(0, 16), plain: opPlain(docId, 1, loroUpdate) });
const op2 = buildOp({ ftype: 0x10, epoch: 0, keys: k0, authorSeed: bobSeed, capId: bobCapId, parents: [op1.op_hash], rand32: fixed('rand.op2'), opId: fixed('op_id.2').slice(0, 16), plain: opPlain(docId, 1, A('loro-update-placeholder:insert " world" at 5')) });

// ---- 5.8 chain
const chainHash = (prev, seq, epoch, etype, entry) => sha256(cat(A('obre1-chain-v1'), prev, u64(seq), u32(epoch), u8(etype), sha256(entry)));
const c1 = chainHash(zero32, 1, 0, 0x10, op1.body);
const c2 = chainHash(c1, 2, 0, 0x10, op2.body);
const seqEntry = (seq, prev, ch, ts, etype, epoch, entry) => cat(u64(seq), prev, ch, u64(ts), u8(etype), u32(epoch), u32(entry.length), entry);
const opBatchBody = cat(u32(2), seqEntry(1, zero32, c1, 1764460800000, 0x10, 0, op1.body), seqEntry(2, c1, c2, 1764460800500, 0x10, 0, op2.body));

const cmpBytes = (x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
// ---- 5.9 EPHEMERAL
const ephColor = sha256(bobCapId)[0] % 8; // SPEC 8 E7.3: color_idx = shape = SHA256(cap_id)[0] mod 8
const ephPlain = cat(u8(ephColor), u8(ephColor), u8(0), A('BOB'), u8(3), A('Bob'), docId, u64(7), u32(4), u8(0), u64(7), u32(4), u16(5000), u64(2), c2.slice(0, 16));
const ephPadded = pad(ephPlain, 128);
const ephNonce = hedgedNonce(fixed('rand.eph1'), 0, 0x20, ephPadded);
const ephAad = cat(u8(1), u8(0x20), room_id, u32(0), bobCapId);
const ephCt = xchacha20poly1305(k0.K_ephem, ephNonce, ephAad).encrypt(ephPadded);
const ephBody = cat(bobCapId, ephNonce, ephCt);

// ---- 5.10 EPOCH_ROTATE e=1, revoke nobody, wrap to bob and link
const K_epoch1 = fixed('K_epoch1'); const k1 = sub(K_epoch1, 1);
const wrapTo = (capId, kxPub, ephPriv, nonceRand) => {
  const ephPub = x25519.getPublicKey(ephPriv);
  const ss = x25519.getSharedSecret(ephPriv, kxPub);
  const wk = hkdf(sha256, ss, cat(room_id, u32(1)), cat(A('obre1-wrap-v1'), ephPub, kxPub, capId), 32);
  const nonce = nonceRand.slice(0, 24);
  const ct = xchacha20poly1305(wk, nonce, cat(A('obre1-wrap-aad-v1'), room_id, u32(1), capId)).encrypt(K_epoch1);
  return { entry: cat(capId, ephPub, nonce, ct), wk };
};
const wBob = wrapTo(bobCapId, bobKxPub, fixed('wrap.eph.bob'), fixed('wrap.nonce.bob'));
const wLink = wrapTo(linkCapId, linkKxPub, fixed('wrap.eph.link'), fixed('wrap.nonce.link'));
const pkNonce = fixed('prevkey.nonce').slice(0, 24);
const prevBox = cat(pkNonce, xchacha20poly1305(k1.K_meta, pkNonce, cat(A('obre1-prevkey-v1'), room_id, u32(1))).encrypt(K_epoch0));
const epochUnsigned = cat(u8(1), room_id, u32(1), zero32, u16(0), u16(2), ...[wBob, wLink].sort((x, y) => cmpBytes(x.entry.slice(0, 16), y.entry.slice(0, 16))).map((w) => w.entry), prevBox, u8(1), u16(0), adminPub);
const epochRecord = cat(epochUnsigned, ed25519.sign(cat(A('obre1-epoch-v1'), epochUnsigned), adminSeed));

// ---- 5.11 CHECKPOINT header
const ckptId = fixed('ckpt.1').slice(0, 16); const blobId = fixed('ckpt.blob.1').slice(0, 16);
const vvCanon = (entries) => cat(u32(entries.length), ...[...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([p, c]) => cat(u64(p), u32(c))));
const fingerprint = sha256(cat(A('obre1-state-v1'), u32(1), docId, vvCanon([[7n, 12], [3n, 4]])));
const keyedDigest = H(k0.K_commit, A('obre1-digest-v1'), fingerprint);
const snapBundle = cat(u32(1), docId, u32(A('loro-snapshot-placeholder').length), A('loro-snapshot-placeholder'));
const snapPadded = (() => { const n = 4 + snapBundle.length + 1; const b = Math.ceil(n / 4096) * 4096; return pad(snapBundle, b); })();
const ckNonce = fixed('ckpt.nonce').slice(0, 24);
const ckAad = cat(A('obre1-ckpt-blob-v1'), room_id, u32(0), ckptId);
const ckCt = xchacha20poly1305(k0.K_op, ckNonce, ckAad).encrypt(snapPadded);
const ckCommit = H(k0.K_commit, A('obre1-ctx-v1'), ckNonce, u32(ckAad.length), ckAad, ckCt.slice(ckCt.length - 16));
const ckBlob = cat(ckNonce, ckCt, ckCommit);
const ckHeader = cat(u8(1), room_id, u32(0), ckptId, new Uint8Array(16), u64(2), c2, keyedDigest, blobId, sha256(ckBlob), u64(ckBlob.length), bobCapId);
const ckSig = ed25519.sign(cat(A('obre1-ckpt-v1'), ckHeader), bobSeed);
// root admin self-issued role-4 cert (B1): subject_pub = issuer_pub = admin_pub
const adminKxPriv = fixed('admin.x25519'); const adminKxPub = x25519.getPublicKey(adminKxPriv);
const adminCapId = fixed('cap_id.admin').slice(0, 16);
const adminCapP = capPayload({ cap_id: adminCapId, subject_pub: adminPub, subject_kx_pub: adminKxPub, role: ROLE.ADMIN, min_epoch: 0, expires_at: 0, flags: 0, issuer_pub: adminPub });
const adminCap = signCap(adminCapP, adminSeed);
const attestSig = ed25519.sign(cat(A('obre1-attest-v1'), room_id, ckptId, keyedDigest, adminCapId), adminSeed);
const attestBody = cat(ckptId, keyedDigest, adminCapId, attestSig);
const disputeSig = ed25519.sign(cat(A('obre1-dispute-v1'), room_id, ckptId, keyedDigest, bobCapId), bobSeed);
const disputeBody = cat(ckptId, keyedDigest, bobCapId, disputeSig);

// ---- 5.12 attachment chunk (AES-256-GCM), 5000-byte file in one chunk
const CEK = fixed('attach.cek'); const attBlobId = fixed('attach.blob_id').slice(0, 16);
const attPlain = new Uint8Array(5000).map((_, i) => i & 0xff);
const padmeLen = (len) => { if (len <= 0) return 0; const e = 31 - Math.clz32(len); const sb = e === 0 ? 0 : 32 - Math.clz32(e); const mask = (1 << (e - sb)) - 1; return (len + mask) & ~mask; };
const attPadded = (() => { const o = new Uint8Array(padmeLen(attPlain.length + 1)); o.set(attPlain); o[attPlain.length] = 0x80; return o; })();
const attNonce = cat(new Uint8Array(4), u64(0));
const attAad = cat(A('obre1-blob-v1'), room_id, attBlobId, u64(0), u8(1));
const attCt = gcm(CEK, attNonce, attAad).encrypt(attPadded);
const K_dedup = fixed('K_dedup');
const dedupKey = blake3(attPlain, { key: K_dedup });

// ---- 5.13 share-link fragment
const fragBytes = cat(u8(ROLE.READ), u32(1), K_epoch1, linkSeed, adminPub, chain(linkCap));
const fragment = 'v1.' + b64u(fragBytes);

// ---- 5.14 deterministic peer ids (BLAKE3, top bit cleared)
const H64 = (bytes) => { const d = blake3(bytes); d[0] &= 0x7f; return new DataView(d.buffer, d.byteOffset).getBigUint64(0); };
const frontiersCanon = vvCanon;
const diskBytes = A('---\ntitle: Spec\n---\nhello world\n');
const ingestPeer = H64(cat(A('obmp-ingest-v1'), docId, frontiersCanon([[7n, 12]]), blake3(diskBytes), u16(1)));
const repairPeer = H64(cat(A('obmp-repair-v1'), docId, frontiersCanon([[ingestPeer, 3]]), frontiersCanon([[7n, 12], [9n, 2]])));
const redeletePeer = H64(cat(A('obmp-redelete-v1'), docId, u64(repairPeer), u32(0), u64(9n), u32(2)));
const stampHash = blake3(diskBytes).slice(0, 16);
const fileTag = H(K_dedup, A('obre1-file-tag-v1'), docId).slice(0, 16);


// ---- 5.14 StampRecord and 5.15 room create
const deviceTag = fixed('device_tag.alice').slice(0, 16);
const stampPlain = cat(docId, stampHash, frontiersCanon([[7n, 12]]));
const stNonce = hedgedNonce(fixed('rand.stamp1'), 0, 0x40, stampPlain);
const stAad = cat(A('obre1-stamp-v1'), room_id, u32(0), deviceTag, fileTag, u8(0));
const stCt = xchacha20poly1305(k0.K_meta, stNonce, stAad).encrypt(stampPlain);
const stampRecord = cat(deviceTag, fileTag, u8(0), stNonce, u32(stCt.length), stCt);
const roomCreate = cat(room_id, adminPub, ed25519.sign(cat(A('obre1-room-create-v1'), room_id, adminPub), adminSeed));

// ---- 5.15 HTTP request signature (content_sha256 = value of X-OBRE1-Content-SHA256; SHA256 of the empty string for GET)
const httpTs = 1764460800n;
const httpSign = (method, path, body, seed) => { const cs = sha256(body); return { method, path, ts: httpTs.toString(), content_sha256_b64u: b64u(cs), body_len: body.length, sig: hex(ed25519.sign(cat(A('obre1-http-v1'), A(method), u8(0), A(path), u8(0), u64(httpTs), cs), seed)) }; };
const httpBody = A('{"blob_id":"' + b64u(fixed('attach.blob_id').slice(0, 16)) + '","size":' + attCt.length + '}');
const roomB64 = b64u(room_id);
const httpPost = httpSign('POST', `/v1/rooms/${roomB64}/blobs/presign-put`, httpBody, bobSeed);
const httpGet = httpSign('GET', `/v1/rooms/${roomB64}/checkpoints/${b64u(ckptId)}`, new Uint8Array(0), bobSeed);
const httpPut = httpSign('PUT', `/v1/rooms/${roomB64}/checkpoints/${b64u(ckptId)}`, ckBlob, bobSeed);
const authzHeader = (r) => `OBRE1 ${b64u(bobCapId)}.${r.ts}.${Buffer.from(r.sig, 'hex').toString('base64url')}`;

// ---- B1 delegated ADMIN 2-chain: carol (ADMIN, issued by root) issues dave (WRITE); certs[0] = leaf
const carolSeed = fixed('carol.ed25519'); const carolPub = ed25519.getPublicKey(carolSeed);
const carolKxPub = x25519.getPublicKey(fixed('carol.x25519')); const carolCapId = fixed('cap_id.carol').slice(0, 16);
const carolCap = signCap(capPayload({ cap_id: carolCapId, subject_pub: carolPub, subject_kx_pub: carolKxPub, role: ROLE.ADMIN, min_epoch: 0, expires_at: 0, flags: 0, issuer_pub: adminPub }), adminSeed);
const daveSeed = fixed('dave.ed25519'); const davePub = ed25519.getPublicKey(daveSeed);
const daveKxPub = x25519.getPublicKey(fixed('dave.x25519')); const daveCapId = fixed('cap_id.dave').slice(0, 16);
const daveCap = signCap(capPayload({ cap_id: daveCapId, subject_pub: davePub, subject_kx_pub: daveKxPub, role: ROLE.WRITE, min_epoch: 0, expires_at: 0, flags: 0, issuer_pub: carolPub }), carolSeed);
const daveChain = chain(daveCap, carolCap);
const daveProof = ed25519.sign(cat(A('obre1-auth-v1'), room_id, challengeNonce, u32(0)), daveSeed);
const malSeed = fixed('mallory.ed25519'); const malPub = ed25519.getPublicKey(malSeed);
const malCapId = fixed('cap_id.mallory').slice(0, 16);
const malCap = signCap(capPayload({ cap_id: malCapId, subject_pub: malPub, subject_kx_pub: x25519.getPublicKey(fixed('mallory.x25519')), role: ROLE.WRITE, min_epoch: 0, expires_at: 0, flags: 0, issuer_pub: malPub }), malSeed);
const malChain = chain(malCap, carolCap);

// ---- fixed-size frames (B20); request_id rule 5.1: S2C frames 0 except ERROR, OP_ACK and the CAP_CERTS reply to CAP_QUERY, which echo
const pingNonce = u64(0x0102030405060708n);
const capCertsBody = cat(u16(2), chain(bobCap), chain(linkCap));
const frames = {
  AUTH_OK: hex(frame(0x03, 0, cat(u32(7), u8(ROLE.WRITE), u8(1)), 0)),
  PING: hex(frame(0x04, 0, pingNonce, 0)), PONG: hex(frame(0x05, 0, pingNonce, 0)),
  ERROR_denied: hex(frame(0x06, 0, cat(u16(1), u16(A('capability denied').length), A('capability denied')), 100)),
  SYNC_REQ_from0: hex(frame(0x07, 0, cat(u64(0), zero32), 0)),
  SYNC_CHECKPOINT: hex(frame(0x09, 0, cat(u8(2), ckHeader, ckSig), 0)),
  SYNC_DONE: hex(frame(0x0A, 0, cat(u64(2), c2), 0)),
  CAP_CERTS: hex(frame(0x0B, 0, capCertsBody, 0)),
  OP_ACK_1: hex(frame(0x12, 0, cat(op1.body.slice(0, 16), u64(1), c1), 100)),
  OP_FANOUT_2: hex(frame(0x13, 0, seqEntry(2, c1, c2, 1764460800500, 0x10, 0, op2.body), 0)),
  CAP_QUERY_bob: hex(frame(0x14, 0, cat(u16(1), bobCapId), 0)),
  CAP_QUERY_all: hex(frame(0x14, 0, u16(0), 0)),
  CHECKPOINT_COMMIT: hex(frame(0x30, 0, cat(ckHeader, ckSig), 0)),
  CHECKPOINT_ATTEST_admin: hex(frame(0x31, 0, attestBody, 0)),
  CHECKPOINT_DISPUTE_bob: hex(frame(0x32, 0, disputeBody, 0)),
  CHECKPOINT_STATUS_verified: hex(frame(0x33, 0, cat(ckptId, u8(2)), 0)),
  STAMP_FANOUT: hex(frame(0x41, 0, stampRecord, 0)),
};

// ---- plain-9: CAP_QUERY / CAP_CERTS reply pair with a nonzero request_id (the reply echoes it; pushed CAP_CERTS stay 0)
const frames_request_id = {
  CAP_QUERY_bob_req42: hex(frame(0x14, 0, cat(u16(1), bobCapId), 42)),
  CAP_CERTS_reply_req42: hex(frame(0x0B, 0, cat(u16(1), chain(bobCap)), 42)),
};

// ---- B3 chain entry for the EPOCH_ROTATE (seq 3, epoch = new_epoch 1, type 0x50)
const c3 = chainHash(c2, 3, 1, 0x50, epochRecord);
const fanoutRotate = frame(0x13, 1, seqEntry(3, c2, c3, 1764460801000, 0x50, 1, epochRecord), 0);

// ---- negative bytes (B7, B12)
const flip = (b, i, m = 1) => { const o = Uint8Array.from(b); o[i] ^= m; return o; };
const op1Frame = frame(0x10, 0, op1.body, 100);
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const leToBig = (b) => b.reduceRight((a, x) => (a << 8n) + BigInt(x), 0n);
const bigToLe = (v) => { const o = new Uint8Array(32); for (let i = 0; i < 32; i++) { o[i] = Number(v & 0xffn); v >>= 8n; } return o; };
const sPlusL = cat(op1.sig.slice(0, 32), bigToLe(leToBig(op1.sig.slice(32)) + L));
const identityEnc = cat(u8(1), new Uint8Array(31));
// NEG-11: R = identity encoded non-canonically (y = p + 1), S = k * a mod L, so the cofactorless equation
// [S]B == R + [k]A holds; only the canonical-encoding (and small-order R) check rejects it.
const nonCanonR = cat(u8(0xee), new Uint8Array(30).fill(0xff), u8(0x7f));
const opSigMsgPre = cat(A('obre1-op-v1'), op1.aad, sha256(cat(op1.ctTag, op1.tCommit)));
const neg11K = leToBig(sha512(cat(nonCanonR, bobPub, opSigMsgPre))) % L;
const neg11Sig = cat(nonCanonR, bigToLe((neg11K * ed25519.utils.getExtendedPublicKey(bobSeed).scalar) % L));
const opSigMsg = cat(A('obre1-op-v1'), op1.aad, sha256(cat(op1.ctTag, op1.tCommit)));
const negBytes = {
  'NEG-01a_frame': hex(flip(op1Frame, op1Frame.length - 64 - 1)),
  'NEG-01b_frame': hex(flip(op1Frame, 16 + 57)),   // nonce byte 0: body offset opId16+capId16+lastSeq8+chain16+nParents1, parents empty
  'NEG-07_chain': hex(malChain),
  'NEG-09': { pub: hex(identityEnc), sig: hex(cat(identityEnc, new Uint8Array(32))), msg: hex(opSigMsg) },
  'NEG-10': { pub: hex(bobPub), sig: hex(sPlusL), msg: hex(opSigMsg) },
  'NEG-11': { pub: hex(bobPub), sig: hex(neg11Sig), msg: hex(opSigMsg) },
  'NEG-12_wrap_entry': hex(cat(bobCapId, zero32, fixed('wrap.nonce.bob').slice(0, 24), new Uint8Array(48))),
};

// ---- E-A1 agent CapCerts (UNIFIED-SPEC-v0.1 2.1). flags bit0 is_link, bit1 is_agent, bits 2..7 reserved 0.
// An agent key is a link fragment [S 5.13]: sign and kx keys derive from the agent seed like a link's.
const T0 = 1764460800; // unix s, the vectors' reference time (server_ts_ms[0] / 1000)
const DAY = 86400;
const F_LINK = 0x01, F_AGENT = 0x02;
const sponsoredCapId = (sponsorCapId, subjectPub) => sha256(cat(A('obre1-sponsored-cap-v1'), sponsorCapId, subjectPub)).slice(0, 16);
const agentKeys = (name) => {
  const seed = fixed(`agent.${name}.seed`);
  const signSeed = KDF(seed, new Uint8Array(0), 'obre1-link-sign-v1');
  const kxPriv = KDF(seed, new Uint8Array(0), 'obre1-link-kx-v1');
  return { seed, signSeed, pub: ed25519.getPublicKey(signSeed), kxPub: x25519.getPublicKey(kxPriv) };
};
const agentFragment = (role, certs) => 'v1.' + b64u(cat(u8(role), u32(1), K_epoch1, certs.seed, adminPub, chain(...certs.chain)));
const mintAgent = ({ keys, cap_id, role, flags = F_LINK | F_AGENT, expires_at, issuerPub, issuerSeed, min_epoch = 0 }) => {
  const payload = capPayload({ cap_id, subject_pub: keys.pub, subject_kx_pub: keys.kxPub, role, min_epoch, expires_at, flags, issuer_pub: issuerPub });
  return { payload, cert: signCap(payload, issuerSeed) };
};
const agentVec = (keys, capId, role, expiresAt, chainCerts, extra = {}) => ({
  seed: hex(keys.seed), sign_seed: hex(keys.signSeed), pub: hex(keys.pub), kx_pub: hex(keys.kxPub), cap_id: hex(capId),
  role, flags: F_LINK | F_AGENT, expires_at: expiresAt, ...extra,
  payload: hex(chainCerts[0].slice(0, 159)), cert: hex(chainCerts[0]), chain: hex(chain(...chainCerts)), chain_len: chainCerts.length,
  fragment: agentFragment(role, { seed: keys.seed, chain: chainCerts }),
});
// ADMIN-issued agents: random cap_id (fixed seed here), expiry 24 h after T0.
const agW = agentKeys('write'); const agWCapId = fixed('cap_id.agent.write').slice(0, 16);
const agWCert = mintAgent({ keys: agW, cap_id: agWCapId, role: ROLE.WRITE, expires_at: T0 + DAY, issuerPub: adminPub, issuerSeed: adminSeed }).cert;
const agR = agentKeys('read'); const agRCapId = fixed('cap_id.agent.read').slice(0, 16);
const agRCert = mintAgent({ keys: agR, cap_id: agRCapId, role: ROLE.READ, expires_at: T0 + DAY, issuerPub: adminPub, issuerSeed: adminSeed }).cert;
// Sponsored by Bob (WRITE member, issued by admin, flags 0, expires_at 0 = never): cap_id derived, never chosen.
const agS = agentKeys('sponsored'); const agSCapId = sponsoredCapId(bobCapId, agS.pub);
const agSCert = mintAgent({ keys: agS, cap_id: agSCapId, role: ROLE.WRITE, expires_at: T0 + DAY, issuerPub: bobPub, issuerSeed: bobSeed }).cert;
const agentCapcerts = {
  agent_link_write: agentVec(agW, agWCapId, ROLE.WRITE, T0 + DAY, [agWCert], { issuer: 'admin' }),
  agent_link_read: agentVec(agR, agRCapId, ROLE.READ, T0 + DAY, [agRCert], { issuer: 'admin' }),
  agent_sponsored_by_member: agentVec(agS, agSCapId, ROLE.WRITE, T0 + DAY, [agSCert, bobCap], {
    issuer: 'bob (capcert.bob_cert: role 3, flags 0, expires_at 0, issued by admin)',
    sponsor_cap_id: hex(bobCapId), cap_id_rule: 'SHA-256("obre1-sponsored-cap-v1" || bob_cap_id || agent pub)[0..16]',
    tag32_cap_id: hex(sha256(cat(A('obmp-peer-v1'), agSCapId)).slice(0, 4)),
  }),
};

// ---- E-A1 negatives NEG-13..NEG-23 (each mutates exactly one rule; every signature verifies)
const negAgent = (name, opts) => mintAgent({ keys: agentKeys(`neg.${name}`), ...opts }).cert;
const sponsorOf = (keysName, sponsorCapId, sponsorPub, sponsorSeed, o = {}) => {
  const keys = agentKeys(keysName);
  return mintAgent({ keys, cap_id: o.cap_id ?? sponsoredCapId(sponsorCapId, keys.pub), role: o.role ?? ROLE.WRITE, flags: o.flags ?? (F_LINK | F_AGENT), expires_at: o.expires_at ?? T0 + DAY, issuerPub: sponsorPub, issuerSeed: sponsorSeed }).cert;
};
// a member cert issued by admin, flags and role as given (used as certs[1])
const memberCert = (name, role, flags) => {
  const seed = fixed(`${name}.ed25519`); const pub = ed25519.getPublicKey(seed);
  const capId = fixed(`cap_id.${name}`).slice(0, 16);
  const cert = signCap(capPayload({ cap_id: capId, subject_pub: pub, subject_kx_pub: x25519.getPublicKey(fixed(`${name}.x25519`)), role, min_epoch: 0, expires_at: 0, flags, issuer_pub: adminPub }), adminSeed);
  return { seed, pub, capId, cert };
};
const writeLink = memberCert('write_link', ROLE.WRITE, F_LINK); // a WRITE link, not an agent
const erin = memberCert('erin', ROLE.COMMENT, 0);
const frank = memberCert('frank', ROLE.READ, 0);
// NEG-14: agent_link_write issues an agent leaf (cap_id derived from it, all other sponsored rules hold)
const agWSignSeed = agW.signSeed;
const neg14Leaf = sponsorOf('neg.14', agWCapId, agW.pub, agWSignSeed);
const negAgentBytes = {
  'NEG-13_chain': hex(chain(negAgent('13', { cap_id: fixed('cap_id.agent.neg.13').slice(0, 16), role: ROLE.ADMIN, expires_at: T0 + DAY, issuerPub: adminPub, issuerSeed: adminSeed }))),
  'NEG-14_chain': hex(chain(neg14Leaf, agWCert)),
  'NEG-15_chain': hex(chain(negAgent('15', { cap_id: fixed('cap_id.agent.neg.15').slice(0, 16), role: ROLE.WRITE, flags: 0x04, expires_at: T0 + DAY, issuerPub: adminPub, issuerSeed: adminSeed }))),
  'NEG-16_chain': hex(chain(negAgent('16', { cap_id: fixed('cap_id.agent.neg.16').slice(0, 16), role: ROLE.WRITE, flags: F_AGENT, expires_at: T0 + DAY, issuerPub: adminPub, issuerSeed: adminSeed }))),
  'NEG-17_chain': hex(chain(sponsorOf('neg.17', writeLink.capId, writeLink.pub, writeLink.seed), writeLink.cert)),
  'NEG-18_chain_role2': hex(chain(sponsorOf('neg.18.role2', erin.capId, erin.pub, erin.seed, { role: ROLE.COMMENT }), erin.cert)),
  'NEG-18_chain_role1': hex(chain(sponsorOf('neg.18.role1', frank.capId, frank.pub, frank.seed, { role: ROLE.READ }), frank.cert)),
  'NEG-19_chain': hex(chain(sponsorOf('neg.19', bobCapId, bobPub, bobSeed, { expires_at: 0 }), bobCap)),
  'NEG-20_chain': hex(chain(sponsorOf('neg.20', bobCapId, bobPub, bobSeed, { flags: 0 }), bobCap)),
  'NEG-20_chain_link': hex(chain(sponsorOf('neg.20.link', bobCapId, bobPub, bobSeed, { flags: F_LINK }), bobCap)),
  'NEG-21': { chain: hex(chain(agSCert, bobCap)), revoked_cap_ids: [hex(bobCapId)] },
  'NEG-22_chain': hex(chain(sponsorOf('neg.22', bobCapId, bobPub, bobSeed, { cap_id: fixed('cap_id.agent.neg.22').slice(0, 16) }), bobCap)),
  // NEG-23: Bob re-issues the sponsored agent's key (same subject, so the same derived cap_id) with a later expiry.
  'NEG-23': { accepted_chain: hex(chain(agSCert, bobCap)), second_chain: hex(chain(mintAgent({ keys: agS, cap_id: agSCapId, role: ROLE.WRITE, expires_at: T0 + 7 * DAY, issuerPub: bobPub, issuerSeed: bobSeed }).cert, bobCap)), cap_id: hex(agSCapId) },
};
const AUTH_REJECT = 'relay ERROR 2 AUTH_FAILED and close (sig::validate_chain); client ERR_UNAUTHORIZED_WRITER, entry not imported';
const negativeAgent = [
  { id: 'NEG-13', mutate: 'negative_agent_bytes.NEG-13_chain: admin-issued agent leaf (flags 0x03) with role 4', expect: AUTH_REJECT },
  { id: 'NEG-14', mutate: 'negative_agent_bytes.NEG-14_chain: certs[1] = capcert.agent_link_write (flags 0x03) issuing an agent leaf with the cap_id derived from it', expect: AUTH_REJECT + ' (certs[1].flags != 0)' },
  { id: 'NEG-15', mutate: 'negative_agent_bytes.NEG-15_chain: admin-issued leaf, role 3, flags 0x04 (reserved bit)', expect: AUTH_REJECT + ' (flags & 0xFC != 0)' },
  { id: 'NEG-16', mutate: 'negative_agent_bytes.NEG-16_chain: admin-issued leaf, role 3, flags 0x02 (is_agent without is_link)', expect: AUTH_REJECT },
  { id: 'NEG-17', mutate: 'negative_agent_bytes.NEG-17_chain: agent sponsored by a WRITE link cert (certs[1].flags = 0x01, role 3, issued by admin)', expect: AUTH_REJECT + ' (certs[1].flags != 0)' },
  { id: 'NEG-18', mutate: 'negative_agent_bytes.NEG-18_chain_role2 and NEG-18_chain_role1: agent sponsored by a COMMENT (role 2) or READ (role 1) member, leaf role equal to the sponsor role', expect: AUTH_REJECT + ' (sponsor role != 3)' },
  { id: 'NEG-19', mutate: 'negative_agent_bytes.NEG-19_chain: agent sponsored by bob with expires_at = 0', expect: AUTH_REJECT + ' (sponsored leaf expires_at != 0)' },
  { id: 'NEG-20', mutate: 'negative_agent_bytes.NEG-20_chain (leaf flags 0) and NEG-20_chain_link (leaf flags 0x01): non-agent leaf under bob (role 3 issuer)', expect: AUTH_REJECT + ' (a non-ADMIN issuer issues only agent leaves)' },
  { id: 'NEG-21', mutate: 'negative_agent_bytes.NEG-21: capcert.agent_sponsored_by_member chain with bob_cap_id in the revoked set', expect: 'relay ERROR 2 at AUTH (ERROR 7 and close within 100 ms for a live socket after the EPOCH_ROTATE); client ERR_UNAUTHORIZED_WRITER; rotation wraps skip the agent' },
  { id: 'NEG-22', mutate: 'negative_agent_bytes.NEG-22_chain: agent sponsored by bob whose cap_id is not SHA-256("obre1-sponsored-cap-v1" || bob_cap_id || pub)[0..16]', expect: AUTH_REJECT + ' (cap_id not derived)' },
  { id: 'NEG-23', mutate: 'negative_agent_bytes.NEG-23: second_chain differs from the accepted_chain for the same cap_id (bob re-issues with expires_at T0 + 7 d)', expect: 'relay ERROR 2 at AUTH while caps holds accepted_chain; client keeps the accepted chain, rejects the second with ERR_UNAUTHORIZED_WRITER' },
];

// ---- E-A3 checkpoint frames from an is_agent cap (capcert.agent_link_write, role 3)
const agCkHeader = cat(ckHeader.slice(0, 213 - 16), agWCapId);
const agCkSig = ed25519.sign(cat(A('obre1-ckpt-v1'), agCkHeader), agW.signSeed);
const agAttestSig = ed25519.sign(cat(A('obre1-attest-v1'), room_id, ckptId, keyedDigest, agWCapId), agW.signSeed);
const agAttestBody = cat(ckptId, keyedDigest, agWCapId, agAttestSig);
const agDisputeSig = ed25519.sign(cat(A('obre1-dispute-v1'), room_id, ckptId, keyedDigest, agWCapId), agW.signSeed);
const agDisputeBody = cat(ckptId, keyedDigest, agWCapId, agDisputeSig);
const ckptAgent = {
  agent_frames_denied: {
    cap: 'capcert.agent_link_write', header: hex(agCkHeader), author_sig: hex(agCkSig),
    commit_frame: hex(frame(0x30, 0, cat(agCkHeader, agCkSig), 0)), attest_frame: hex(frame(0x31, 0, agAttestBody, 0)), dispute_frame: hex(frame(0x32, 0, agDisputeBody, 0)),
    expect: 'relay ERROR 1 WS_CAPABILITY_DENIED to each, nothing persisted, no presign for checkpoint upload',
  },
  agent_attest_not_counted: {
    checkpoint_id: hex(ckptId), keyed_state_digest: hex(keyedDigest), author: 'bob (checkpoint.header, PROVISIONAL)',
    agent_attest_body: hex(agAttestBody), agent_attest_sig: hex(agAttestSig), human_attest_body: 'checkpoint.attest_body (admin)',
    expect: 'agent_attest_body (valid signature, same keyed_state_digest) is refused with ERROR 1 and never counted: status stays PROVISIONAL; an ADMIN commit or one attest from a distinct person WRITE or ADMIN cap moves it to VERIFIED',
  },
};

// ---- E-A5 2.5.1 bound peer ids
const tag32 = (capId) => new DataView(sha256(cat(A('obmp-peer-v1'), capId)).buffer).getUint32(0);
const H31 = (x) => { const d = sha256(x); return new DataView(d.buffer, d.byteOffset).getBigUint64(0) & 0x7fffffffn; };
const replicaId = fixed('agent.replica_id').slice(0, 16);
const agentReplicaPeer = (BigInt(tag32(agSCapId)) << 31n) | H31(cat(A('obmp-agent-v1'), agSCapId, replicaId));
const boundPeers = {
  rule: 'bit 63 = 0, bits 62..31 = tag32(cap_id), bits 30..0 = random31 (human) or H31("obmp-agent-v1" || cap_id || replica_id16) (agent replica)',
  tag32_bob: tag32(bobCapId), tag32_agent_sponsored: tag32(agSCapId), replica_id: hex(replicaId),
  agent_replica_peer: agentReplicaPeer.toString(), bob_device_peer_random31_0: (BigInt(tag32(bobCapId)) << 31n).toString(),
};

const out = {
  contract: 'obre1-v1', generated_by: 'contracts/gen/gen.mjs with @noble/ciphers 2.4.0, @noble/hashes 2.4.0, @noble/curves 2.4.0',
  note: 'Every byte reproduces from inputs + fixed_seeds + literals (fixed_seeds[x] = SHA-256("obre1-vector-seed:" || x), truncated to 16 B for ids and 24 B for nonces as each section says). Values under literals.relay_chosen are relay or client choices taken as given. Loro bytes are opaque placeholders, so checkpoint.confirmed_vv is given directly; vectors test crypto and framing only.',
  inputs: { K_root: hex(K_root), admin_seed: hex(adminSeed), bob_seed: hex(bobSeed), bob_kx_priv: hex(bobKxPriv), link_read_seed: hex(linkSeed), device_nonce_secret: hex(device_nonce_secret), K_epoch1: hex(K_epoch1), K_dedup: hex(K_dedup), doc_id: hex(docId), bob_cap_id: hex(bobCapId), link_cap_id: hex(linkCapId), CEK: hex(CEK) },
  fixed_seeds: fixedSeeds,
  literals: {
    loro_update_1: 'loro-update-placeholder:insert "hello" at 0', loro_update_2: 'loro-update-placeholder:insert " world" at 5', loro_snapshot: 'loro-snapshot-placeholder',
    capcert_defaults: { min_epoch: 0, expires_at: 0, flags_member: 0, flags_link: 1 },
    auth_challenge: { cur_epoch: 0, head_seq: 0, head_hash: 'zero32', active_ckpt_id: 'zero16', active_ckpt_seq: 0 },
    auth_response: { client_last_epoch: 0, client_last_seq: 0, client_last_hash: 'zero32' },
    relay_chosen: { challenge_nonce: 'fixed_seeds[auth.challenge_nonce]', server_ts_ms: [1764460800000, 1764460800500, 1764460801000], conn_id: 7 },
    client_chosen: { op_ids: ['fixed_seeds[op_id.1][0..16]', 'fixed_seeds[op_id.2][0..16]'], request_ids: [100, 101], ping_nonce: '0102030405060708' },
    ephemeral: { color_idx: ephColor, shape: ephColor, color_rule: 'SHA256(bob_cap_id)[0] mod 8', flags: 0, initials: 'BOB', name: 'Bob', anchor: [7, 4, 0], head: [7, 4], ttl_ms: 5000, last_seq: 2, chain16: 'chain.c2[0..16]' },
    epoch_rotate: { new_epoch: 1, prev_record_hash: 'zero32 (first record)', n_revoked: 0, wrap_order: 'ascending cap_id', epoch_key_source: 1, ext_len: 0, issuer: 'admin' },
    stamp: { slot: 0, frontiers: [[7, 12]], device_tag: 'fixed_seeds[device_tag.alice][0..16]' },
    fragment: { role: 1, epoch: 1, K_epoch: 'K_epoch1', cert: 'link_cert' },
    frame_header_epoch: 'sender current epoch (0) for every frame except 0x50 and its OP_FANOUT (new_epoch 1)',
  },
  kdf: { room_id: hex(room_id), room_id_b64u: b64u(room_id), K_epoch0: hex(K_epoch0), epoch0: Object.fromEntries(Object.entries(k0).map(([k, v]) => [k, hex(v)])), epoch1: Object.fromEntries(Object.entries(k1).map(([k, v]) => [k, hex(v)])), K_nonce: hex(K_nonce) },
  padding: { op_bucket_for_len: { 0: opBucket(0), 251: opBucket(251), 252: opBucket(252), 1000: opBucket(1000) }, pad_hello_256_prefix_hex: hex(pad(A('hello'), 256).slice(0, 12)) },
  identities: { admin_pub: hex(adminPub), bob_pub: hex(bobPub), bob_kx_pub: hex(bobKxPub), link_sign_seed: hex(linkSignSeed), link_pub: hex(linkPub), link_kx_priv: hex(linkKxPriv), link_kx_pub: hex(linkKxPub) },
  capcert: { admin_cert_self_issued: hex(adminCap), admin_cap_id: hex(adminCapId), admin_kx_pub: hex(adminKxPub), delegated_chain_dave: hex(daveChain), dave_auth_proof: hex(daveProof), dave_auth_response_frame: hex(frame(0x02, 0, cat(daveChain, daveProof, u32(0), u64(0), zero32), 0)), carol_pub: hex(carolPub), dave_pub: hex(davePub), bob_payload: hex(bobCapP), bob_payload_len: bobCapP.length, bob_cert: hex(bobCap), bob_cert_len: bobCap.length, link_cert: hex(linkCap), ...agentCapcerts },
  auth: { challenge_nonce: hex(challengeNonce), proof_sig: hex(authProof), challenge_frame: hex(frame(0x01, 0, authChallengeBody, 0)), response_frame: hex(frame(0x02, 0, authResponseBody, 0)) },
  op_delta: [op1, op2].map((o, i) => ({ seq: i + 1, padded_len: o.padded.length, nonce: hex(o.nonce), aad: hex(o.aad), ct_with_tag: hex(o.ctTag), t_commit: hex(o.tCommit), author_sig: hex(o.sig), body: hex(o.body), op_hash: hex(o.op_hash), frame: hex(frame(0x10, 0, o.body, 100 + i)) })),
  chain: { c1: hex(c1), c2: hex(c2), c3_epoch_rotate: hex(c3), c3_rule: 'seq 3, epoch u32(new_epoch=1), type 0x50, SHA256(record)', op_fanout_rotate_frame: hex(fanoutRotate), op_batch_frame: hex(frame(0x08, 0, opBatchBody, 0)) },
  ephemeral: { plaintext: hex(ephPlain), nonce: hex(ephNonce), aad: hex(ephAad), body: hex(ephBody), frame: hex(frame(0x20, 0, ephBody, 0)) },
  epoch_rotate: { eph_priv_bob: fixedSeeds['wrap.eph.bob'], eph_priv_link: fixedSeeds['wrap.eph.link'], wrap_nonce_bob: fixedSeeds['wrap.nonce.bob'].slice(0, 48), wrap_nonce_link: fixedSeeds['wrap.nonce.link'].slice(0, 48), prevkey_nonce: hex(pkNonce), wrap_key_bob: hex(wBob.wk), wrap_entry_bob: hex(wBob.entry), wrap_key_link: hex(wLink.wk), wrap_entry_link: hex(wLink.entry), prev_key_box: hex(prevBox), record: hex(epochRecord), record_len: epochRecord.length, record_hash: hex(sha256(epochRecord)), frame: hex(frame(0x50, 1, epochRecord, 0)) },
  checkpoint: { confirmed_vv: { [hex(docId)]: [[3, 4], [7, 12]] }, checkpoint_id: hex(ckptId), blob_id: hex(blobId), nonce: hex(ckNonce), covers_seq: 2, attest_body: hex(attestBody), dispute_sig_bob: hex(disputeSig), fingerprint: hex(fingerprint), keyed_state_digest: hex(keyedDigest), blob: hex(ckBlob), blob_sha256: hex(sha256(ckBlob)), header: hex(ckHeader), header_len: ckHeader.length, author_sig: hex(ckSig), attest_sig_admin: hex(attestSig), ...ckptAgent },
  attachment: { plaintext_rule: '5000 bytes, byte i = i & 0xff', blob_id: hex(attBlobId), is_final: 1, padded_len: attPadded.length, nonce0: hex(attNonce), aad0: hex(attAad), chunk0_ct_sha256: hex(sha256(attCt)), chunk0_ct_len: attCt.length, ciphertext_root_hash: hex(sha256(attCt)), dedup_key: hex(dedupKey) },
  fragment: { bytes_len: fragBytes.length, fragment, url: `https://mp-share.abhaymettu.com/r/${b64u(room_id)}#${fragment}` },
  peer_ids: { inputs: { ingest_base_frontiers: [[7, 12]], repair_frontiers_B1: [['ingest_peer', 3]], repair_F_s: [[7, 12], [9, 2]], redelete: { repair_counter_start: 0, delete_peer: 9, delete_counter_start: 2 }, ALGO: 1 }, disk_bytes_hex: hex(diskBytes), H_disk_blake3: hex(blake3(diskBytes)), ingest_peer: ingestPeer.toString(), repair_peer: repairPeer.toString(), redelete_peer: redeletePeer.toString(), stamp_hash128: hex(stampHash), file_tag: hex(fileTag), bound: boundPeers },
  hedged_nonce: nonceLog,
  stamp: { device_tag: hex(deviceTag), plaintext: hex(stampPlain), nonce: hex(stNonce), aad: hex(stAad), record: hex(stampRecord), frame: hex(frame(0x40, 0, stampRecord, 0)) },
  room_create: { body: hex(roomCreate) },
  http: { post_presign_put: { ...httpPost, body_utf8: new TextDecoder().decode(httpBody), authorization: authzHeader(httpPost) }, get_checkpoint: { ...httpGet, authorization: authzHeader(httpGet) }, put_checkpoint: { ...httpPut, body: 'checkpoint.blob', authorization: authzHeader(httpPut) }, chain_header: b64u(chain(bobCap)) },
  frames,
  frames_request_id,
  negative_bytes: negBytes,
  negative: [
    { id: 'NEG-01a', mutate: 'negative_bytes.NEG-01a_frame: op_delta[0].frame with lowest bit of last t_commit byte flipped', expect: 'relay ERROR 2 AUTH_FAILED and close (author_sig covers t_commit); a client receiving it raises ERR_SIG_INVALID' },
    { id: 'NEG-01b', mutate: 'negative_bytes.NEG-01b_frame: op_delta[0].frame with lowest bit of nonce byte 0 flipped (nonce is outside the signature)', expect: 'relay accepts and sequences (it cannot check t_commit); client raises ERR_COMMIT_MISMATCH before AEAD decrypt, drops the op' },
    { id: 'NEG-01c', mutate: 'polyglot: ciphertext re-encrypted under a second key with the same tag, t_commit recomputed under a key the client does not hold, re-signed by bob_seed', expect: 'client ERR_COMMIT_MISMATCH (test builds it at run time)' },
    { id: 'NEG-02', mutate: 'op_delta[0].frame sent on a socket authenticated with link_cert (READ)', expect: 'relay ERROR 1 WS_CAPABILITY_DENIED, 0 bytes persisted' },
    { id: 'NEG-03', mutate: 'chain.c2 recomputed with seq 3 instead of 2', expect: 'client ERR_RELAY_EQUIVOCATION' },
    { id: 'NEG-04', mutate: 'outer header flags byte = 0x01', expect: 'both sides reject ERROR 5 BAD_FRAME' },
    { id: 'NEG-05', mutate: 'capcert.bob_cert: role byte 3 -> 4 (signature unchanged)', expect: 'relay ERROR 2 AUTH_FAILED; client ERR_SIG_INVALID' },
    { id: 'NEG-06', mutate: 'epoch_rotate.record: replace last signature byte', expect: 'relay ERROR 2; client ignores record, keeps epoch 0' },
    { id: 'NEG-07', mutate: 'negative_bytes.NEG-07_chain: mallory self-signed WRITE leaf (issuer_pub = mallory) under carol ADMIN cert', expect: 'relay ERROR 2 (certs[0].issuer_pub != certs[1].subject_pub); client ERR_UNAUTHORIZED_WRITER' },
    { id: 'NEG-08', mutate: 'EPHEMERAL from the link READ cap with last_seq 2 and a wrong chain16', expect: 'no ERR_RELAY_EQUIVOCATION (rule (b) only from WRITE+ caps); presence shown' },
    { id: 'NEG-08b', mutate: 'EPHEMERAL body cap_id = bob_cap_id sent on a socket authenticated as link_cert', expect: 'relay drops it silently, never fanned out' },
    { id: 'NEG-09', mutate: 'negative_bytes.NEG-09: small-order public key (identity) with R = identity, S = 0', expect: 'verify returns false on both sides (cofactorless verify alone would accept)' },
    { id: 'NEG-10', mutate: 'negative_bytes.NEG-10: op_delta[0].author_sig with S replaced by S + L', expect: 'verify false (S >= L)' },
    { id: 'NEG-11', mutate: 'negative_bytes.NEG-11: R = identity encoded non-canonically (y = p + 1), S = k*a mod L so [S]B == R + [k]A holds', expect: 'verify false (non-canonical R; a verifier that skips the y < p check accepts it)' },
    { id: 'NEG-12', mutate: 'negative_bytes.NEG-12_wrap_entry: wrap with eph_pub = 32 zero bytes', expect: 'recipient X25519 shared secret is all zero: wrap rejected, epoch key not taken from it; senders never emit it' },
  ],
  negative_agent_bytes: negAgentBytes,
  negative_agent: negativeAgent,
};
writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + '\n');
console.log('ok', 'fixed_seeds', Object.keys(fixedSeeds).length, 'frames', Object.keys(frames).length, Object.keys(out).length, 'sections; op bodies', op1.body.length, op2.body.length, 'cap', bobCap.length, 'epoch rec', epochRecord.length, 'frag', fragment.length);
