#!/usr/bin/env python3
"""Writes contracts/obre1-v1.json from SPEC.md section 5 and checks it against obre1-vectors.json.
Usage: python3 contract.py <contracts_dir>   (prints 'ok ...' or exits 1)"""
import json, sys, os

V = "var"  # variable length, length given by the preceding field named in "len_of"
C = {
  "contract": "obre1-v1",
  "spec": "SPEC.md section 5",
  "conventions": {
    "endianness": "big",
    "concat": "||",
    "H128": "BLAKE3-256(x)[0..16]",
    "H64": "u64 big-endian from BLAKE3-256(x)[0..8], top bit cleared",
    "HMAC": "HMAC-SHA256",
    "HKDF": "HKDF-SHA256, L=32, HKDF(ikm, salt, info)",
    "AEAD": "XChaCha20-Poly1305, output ciphertext || tag16",
    "SIG": "Ed25519 RFC 8032 pure; S < L; R and A canonical (y < p); neither R nor A of small order ([8]P != identity); cofactorless [S]B == R + [k]A. Rust ed25519-dalek verify_strict; TS noble verify zip215:false plus an explicit small-order check on A and R",
    "X25519": "reject all-zero shared secret",
    "b64u": "base64url without padding",
  },
  "outer_frame": {"total": 16, "fields": [["version", 1, 1], ["frame_type", 1], ["flags", 1, 0], ["suite", 1, 1], ["epoch", 4], ["body_len", 4], ["request_id", 4]]},
  "suites": {"1": "XChaCha20-Poly1305 + CTX-HMAC-SHA256", "2": "reserved AES-256-GCM bulk"},
  "frame_types": {
    "0x01": {"name": "AUTH_CHALLENGE", "dir": "S2C", "body": [["nonce", 32], ["cur_epoch", 4], ["head_seq", 8], ["head_hash", 32], ["active_ckpt_id", 16], ["active_ckpt_seq", 8], ["admin_pub", 32]], "body_len": 132},
    "0x02": {"name": "AUTH_RESPONSE", "dir": "C2S", "body": [["chain_len", 1, "1..2"], ["certs", "223*chain_len"], ["proof_sig", 64], ["client_last_epoch", 4], ["client_last_seq", 8], ["client_last_hash", 32]]},
    "0x03": {"name": "AUTH_OK", "dir": "S2C", "body": [["conn_id", 4], ["role", 1], ["sync_plan", 1, {"1": "DELTA_TAIL", "2": "CHECKPOINT_THEN_TAIL", "3": "ROLLBACK_ERROR"}]], "body_len": 6},
    "0x04": {"name": "PING", "dir": "both", "body": [["nonce", 8]], "body_len": 8},
    "0x05": {"name": "PONG", "dir": "both", "body": [["nonce", 8]], "body_len": 8},
    "0x06": {"name": "ERROR", "dir": "S2C", "body": [["code", 2], ["msg_len", 2], ["msg", V, "msg_len"]]},
    "0x07": {"name": "SYNC_REQ", "dir": "C2S", "body": [["since_seq", 8], ["since_chain_hash", 32]], "body_len": 40},
    "0x08": {"name": "OP_BATCH", "dir": "S2C", "body": [["count", 4, "1..512"], ["entries", "SequencedEntry*count"]]},
    "0x09": {"name": "SYNC_CHECKPOINT", "dir": "S2C", "body": [["status", 1, {"1": "PROVISIONAL", "2": "VERIFIED"}], ["header", 213], ["author_sig", 64]], "body_len": 278},
    "0x0A": {"name": "SYNC_DONE", "dir": "S2C", "body": [["head_seq", 8], ["head_hash", 32]], "body_len": 40},
    "0x0B": {"name": "CAP_CERTS", "dir": "S2C", "body": [["n", 2], ["chains", "(chain_len u8 || certs 223*chain_len)*n"]], "max": 8388608, "request_id": "reply to CAP_QUERY: every frame of the reply echoes CAP_QUERY.request_id; server-pushed (join sync, OP_FANOUT author cap, live SYNC_CHECKPOINT author cap): 0"},
    "0x14": {"name": "CAP_QUERY", "dir": "C2S", "body": [["n", 2, "0 = all non-revoked caps"], ["cap_ids", "16*n"]], "max": 32002, "min_role": 1, "request_id": "client-chosen, nonzero to tell its CAP_CERTS reply from pushed CAP_CERTS (request_id 0)"},
    "0x10": {"name": "OP_DELTA", "dir": "C2S", "body": "ClientOp", "key": "K_op"},
    "0x11": {"name": "OP_COMMENT", "dir": "C2S", "body": "ClientOp", "key": "K_comment"},
    "0x12": {"name": "OP_ACK", "dir": "S2C", "body": [["op_id", 16], ["server_seq", 8], ["chain_hash", 32]], "body_len": 56},
    "0x13": {"name": "OP_FANOUT", "dir": "S2C", "body": "SequencedEntry"},
    "0x20": {"name": "EPHEMERAL", "dir": "both", "body": [["cap_id", 16], ["nonce", 24], ["ct", 144]], "body_len": 184, "key": "K_ephem"},
    "0x21": {"name": "PEER_GONE", "dir": "S2C", "body": [["cap_id", 16]], "body_len": 16, "request_id": "0", "note": "0.2.4: the last authenticated socket of cap_id left the room; sent only to authenticated sockets; the receiver drops every presence entry of the cap"},
    "0x30": {"name": "CHECKPOINT_COMMIT", "dir": "C2S", "body": [["header", 213], ["author_sig", 64]], "body_len": 277},
    "0x31": {"name": "CHECKPOINT_ATTEST", "dir": "C2S", "body": [["checkpoint_id", 16], ["keyed_state_digest", 32], ["cap_id", 16], ["sig", 64]], "body_len": 128, "sig_label": "obre1-attest-v1"},
    "0x32": {"name": "CHECKPOINT_DISPUTE", "dir": "C2S", "body": [["checkpoint_id", 16], ["keyed_state_digest", 32], ["cap_id", 16], ["sig", 64]], "body_len": 128, "sig_label": "obre1-dispute-v1"},
    "0x33": {"name": "CHECKPOINT_STATUS", "dir": "S2C", "body": [["checkpoint_id", 16], ["status", 1, {"1": "PROVISIONAL", "2": "VERIFIED", "3": "ROLLED_BACK"}]], "body_len": 17},
    "0x40": {"name": "STAMP_PUT", "dir": "C2S", "body": "StampRecord", "min_role": 3},
    "0x41": {"name": "STAMP_FANOUT", "dir": "S2C", "body": "StampRecord"},
    "0x50": {"name": "EPOCH_ROTATE", "dir": "C2S (ADMIN); S2C inside SequencedEntry", "body": "EpochRecord", "min_role": 4},
  },
  "structs": {
    "SequencedEntry": [["server_seq", 8], ["prev_chain_hash", 32], ["chain_hash", 32], ["server_ts_ms", 8], ["entry_type", 1, "0x10|0x11|0x50"], ["epoch", 4], ["entry_len", 4], ["entry", V, "entry_len"]],
    "ClientOp": [["op_id", 16], ["cap_id", 16], ["last_seq", 8], ["chain16", 16], ["n_parents", 1, "0..8"], ["parent_hash", "32*n_parents"], ["nonce", 24], ["ct_len", 4], ["ct_tag", V, "ct_len"], ["t_commit", 32], ["sig", 64]],
    "ClientOp.plain": [["doc_id", 16], ["kind", 1, {"1": "update", "2": "proposal"}], ["update", V]],
    "ClientOp.AAD": [["aad_version", 1, 2], ["frame_type", 1], ["room_id", 32], ["epoch", 4], ["op_id", 16], ["cap_id", 16], ["last_seq", 8], ["chain16", 16], ["n_parents", 1], ["parent_hash", "32*n_parents"]],
    "CapCert.payload": {"total": 159, "fields": [["version", 1, 1], ["room_id", 32], ["cap_id", 16], ["subject_pub", 32], ["subject_kx_pub", 32], ["role", 1, "1..4"], ["min_epoch", 4], ["expires_at", 8], ["flags", 1, "bit0 is_link, bit1 is_agent, bits 2..7 reserved 0"], ["issuer_pub", 32]]},
    "CapCert": {"total": 223, "fields": [["payload", 159], ["sig", 64]], "sig_label": "obre1-cap-v1"},
    "EPHEMERAL.plain": [["color_idx", 1, "0..7"], ["shape", 1, "0..7"], ["flags", 1, "bit0 agent, bit1 following"], ["initials", 3], ["name_len", 1, "0..40"], ["name", V, "name_len"], ["doc_id", 16], ["anchor_peer", 8], ["anchor_counter", 4], ["anchor_side", 1], ["head_peer", 8], ["head_counter", 4], ["ttl_ms", 2], ["last_seq", 8], ["chain16", 16]],
    "EPHEMERAL.AAD": [["aad_version", 1, 1], ["frame_type", 1, 32], ["room_id", 32], ["epoch", 4], ["cap_id", 16]],
    "EpochRecord.unsigned": [["version", 1, 1], ["room_id", 32], ["new_epoch", 4], ["prev_record_hash", 32], ["n_revoked", 2], ["revoked_cap_id", "16*n_revoked"], ["n_wraps", 2], ["wraps", "Wrap*n_wraps"], ["prev_key_box_nonce", 24], ["prev_key_box_ct", 48], ["epoch_key_source", 1, {"1": "OBRE1_ADMIN_WRAP", "2": "reserved KEYHIVE_BEEKEM"}], ["ext_len", 2], ["ext", V, "ext_len"], ["issuer_pub", 32]],
    "EpochRecord": [["unsigned", V], ["sig", 64]],
    "Wrap": {"total": 120, "fields": [["cap_id", 16], ["eph_pub", 32], ["nonce", 24], ["ct", 48]]},
    "ext_tlv": [["type", 1, {"1": "TRIM reserved"}], ["len", 2], ["value", V, "len"]],
    "CheckpointHeader": {"total": 213, "fields": [["version", 1, 1], ["room_id", 32], ["epoch", 4], ["checkpoint_id", 16], ["prev_checkpoint_id", 16], ["covers_seq", 8], ["covers_chain_hash", 32], ["keyed_state_digest", 32], ["blob_id", 16], ["blob_sha256", 32], ["blob_len", 8], ["author_cap_id", 16]]},
    "CheckpointBlob": [["nonce", 24], ["ct_tag", V], ["t_commit", 32]],
    "CheckpointBundle": [["n_docs", 4], ["docs", "(doc_id 16 || u32 len || loro_snapshot)*n_docs sorted by doc_id"], ["pad", "to multiple of 4096 via pad()"]],
    "StampRecord": [["device_tag", 16], ["file_tag", 16], ["slot", 1, "0..3"], ["nonce", 24], ["ct_len", 4], ["ct_tag", V, "ct_len"]],
    "Stamp.plain": [["doc_id", 16], ["h128", 16], ["frontiers", "canon_fr"]],
    "canon_vv": [["n", 4], ["entries", "(peer u64 || counter u32)*n sorted by peer ascending"]],
    "Fragment": [["role", 1], ["epoch", 4], ["K_epoch", 32], ["link_seed", 32], ["admin_pub", 32], ["chain_len", 1], ["certs", "223*chain_len"]],
    "Invite": [["prefix", "ASCII 'i1.'"], ["b64u", "role u8 || epoch u32 || K_epoch 32 || admin_pub 32 || chain_len u8 || certs 223*chain_len"]],
    "RoomCreate": {"total": 128, "fields": [["room_id", 32], ["admin_pub", 32], ["sig", 64]], "sig_label": "obre1-room-create-v1"},
  },
  "formulas": {
    "room_id": "HMAC(K_root, 'obre1-room-id-v1')",
    "K_epoch0": "HKDF(K_root, room_id, 'obre1-epoch-0-v1')",
    "salt_e": "room_id || u32(e)",
    "K_op": "HKDF(K_epoch[e], salt_e, 'obre1-op-aead-v1')",
    "K_commit": "HKDF(K_epoch[e], salt_e, 'obre1-ctx-commit-v1')",
    "K_ephem": "HKDF(K_epoch[e], salt_e, 'obre1-ephem-aead-v1')",
    "K_meta": "HKDF(K_epoch[e], salt_e, 'obre1-meta-aead-v1')",
    "K_comment": "HKDF(K_epoch[e], salt_e, 'obre1-comment-aead-v1')",
    "K_nonce": "HKDF(device_nonce_secret, room_id, 'obre1-nonce-key-v1')",
    "link_sign_seed": "HKDF(link_seed, empty, 'obre1-link-sign-v1')",
    "link_kx_priv": "HKDF(link_seed, empty, 'obre1-link-kx-v1')",
    "pad": "u32(len(pt)) || pt || 0x80 || 0x00* to bucket",
    "op_bucket": "smallest power of two >= 256 with 4+len+1 <= bucket, max 1048576",
    "ephemeral_bucket": "128 always (max plaintext 114 B)",
    "ckpt_bucket": "ceil((4 + len + 1) / 4096) * 4096",
    "nonce24": "HMAC(K_nonce, 'obre1-nonce-v1' || rand32 || u64(ctr) || u32(epoch) || u8(frame_type) || SHA256(pt))[0..24]",
    "t_commit": "HMAC(K_commit[e], 'obre1-ctx-v1' || nonce24 || u32(len(AAD)) || AAD || tag16)",
    "op_sig": "Ed25519(author, 'obre1-op-v1' || AAD || SHA256(ct_tag || t_commit))",
    "op_hash": "SHA256(ClientOp body)",
    "auth_proof": "Ed25519(leaf, 'obre1-auth-v1' || room_id || nonce32 || u32(cur_epoch))",
    "chain_hash": "SHA256('obre1-chain-v1' || chain_hash[s-1] || u64(s) || u32(epoch) || u8(entry_type) || SHA256(entry)); chain_hash[0] = 0^32; seq from 1",
    "epoch_sig": "Ed25519(issuer, 'obre1-epoch-v1' || unsigned)",
    "wrap_ss": "X25519(eph_priv, recipient_kx_pub), reject all-zero",
    "wrap_key": "HKDF(ss, room_id || u32(new_epoch), 'obre1-wrap-v1' || eph_pub || recipient_kx_pub || cap_id)",
    "wrap_aad": "'obre1-wrap-aad-v1' || room_id || u32(new_epoch) || cap_id",
    "prev_key_box": "AEAD(K_meta[new], nonce, 'obre1-prevkey-v1' || room_id || u32(new_epoch)).encrypt(K_epoch[new-1])",
    "ckpt_aad": "'obre1-ckpt-blob-v1' || room_id || u32(epoch) || checkpoint_id",
    "ckpt_t_commit": "HMAC(K_commit[e], 'obre1-ctx-v1' || nonce24 || u32(len(AAD_b)) || AAD_b || tag16)",
    "ckpt_sig": "Ed25519(author, 'obre1-ckpt-v1' || header)",
    "fingerprint": "SHA256('obre1-state-v1' || u32(n_docs) || (doc_id || canon_vv)* sorted by doc_id)",
    "keyed_state_digest": "HMAC(K_commit[e], 'obre1-digest-v1' || fingerprint)",
    "attest_sig": "Ed25519(attestor, 'obre1-attest-v1' || room_id || checkpoint_id || keyed_state_digest || cap_id)",
    "dispute_sig": "Ed25519(attestor, 'obre1-dispute-v1' || room_id || checkpoint_id || keyed_state_digest || cap_id)",
    "safety_fingerprint": "SHA256('obre1-fpr-v1' || admin_pub || u32(epoch) || chain_hash[covers_seq])[first 66 bits] as 6 BIP-39 English words",
    "blob_chunk_nonce": "0x00000000 || u64(i)  (AES-256-GCM, 12 B)",
    "blob_chunk_aad": "'obre1-blob-v1' || room_id || blob_id || u64(i) || u8(is_final)",
    "dedup_key": "BLAKE3(key=K_dedup, plaintext)",
    "file_tag": "HMAC(K_dedup, 'obre1-file-tag-v1' || doc_id)[0..16]",
    "stamp_aad": "'obre1-stamp-v1' || room_id || u32(epoch) || device_tag || file_tag || u8(slot)",
    "ingest_peer": "H64('obmp-ingest-v1' || doc_id || canon_fr(base) || BLAKE3-256(disk bytes) || u16(1))",
    "repair_peer": "H64('obmp-repair-v1' || doc_id || canon_fr(frontiers(B1)) || canon_fr(F_s))",
    "redelete_peer": "H64('obmp-redelete-v1' || doc_id || u64(repair_peer) || u32(repair_counter_start) || u64(delete_peer) || u32(delete_counter_start))",
    "room_create_sig": "Ed25519(admin, 'obre1-room-create-v1' || room_id || admin_pub)",
    "http_sig": "Ed25519(leaf, 'obre1-http-v1' || METHOD || 0x00 || path || 0x00 || u64(ts) || content_sha256), content_sha256 = SHA256(body) (SHA256 of empty for GET), sent as X-OBRE1-Content-SHA256",
    "http_headers": "X-OBRE1-Chain: b64u(chain_len || certs); X-OBRE1-Content-SHA256: b64u(content_sha256) (required); Authorization: OBRE1 <b64u(cap_id)>.<ts decimal>.<b64u(sig)>",
    "fragment_url": "https://mp-share.abhaymettu.com/r/<room_id_b64u>#v1.<b64u(Fragment)>",
    "sponsored_cap_id": "SHA256('obre1-sponsored-cap-v1' || certs[1].cap_id || certs[0].subject_pub)[0..16]",
    "tag32": "u32 big-endian of SHA256('obmp-peer-v1' || cap_id)[0..4]",
    "H31": "low 31 bits of u64 big-endian SHA256(x)[0..8]",
    "bound_peer": "bit 63 = 0 || bits 62..31 = tag32(cap_id) || bits 30..0 = random31 (human device, fork secondary) or H31(...) (agent replica)",
    "agent_replica_peer": "tag32(cap_id) << 31 | H31('obmp-agent-v1' || cap_id || replica_id16)",
    "rollback_peer": "H64('obmp-rollback-v1' || doc_id || cap_id || u64(a) || u64(b) || canon_fr(F_exec))",
  },
  "agent": {
    "source": "docs/SPEC.md errata E-A1..E-A9 (docs/UNIFIED-SPEC-v0.1.md section 2)",
    "capcert_flags": {"0x01": "is_link", "0x02": "is_agent (requires is_link and role in 1..3; v0.1 mints roles 1 and 3)", "0xFC": "reserved, MUST be 0"},
    "chain_rules": [
      "any cert with flags & 0xFC != 0 is invalid",
      "is_agent = 1 with is_link = 0 or role = 4 is invalid",
      "certs[1] (issuer of a length-2 chain) MUST have flags == 0",
      "a length-2 chain whose certs[1].role < 4 is the sponsored form: certs[1].issuer_pub == admin_pub, certs[1].role == 3, certs[1].flags == 0, certs[0].cap_id == sponsored_cap_id, certs[0].issuer_pub == certs[1].subject_pub, certs[0].flags == 0x03, certs[0].role <= certs[1].role, certs[0].expires_at != 0 and (certs[1].expires_at == 0 or certs[0].expires_at <= certs[1].expires_at), certs[0].min_epoch >= certs[1].min_epoch",
      "a non-ADMIN issuer issues only agent leaves",
      "no cert's cap_id is in the revoked set (voids every agent of a revoked sponsor)",
      "a cap_id already holding an accepted chain never takes a different chain (relay ERROR 2 at AUTH; client ERR_UNAUTHORIZED_WRITER)",
      "relay refuses at AUTH (ERROR 2) a sponsored leaf whose tag32 equals that of a different cap in caps",
    ],
    "chain_reject": {"relay": "ERROR 2 AUTH_FAILED (sig::validate_chain, not CapCert::parse)", "client": "ERR_UNAUTHORIZED_WRITER, entry not imported"},
    "agent_expiry_s": {"default": 86400, "options": [3600, 86400, 604800, 2592000], "sponsored_never": False, "admin_issued_never": "explicit confirm only"},
    "checkpoint": "is_agent caps never send CHECKPOINT_COMMIT, CHECKPOINT_ATTEST or CHECKPOINT_DISPUTE: relay ERROR 1, nothing persisted, no checkpoint presign; PROVISIONAL to VERIFIED needs an ADMIN commit or one attest (same keyed_state_digest) from a distinct person WRITE or ADMIN cap",
    "relay_socket": {"caps_columns": "is_agent INTEGER NOT NULL DEFAULT 0, sponsor BLOB NULL (32 B, certs[0].issuer_pub)"},
    "policy_doc_id": "0x00 * 15 || 0x01",
    "plaintext_kinds": {"0x10": [1, 2], "0x11": [2], "kind_2_never_targets": ["index doc", "policy doc"]},
    "protected_paths": ["**/AGENTS.md", "**/CLAUDE.md", "**/GEMINI.md", "**/SKILL.md", "**/.cursorrules", "**/.windsurfrules", "**/copilot-instructions.md", "**/.mcp.json", ".agents/**", "**/.obsidian/**", "**/.github/**", "**/.claude/**", "**/.codex/**", "**/.cursor/**", "**/.vscode/**"],
    "protected_path_agent_exceptions": [".agents/handoffs.jsonl (append-only line ops; create only)", ".agents/proposals/<own-slug>/** (any op)", "create only: folders .agents, .agents/proposals, .agents/proposals/<own-slug>"],
    "protected_path_match": "canonical tree path from index node names, NFC then simple case fold, '/' separators, at the entry's apply point",
    "slug": "[a-z0-9-]{1,32}, unique per share",
    "modes": ["read", "propose", "editor"],
    "states": ["live", "paused", "removed"],
  },
  "labels": [],
  "roles": {"1": "READ", "2": "COMMENT", "3": "WRITE", "4": "ADMIN"},
  "role_rules": {
    "READ": ["SYNC_REQ", "EPHEMERAL", "PING", "PONG", "CAP_QUERY", "GET checkpoint", "presign-get"],
    "COMMENT": ["+OP_COMMENT"],
    "WRITE": ["+OP_DELTA", "+STAMP_PUT", "+CHECKPOINT_COMMIT", "+CHECKPOINT_ATTEST", "+CHECKPOINT_DISPUTE", "+PUT checkpoint", "+presign-put"],
    "ADMIN": ["+EPOCH_ROTATE"],
    "denied": "ERROR code 1 WS_CAPABILITY_DENIED, 0 bytes persisted",
  },
  "relay_errors": {"1": "WS_CAPABILITY_DENIED", "2": "AUTH_FAILED", "3": "FRAME_TOO_LARGE", "4": "RATE_LIMITED", "5": "BAD_FRAME", "6": "CAS_CONFLICT", "7": "REVOKED", "8": "EPOCH_STALE", "9": "ROOM_NOT_FOUND", "10": "ANCHOR_PRUNED", "11": "UNSUPPORTED_VERSION", "12": "QUOTA_EXCEEDED"},
  "relay_errors_closing": [2, 3, 5, 7, 11],
  "body_caps": {"AUTH_RESPONSE": 555, "ERROR": 1028, "STAMP_PUT": 1024, "CAP_QUERY": 32002, "CAP_CERTS": 8388608, "EPOCH_ROTATE": 262144, "OP_DELTA": 1049600, "OP_COMMENT": 1049600, "OP_BATCH": "8388608 plus one oversize entry", "over_cap": "ERROR 3 and close", "fixed_mismatch": "ERROR 5"},
  "client_alerts": ["ERR_RELAY_EQUIVOCATION", "ERR_RELAY_ROLLBACK", "ERR_UNAUTHORIZED_WRITER", "ERR_SIG_INVALID", "ERR_COMMIT_MISMATCH", "ERR_DECODE_QUARANTINED", "ERR_CSPRNG_FAULT", "ERR_MASS_DELETE", "ERR_OSCILLATION", "ERR_DOUBLE_IMPORT", "ERR_NEEDS_NEWER_APP", "ERR_PROTECTED_PATH", "ERR_PEER_UNBOUND", "ERR_AGENT_MODE", "ERR_AGENT_LOOP", "ERR_MASS_WIPE_REMOTE", "ERR_PATH_TRAVERSAL"],
  "limits": {
    "preauth_frame_max": 4096, "auth_timeout_ms": 10000, "op_body_max": 1049600, "ephemeral_body": 184, "auth_idle_close_ms": 90000, "box_claim_window_ms": 600000, "box_claim_nonce_len": 16,
    "op_rate_per_s": 60, "op_burst": 120, "ephemeral_rate_per_s": 30, "ephemeral_burst": 60,
    "preauth_sockets_per_room_per_ip": 20, "sockets_per_room": 256, "checkpoint_max": 67108864,
    "blob_max": 209715200, "room_storage_max": 2147483648, "op_batch_max": 512, "parents_max": 8,
    "epoch_rotate_close_ms": 100, "http_ts_skew_s": 300, "http_replay_window_s": 600, "presign_ttl_s": 300,
    "stamp_device_tags_per_room": 64, "stamp_file_tags_per_room": 20000, "stamp_slots": 4,
    "ckpt_trigger_ops": 256, "ckpt_trigger_tail_bytes": 262144, "prune_grace_ms": 86400000,
    "equivocation_epoch_wait_ms": 5000, "ping_timeout_ms": 1500, "idle_ping_ms": 25000,
    "backoff_min_ms": 250, "backoff_max_ms": 30000, "blob_chunk": 1048576, "decode_watchdog_ms": 300,
    "decode_guard_encoded_max": 1049600, "decode_guard_change_num_max": 1000000,
    "agent_op_rate_per_sponsor_per_s": 120, "agent_bytes_per_cap_per_s": 2097152, "agent_sockets_per_sponsor": 16,
    "outbound_buffer_per_socket": 8388608, "outbound_buffer_global": 201326592, "preauth_sockets_per_ip": 64, "sync_req_rate_per_socket_per_s": 2,
  },
  "engine_constants": {
    "SETTLE_MS": 300, "HOLD_MAX_MS": 10000, "HOLD_MAX_DUAL_MS": 60000, "FLUSH_MS": 1000, "FLUSH_MAX_MS": 5000,
    "RING": 16, "D_MAX": 4096, "ONE_SHOT_BUDGET": 5000, "ALGO": 1,
    "GOVERNOR_HASHES": 8, "GOVERNOR_MIN_MS": 2000, "GOVERNOR_MAX_MS": 300000, "GOVERNOR_DOUBLINGS": 6, "GOVERNOR_RESET_MS": 600000,
    "MASS_DELETE": "vanished in 2000 ms window > max(5, ceil(0.10 * share_file_count)) or root missing or vault root changed",
    "HYDRATED": {"mobile": 3, "desktop": 32, "web": 8}, "SNAPSHOT_CACHE": 32,
    "RECYCLE_BYTES": {"mobile": 25165824, "desktop": 536870912}, "MOBILE_WASM_CEILING": 33554432,
    "TRASH_DAYS": 30, "ATTIC_DAYS": 30, "ATTIC_MAX": 268435456,
  },
  "vectors": "obre1-vectors.json",
}

