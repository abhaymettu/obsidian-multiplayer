// Scratch docs (forks judged and thrown away) must give their WASM memory back when freed. A Loro container handle
// (getText, getMap, a tree node's data, ...) holds the doc it came from: `fork.free()` while any handle taken from the
// fork is alive frees nothing, and the handles go only when the JS GC finalizes them, which a busy event loop with a
// small JS heap rarely does. At 54 agent entries/s that held one full-doc fork per entry and grew linear memory to
// Loro's 4 GiB ceiling (P3 LOAD-01, 2026-11-30 10:31). `scratchScope` frees every handle taken from a scratch doc
// (and from handles taken from those), then the docs, when the scope ends.
import { LoroDoc, LoroList, LoroMap, LoroMovableList, LoroText, LoroTree, LoroTreeNode, LoroCounter } from "loro-crdt";

type Wasm = { __wbg_ptr?: number; free(): void };
const owned = new WeakSet<object>();
let scope: Wasm[] | null = null;

const isWasm = (v: unknown): v is Wasm => typeof v === "object" && v !== null && typeof (v as Wasm).free === "function" && typeof (v as Wasm).__wbg_ptr === "number";
function adoptValue(v: unknown, depth = 0): void {
  if (!scope) return;
  if (isWasm(v)) { if (!owned.has(v)) { owned.add(v); scope.push(v); } return; }
  if (Array.isArray(v) && depth < 2) for (const e of v) adoptValue(e, depth + 1);
}
function wrap(cls: { prototype: object }, names: string[], getters: string[] = []): void {
  const p = cls.prototype as Record<string, unknown>;
  for (const n of names) {
    const orig = p[n];
    if (typeof orig !== "function" || (orig as { __obmpScratch?: boolean }).__obmpScratch) continue;
    const f = function (this: object, ...args: unknown[]) { const r = (orig as (...a: unknown[]) => unknown).apply(this, args); if (scope && owned.has(this)) adoptValue(r); return r; };
    (f as { __obmpScratch?: boolean }).__obmpScratch = true;
    p[n] = f;
  }
  for (const n of getters) {
    const d = Object.getOwnPropertyDescriptor(p, n);
    if (!d?.get || (d.get as { __obmpScratch?: boolean }).__obmpScratch) continue;
    const g = d.get;
    const f = function (this: object) { const r = g.call(this); if (scope && owned.has(this)) adoptValue(r); return r; };
    (f as { __obmpScratch?: boolean }).__obmpScratch = true;
    Object.defineProperty(p, n, { ...d, get: f });
  }
}
const CONTAINER = ["get", "getOrCreateContainer", "setContainer", "insertContainer", "pushContainer", "getAttached", "parent", "values", "entries"];
wrap(LoroDoc, ["getText", "getMap", "getList", "getMovableList", "getTree", "getCounter", "getContainerById", "getByPath", "fork", "forkAt"]);
for (const c of [LoroMap, LoroList, LoroMovableList, LoroText, LoroCounter]) wrap(c, CONTAINER);
wrap(LoroTree, [...CONTAINER, "createNode", "getNodeByID", "nodes", "roots"]);
wrap(LoroTreeNode, ["parent", "children", "createNode"], ["data"]);

function freeAll(list: Wasm[]) {
  // handles first, the docs they hold last (reverse adoption order); a doc the code already freed is skipped
  for (let i = list.length - 1; i >= 0; i--) { const h = list[i]!; if (h.__wbg_ptr) { try { h.free(); } catch { /* already gone */ } } }
  list.length = 0;
}
/** A bag of scratch objects filled over several synchronous `run`s (code that awaits between uses of one fork):
 *  docs passed to `adopt`, forks of them and every handle taken from them inside a `run` are freed by `free()`. */
export class ScratchBag {
  private list: Wasm[] = [];
  run<T>(fn: () => T): T { const outer = scope; scope = this.list; try { return fn(); } finally { scope = outer; } }
  adopt<D extends LoroDoc>(d: D): D { this.run(() => adoptValue(d)); return d; }
  free(): void { freeAll(this.list); }
}
/** Register `d` as a scratch doc of the running scope: it, and every handle taken from it inside the scope, is freed
 *  when the scope ends. Outside a scope it is returned unchanged (the caller frees it). */
export function scratchDoc<D extends LoroDoc>(d: D): D { adoptValue(d); return d; }
/** Mark `d` (a long-lived doc, e.g. a judge shadow) so handles taken from it inside a scope are freed when the scope
 *  ends, while `d` itself is not adopted: it outlives every scope and its owner frees it. */
export function scratchParent(d: LoroDoc): void { owned.add(d); }
/** Run `fn` with a scratch scope: docs passed to `scratchDoc` (and forks of them) are freed with all their handles at
 *  the end, whether `fn` returns or throws. Nothing taken from a scratch doc may outlive the scope. Scopes nest. */
export function scratchScope<T>(fn: () => T): T {
  const b = new ScratchBag();
  try { return b.run(fn); } finally { b.free(); }
}
/** A fork of `doc` at its head. Not `doc.fork()`: in loro-crdt 1.19.1 `fork()` (like `fromSnapshot` and a snapshot
 *  import into a new doc) keeps about 15 KB of WASM memory per call after `free()` (300-line note: 3,000 fork+free
 *  grew linear memory 1.6 -> 37.8 MiB), while `forkAt(frontiers())` gives the same doc and stays flat (2.1 -> 5.1 MiB,
 *  same text as fork() at every sampled step). Measured 2026-11-30, core-hardening RESULT. */
export function forkHead(doc: LoroDoc): LoroDoc { return doc.forkAt(doc.frontiers()); }
/** `fn` on a scratch fork of `doc` at `fr` (head when `fr` is undefined), freed with its handles after */
export function withFork<T>(doc: LoroDoc, fr: Parameters<LoroDoc["forkAt"]>[0] | undefined, fn: (f: LoroDoc) => T): T {
  return scratchScope(() => fn(scratchDoc(fr ? doc.forkAt(fr) : forkHead(doc))));
}
