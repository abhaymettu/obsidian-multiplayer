// Seeded RNG (xorshift128+) and the zero RNG, both RandomPort.
import type { RandomPort } from "@obsidian-mp/core";
export class SeededRng implements RandomPort {
  private s0: bigint; private s1: bigint;
  constructor(seed: number | bigint) { this.s0 = BigInt(seed) ^ 0x9e3779b97f4a7c15n; this.s1 = (BigInt(seed) * 0xbf58476d1ce4e5b9n + 1n) & 0xffffffffffffffffn; for (let i = 0; i < 8; i++) this.next(); }
  next(): bigint { let s1 = this.s0; const s0 = this.s1; this.s0 = s0; s1 ^= (s1 << 23n) & 0xffffffffffffffffn; this.s1 = s1 ^ s0 ^ (s1 >> 17n) ^ (s0 >> 26n); return (this.s1 + s0) & 0xffffffffffffffffn; }
  int(n: number): number { return Number(this.next() % BigInt(n)); }
  float(): number { return Number(this.next() >> 11n) / 2 ** 53; }
  fill(b: Uint8Array): void { for (let i = 0; i < b.length; i += 8) { let v = this.next(); for (let j = 0; j < 8 && i + j < b.length; j++) { b[i + j] = Number(v & 0xffn); v >>= 8n; } } }
}
export const zeroRng: RandomPort = { fill(b: Uint8Array) { b.fill(0); } };
export const cryptoRng: RandomPort = { fill(b: Uint8Array) { globalThis.crypto.getRandomValues(b); } };
