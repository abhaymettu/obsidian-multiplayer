// Byte helpers shared by wire and crypto. Big-endian everywhere (SPEC 5.0).
const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

export const A = (s: string): Uint8Array => te.encode(s);
export const utf8 = (b: Uint8Array): string => td.decode(b);

export function cat(...xs: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const x of xs) n += x.length;
  const o = new Uint8Array(n);
  let p = 0;
  for (const x of xs) { o.set(x, p); p += x.length; }
  return o;
}
export const u8 = (v: number): Uint8Array => Uint8Array.of(v & 0xff);
export function u16(v: number): Uint8Array { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v); return b; }
export function u32(v: number): Uint8Array { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0); return b; }
export function u64(v: bigint | number): Uint8Array { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v)); return b; }

export function hex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}
export function unhex(s: string): Uint8Array {
  if (s.length % 2 !== 0 || /[^0-9a-f]/i.test(s)) throw new Error("bad hex");
  const o = new Uint8Array(s.length / 2);
  for (let i = 0; i < o.length; i++) o[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return o;
}

const B64U = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64U_REV = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64U_REV[B64U.charCodeAt(i)] = i;

/** RFC 4648 section 5 without padding (SPEC 5.19 B26). */
export function b64u(b: Uint8Array): string {
  let s = "";
  let i = 0;
  for (; i + 3 <= b.length; i += 3) {
    const n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
    s += B64U[n >> 18] + B64U[(n >> 12) & 63] + B64U[(n >> 6) & 63] + B64U[n & 63];
  }
  const r = b.length - i;
  if (r === 1) { const n = b[i] << 16; s += B64U[n >> 18] + B64U[(n >> 12) & 63]; }
  else if (r === 2) { const n = (b[i] << 16) | (b[i + 1] << 8); s += B64U[n >> 18] + B64U[(n >> 12) & 63] + B64U[(n >> 6) & 63]; }
  return s;
}
/** Strict decoder: rejects '=', whitespace, foreign bytes and non-zero trailing bits (B26). */
export function unb64u(s: string): Uint8Array {
  if (s.length % 4 === 1) throw new Error("b64u: bad length");
  const vals: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const v = c < 128 ? B64U_REV[c] : -1;
    if (v < 0) throw new Error("b64u: bad character");
    vals.push(v);
  }
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0, i = 0;
  for (; i + 4 <= vals.length; i += 4) {
    const n = (vals[i] << 18) | (vals[i + 1] << 12) | (vals[i + 2] << 6) | vals[i + 3];
    out[o++] = n >> 16; out[o++] = (n >> 8) & 255; out[o++] = n & 255;
  }
  const r = vals.length - i;
  if (r === 2) {
    if (vals[i + 1] & 15) throw new Error("b64u: trailing bits");
    out[o] = (vals[i] << 2) | (vals[i + 1] >> 4);
  } else if (r === 3) {
    if (vals[i + 2] & 3) throw new Error("b64u: trailing bits");
    const n = (vals[i] << 18) | (vals[i + 1] << 12) | (vals[i + 2] << 6);
    out[o++] = n >> 16; out[o] = (n >> 8) & 255;
  }
  return out;
}

/** true when s holds a C0 control character (U+0000 to U+001F) or DEL (U+007F) */
export function hasC0OrDel(s: string): boolean {
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c <= 0x1f || c === 0x7f) return true; }
  return false;
}
/** a path segment that cannot be one file name: holds `/`, `\\`, a C0 control or DEL */
export const segUnsafe = (s: string): boolean => s.includes("/") || s.includes("\\") || hasC0OrDel(s);

export function eq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** Constant-time compare for MACs. */
export function ctEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
export function cmp(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
export const zeros = (n: number): Uint8Array => new Uint8Array(n);
export const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

/** Sequential big-endian reader; throws WireError on overrun. */
export class Reader {
  p = 0;
  readonly dv: DataView;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  need(n: number): void { if (n < 0 || this.p + n > this.b.length) throw new WireError("BAD_FRAME", "truncated"); }
  bytes(n: number): Uint8Array { this.need(n); const o = this.b.slice(this.p, this.p + n); this.p += n; return o; }
  u8(): number { this.need(1); return this.b[this.p++]; }
  u16(): number { this.need(2); const v = this.dv.getUint16(this.p); this.p += 2; return v; }
  u32(): number { this.need(4); const v = this.dv.getUint32(this.p); this.p += 4; return v; }
  u64(): bigint { this.need(8); const v = this.dv.getBigUint64(this.p); this.p += 8; return v; }
  rest(): Uint8Array { const o = this.b.slice(this.p); this.p = this.b.length; return o; }
  get left(): number { return this.b.length - this.p; }
  end(): void { if (this.p !== this.b.length) throw new WireError("BAD_FRAME", "trailing bytes"); }
}

export type WireErrorCode = "BAD_FRAME" | "UNSUPPORTED_VERSION" | "FRAME_TOO_LARGE";
export class WireError extends Error {
  readonly code: WireErrorCode;
  constructor(code: WireErrorCode, msg: string) { super(`${code}: ${msg}`); this.code = code; }
}