def collect_labels(o, acc):
    import re
    if isinstance(o, str):
        for m in re.findall(r"(obre1-[a-z0-9-]+-v1|obmp-[a-z0-9-]+-v1)", o): acc.add(m)
    elif isinstance(o, dict):
        for v in o.values(): collect_labels(v, acc)
    elif isinstance(o, list):
        for v in o: collect_labels(v, acc)

def fixed_total(fields):
    t = 0
    for f in fields:
        if not isinstance(f[1], int): return None
        t += f[1]
    return t

def parse_cert(c):
    assert len(c) == 223
    return {"room": c[1:33], "cap_id": c[33:49], "subject_pub": c[49:81], "role": c[113], "min_epoch": int.from_bytes(c[114:118], "big"),
            "expires_at": int.from_bytes(c[118:126], "big"), "flags": c[126], "issuer_pub": c[127:159]}

def parse_chain(b):
    n = b[0]
    if n not in (1, 2) or len(b) != 1 + 223 * n: raise ValueError("chain length")
    return [parse_cert(b[1 + 223 * i: 1 + 223 * (i + 1)]) for i in range(n)]

def chain_verdict(certs, admin_pub, revoked=()):
    """E-A1 rules over parsed certs (signatures are checked by the TS core and the Rust relay, not here). None = valid."""
    import hashlib
    for c in certs:
        if c["flags"] & 0xFC: return "reserved flags"
        if c["flags"] & 2 and (not c["flags"] & 1 or c["role"] == 4): return "is_agent needs is_link and role < 4"
        if c["cap_id"] in revoked: return "revoked cap in chain"
    leaf = certs[0]
    if len(certs) == 1:
        return None if leaf["issuer_pub"] == admin_pub else "length-1 chain not issued by admin"
    iss = certs[1]
    if iss["flags"] != 0: return "issuer flags != 0"
    if leaf["issuer_pub"] != iss["subject_pub"]: return "issuer mismatch"
    if iss["issuer_pub"] != admin_pub: return "issuer not admin-issued"
    if iss["role"] == 4: return None
    if not leaf["flags"] & 2: return "non-ADMIN issuer, non-agent leaf"
    if iss["role"] != 3: return "sponsor role != 3"
    if leaf["flags"] != 3: return "sponsored leaf flags != 0x03"
    if leaf["cap_id"] != hashlib.sha256(b"obre1-sponsored-cap-v1" + iss["cap_id"] + leaf["subject_pub"]).digest()[:16]: return "cap_id not derived"
    if leaf["role"] > iss["role"]: return "leaf role > sponsor role"
    if leaf["expires_at"] == 0 or (iss["expires_at"] != 0 and leaf["expires_at"] > iss["expires_at"]): return "sponsored expiry"
    if leaf["min_epoch"] < iss["min_epoch"]: return "min_epoch"
    return None

