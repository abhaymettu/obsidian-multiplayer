// Inflate one deflate-raw payload part at first engine spawn. Native DecompressionStream is preferred; fflate is the
// small fallback for WebViews without deflate-raw support.
import { inflateSync } from "fflate";

export interface PackedPart { z: string; n: number }

export function bytesFromBase64(z: string): Uint8Array {
  const bin = atob(z);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function inflatePart(p: PackedPart, forceFallback = false): Promise<Uint8Array> {
  const packed = bytesFromBase64(p.z);
  let out: Uint8Array;
  if (!forceFallback && typeof DecompressionStream === "function") {
    try {
      const stream = new Blob([packed as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      out = new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      out = inflateSync(packed);
    }
  } else out = inflateSync(packed);
  if (out.length !== p.n) throw new Error(`engine payload length mismatch: got ${out.length}, want ${p.n}`);
  return out;
}
