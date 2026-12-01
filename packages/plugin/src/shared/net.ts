// Browser transport and in-memory ports shared by plugin and Web Guest. No obsidian imports.
import type { ClockPort, HttpReq, HttpRes, KeyPort, RandomPort, Socket, StorePort, TransportPort } from "@obsidian-mp/core";

export function wsSocket(ws: WebSocket): Socket {
  ws.binaryType = "arraybuffer";
  const msg: Array<(f: Uint8Array) => void> = [];
  const closed: Array<(c: number) => void> = [];
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") return;
    const f = new Uint8Array(e.data as ArrayBuffer);
    for (const cb of msg) cb(f);
  });
  ws.addEventListener("close", (e) => {
    for (const cb of closed) cb(e.code);
  });
  return {
    send: (f) => ws.send(f),
    close: (code) => ws.close(code ?? 1000),
    onMessage: (cb) => void msg.push(cb),
    onClose: (cb) => void closed.push(cb),
    get open() {
      return ws.readyState === WebSocket.OPEN;
    },
  };
}

export function openSocket(url: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const s = wsSocket(ws);
    ws.addEventListener("open", () => resolve(s), { once: true });
    ws.addEventListener("error", () => reject(new Error("socket error")), { once: true });
  });
}

/** fetch-based HTTP (guest; CSP connect-src limits it to the relay origin). */
export function fetchTransport(): TransportPort {
  return {
    open: openSocket,
    async http(req: HttpReq): Promise<HttpRes> {
      const r = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body ? req.body.slice() : undefined,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => (headers[k] = v));
      return { status: r.status, headers, body: new Uint8Array(await r.arrayBuffer()) };
    },
  };
}

export const browserClock: ClockPort = {
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const cryptoRandom: RandomPort = { fill: (b) => void crypto.getRandomValues(b) };

/** In-memory KeyPort: the guest never persists keys (SPEC 5.13, 9). */
export function memoryKeyPort(): KeyPort {
  const m = new Map<string, Uint8Array>();
  return {
    get: async (n) => m.get(n)?.slice() ?? null,
    set: async (n, v) => void m.set(n, v.slice()),
  };
}

/** In-memory StorePort (guest: nothing persisted). `faultOnce` closes it for KILL-12: InvalidStateError on every call until reopen(). */
export function memoryStorePort(): StorePort & { faultOnce(): void; reopens: number } {
  const m = new Map<string, Uint8Array>();
  let fault = false;
  const port = {
    reopens: 0,
    faultOnce() {
      fault = true;
    },
    // like a closed IndexedDB connection: every call fails until reopen(), not just the first one
    check() {
      if (fault) throw new DOMException("The database connection is closing.", "InvalidStateError");
    },
    async get(s: string, k: string) {
      port.check();
      return m.get(s + "/" + k)?.slice() ?? null;
    },
    async put(s: string, k: string, v: Uint8Array) {
      port.check();
      m.set(s + "/" + k, v.slice());
    },
    async del(s: string, k: string) {
      port.check();
      m.delete(s + "/" + k);
    },
    async reopen() {
      fault = false;
      port.reopens++;
    },
  };
  return port;
}

/** Settings and the guest meta carry https://host; core takes the ws(s) base and derives http(s) from it. */
export function wsBase(url: string): string {
  return url.trim().replace(/^http(s?):/, "ws$1:").replace(/\/+$/, "");
}