def check_agent(vec):
    errs = []
    b = bytes.fromhex
    admin = b(vec["identities"]["admin_pub"])
    cc = vec["capcert"]
    for name, role in (("agent_link_write", 3), ("agent_link_read", 1), ("agent_sponsored_by_member", 3)):
        v = cc[name]; certs = parse_chain(b(v["chain"])); leaf = certs[0]
        if leaf["flags"] != 3 or leaf["role"] != role or leaf["expires_at"] == 0 or leaf["cap_id"].hex() != v["cap_id"]: errs.append(f"{name} fields")
        r = chain_verdict(certs, admin)
        if r: errs.append(f"{name} invalid: {r}")
    nb = vec["negative_agent_bytes"]
    bob_cap = b(vec["inputs"]["bob_cap_id"])
    want = {"NEG-13_chain": "is_agent needs is_link and role < 4", "NEG-14_chain": "issuer flags != 0", "NEG-15_chain": "reserved flags",
            "NEG-16_chain": "is_agent needs is_link and role < 4", "NEG-17_chain": "issuer flags != 0", "NEG-18_chain_role2": "sponsor role != 3",
            "NEG-18_chain_role1": "sponsor role != 3", "NEG-19_chain": "sponsored expiry", "NEG-20_chain": "non-ADMIN issuer, non-agent leaf",
            "NEG-20_chain_link": "non-ADMIN issuer, non-agent leaf", "NEG-22_chain": "cap_id not derived"}
    for k, w in want.items():
        got = chain_verdict(parse_chain(b(nb[k])), admin)
        if got != w: errs.append(f"{k}: {got!r} != {w!r}")
    n21 = nb["NEG-21"]
    if chain_verdict(parse_chain(b(n21["chain"])), admin) is not None: errs.append("NEG-21 base chain not valid")
    if chain_verdict(parse_chain(b(n21["chain"])), admin, {b(x) for x in n21["revoked_cap_ids"]}) != "revoked cap in chain": errs.append("NEG-21")
    n23 = nb["NEG-23"]
    c1, c2 = parse_chain(b(n23["accepted_chain"])), parse_chain(b(n23["second_chain"]))
    if chain_verdict(c1, admin) or chain_verdict(c2, admin) or n23["accepted_chain"] == n23["second_chain"] or c1[0]["cap_id"] != c2[0]["cap_id"]: errs.append("NEG-23 shape")
    if [n["id"] for n in vec["negative_agent"]] != ["NEG-%d" % i for i in range(13, 24)]: errs.append("negative_agent ids")
    if any(k.split("_")[0] not in {n["id"] for n in vec["negative_agent"]} for k in nb): errs.append("negative_agent_bytes id")
    # E-A3: agent checkpoint frames carry the agent cap_id
    aw = cc["agent_link_write"]["cap_id"]
    d = vec["checkpoint"]["agent_frames_denied"]
    if b(d["header"])[-16:].hex() != aw or b(d["attest_frame"])[16 + 48: 16 + 64].hex() != aw or b(d["dispute_frame"])[16 + 48: 16 + 64].hex() != aw: errs.append("E-A3 cap_id")
    for f, t in (("commit_frame", 0x30), ("attest_frame", 0x31), ("dispute_frame", 0x32)):
        fr = b(d[f]); want_len = C["frame_types"]["0x%02X" % t]["body_len"]
        if fr[1] != t or int.from_bytes(fr[8:12], "big") != want_len or len(fr) != 16 + want_len: errs.append(f"E-A3 {f}")
    if vec["checkpoint"]["agent_attest_not_counted"]["agent_attest_body"] != d["attest_frame"][32:]: errs.append("E-A3 attest body")
    return errs

