import { LoroMap } from "loro-crdt";

/** A LoroMap's keys. loro-crdt declares `keys()` twice, as `string[]` and as `any[]`; this keeps the string type. */
export const keysOf = (m: LoroMap): string[] => m.keys() as string[];

/** `v instanceof LoroMap`, narrowed to `LoroMap<Record<string, unknown>>` (plain instanceof gives `LoroMap<any>`). */
export const isLoroMap = (v: unknown): v is LoroMap => v instanceof LoroMap;
