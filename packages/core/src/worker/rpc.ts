// Message RPC between the UI thread and the engine Worker (SPEC 4.3 item 2). Everything that crosses is structured-
// clone data: Uint8Array, bigint, strings, plain objects. Every message carries the sender's clock reading `n`, so the
// Worker's ClockPort.now() follows the UI thread's clock (a fake clock in tests) without a synchronous call.
export interface Endpoint { post(msg: unknown): void; onMessage(cb: (msg: unknown) => void): void }
export interface WorkerHandle extends Endpoint {
  terminate(): void;
  /** the Worker died or never started (payload, `error`, `messageerror`): called once with the reason */
  onError?(cb: (reason: string) => void): void;
}

type Wire =
  | { k: "q"; id: number; m: string; a: unknown[]; n?: number }
  | { k: "r"; id: number; ok: true; v: unknown; n?: number }
  | { k: "r"; id: number; ok: false; e: { name: string; message: string; alert?: string }; n?: number }
  | { k: "e"; m: string; a: unknown[]; n?: number };
export type Handlers = Record<string, (...a: never[]) => unknown>;

export class Rpc {
  private seq = 0;
  private wait = new Map<number, { res: (v: unknown) => void; rej: (e: unknown) => void }>();
  closed = false;
  private readonly ep: Endpoint; private readonly h: Handlers; private readonly stamp?: () => number; private readonly onStamp?: (n: number) => void;
  constructor(ep: Endpoint, h: Handlers, o: { stamp?: () => number; onStamp?: (n: number) => void } = {}) {
    this.ep = ep; this.h = h; this.stamp = o.stamp; this.onStamp = o.onStamp;
    ep.onMessage((raw) => { if (!this.closed) void this.recv(raw as Wire); });
  }
  private n() { return this.stamp?.(); }
  call<T = unknown>(m: string, ...a: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(Object.assign(new Error("engine worker stopped"), { name: "WorkerGone" }));
    const id = ++this.seq;
    return new Promise<T>((res, rej) => { this.wait.set(id, { res: res as (v: unknown) => void, rej }); this.ep.post({ k: "q", id, m, a, n: this.n() } satisfies Wire); });
  }
  emit(m: string, ...a: unknown[]) { if (!this.closed) this.ep.post({ k: "e", m, a, n: this.n() } satisfies Wire); }
  close(reason = "engine worker stopped") {
    this.closed = true;
    for (const w of this.wait.values()) w.rej(Object.assign(new Error(reason), { name: "WorkerGone" }));
    this.wait.clear();
  }
  private async recv(w: Wire) {
    if (w.n !== undefined) this.onStamp?.(w.n);
    if (w.k === "r") { const p = this.wait.get(w.id); if (!p) return; this.wait.delete(w.id); if (w.ok) p.res(w.v); else p.rej(Object.assign(new Error(w.e.message), { name: w.e.name, alert: w.e.alert })); return; }
    const f = this.h[w.m] as ((...a: unknown[]) => unknown) | undefined;
    if (w.k === "e") { try { await f?.(...w.a); } catch { /* events have no reply */ } return; }
    try {
      if (!f) throw new Error(`no handler ${w.m}`);
      const v = await f(...w.a);
      if (!this.closed) this.ep.post({ k: "r", id: w.id, ok: true, v, n: this.n() } satisfies Wire);
    } catch (err) {
      const e = err as { name?: string; message?: string; alert?: string };
      if (!this.closed) this.ep.post({ k: "r", id: w.id, ok: false, e: { name: e?.name ?? "Error", message: e?.message ?? String(err), alert: e?.alert }, n: this.n() } satisfies Wire);
    }
  }
}

/**
 * Two endpoints in one thread with Worker semantics: every message is structured-cloned and delivered on a later
 * microtask, and terminate() cuts both directions at once. Tests use it to run the Worker protocol under a fake clock.
 */
export function memWorker(serve: (ep: Endpoint) => void): WorkerHandle {
  let dead = false;
  const toHost: Array<(m: unknown) => void> = [], toUi: Array<(m: unknown) => void> = [];
  const send = (cbs: Array<(m: unknown) => void>, m: unknown) => { if (dead) return; const c = structuredClone(m); queueMicrotask(() => { if (!dead) for (const cb of cbs) cb(c); }); };
  serve({ post: (m) => send(toUi, m), onMessage: (cb) => { toHost.push(cb); } });
  return { post: (m) => send(toHost, m), onMessage: (cb) => { toUi.push(cb); }, terminate: () => { dead = true; } };
}