def main():
    out = sys.argv[1]
    labels = set(); collect_labels(C, labels)
    C["labels"] = sorted(labels)
    errs = []
    # fixed totals
    if fixed_total(C["outer_frame"]["fields"]) != 16: errs.append("outer_frame")
    for k, v in C["frame_types"].items():
        if isinstance(v["body"], list) and "body_len" in v and fixed_total(v["body"]) != v["body_len"]:
            errs.append(f"frame {k} {fixed_total(v['body'])} != {v['body_len']}")
    for k, v in C["structs"].items():
        if isinstance(v, dict) and fixed_total(v["fields"]) != v["total"]:
            errs.append(f"struct {k} {fixed_total(v['fields'])} != {v['total']}")
    # labels are unique prefixes of nothing else (no label is a prefix of another)
    L = C["labels"]
    for a in L:
        for b in L:
            if a != b and b.startswith(a): errs.append(f"label prefix {a} {b}")
    # cross-check with vectors
    vec = json.load(open(os.path.join(out, "obre1-vectors.json")))
    b = lambda h: bytes.fromhex(h)
    if len(b(vec["capcert"]["bob_cert"])) != 223: errs.append("vec capcert len")
    if len(b(vec["checkpoint"]["header"])) != 213: errs.append("vec ckpt header len")
    rec = b(vec["epoch_rotate"]["record"])
    # parse EpochRecord with the layout
    p = 1 + 32 + 4 + 32
    nrev = int.from_bytes(rec[p:p+2], "big"); p += 2 + 16 * nrev
    nw = int.from_bytes(rec[p:p+2], "big"); p += 2 + 120 * nw
    p += 24 + 48 + 1
    el = int.from_bytes(rec[p:p+2], "big"); p += 2 + el + 32 + 64
    if p != len(rec): errs.append(f"epoch record parse {p} != {len(rec)}")
    for i, op in enumerate(vec["op_delta"]):
        fr = b(op["frame"]); body = fr[16:]
        if int.from_bytes(fr[8:12], "big") != len(body): errs.append(f"op{i} body_len")
        q = 32 + 8 + 16; n = body[q]; q += 1 + 32 * n + 24
        ctl = int.from_bytes(body[q:q+4], "big"); q += 4 + ctl + 32 + 64
        if q != len(body): errs.append(f"op{i} parse {q} != {len(body)}")
    st = b(vec["stamp"]["record"]); q = 16 + 16 + 1 + 24
    ctl = int.from_bytes(st[q:q+4], "big")
    if q + 4 + ctl != len(st): errs.append("stamp parse")
    if len(b(vec["room_create"]["body"])) != 128: errs.append("room_create len")
    # every fixed frame vector parses: outer header, frame type known, body_len matches header and fixed layout
    for name, hx in {**vec["frames"], **vec["frames_request_id"]}.items():
        fr = b(hx); ft = "0x%02X" % fr[1]
        if ft not in C["frame_types"]: errs.append(f"frame vec {name} type {ft}"); continue
        bl = int.from_bytes(fr[8:12], "big")
        if bl != len(fr) - 16: errs.append(f"frame vec {name} body_len {bl} != {len(fr)-16}")
        want = C["frame_types"][ft].get("body_len")
        if want is not None and bl != want: errs.append(f"frame vec {name} {bl} != fixed {want}")
    errs += check_agent(vec)
    if errs:
        print("FAIL", errs); sys.exit(1)
    json.dump(C, open(os.path.join(out, "obre1-v1.json"), "w"), indent=1)
    print(f"ok contract: {len(C['frame_types'])} frame types, {len(C['structs'])} structs, {len(L)} labels; vectors parse with layouts")

main()
