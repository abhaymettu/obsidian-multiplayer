// TransportPort over a real WebSocket + fetch, for running honest-relay scenarios against a relay binary
// (OBRE1_RELAY_URL) or relay:mem.
import WebSocket from "ws";
import type { HttpReq, HttpRes, Socket, TransportPort } from "@obsidian-mp/core";
export class WsTransport implements TransportPort {
  async open(url: string): Promise<Socket> {
    const ws = new WebSocket(url); ws.binaryType = "nodebuffer";
    const msgCbs: Array<(f: Uint8Array) => void> = []; const early: Uint8Array[] = [];
    const closeCbs: Array<(c: number) => void> = []; let closed = false;
    ws.on("message", (d: Buffer) => { const f = new Uint8Array(d); if (!msgCbs.length) early.push(f); else for (const cb of msgCbs) cb(f); });
    ws.on("close", (code: number) => { closed = true; for (const cb of closeCbs) cb(code); });
    await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
    return {
      get open() { return !closed && ws.readyState === WebSocket.OPEN; },
      send(f) { if (ws.readyState === WebSocket.OPEN) ws.send(f, { binary: true }); },
      close(c) { ws.close(c ?? 1000); },
      onMessage(cb) { msgCbs.push(cb); while (early.length) cb(early.shift()!); },
      onClose(cb) { closeCbs.push(cb); },
    };
  }
  async http(req: HttpReq): Promise<HttpRes> {
    const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body ? Buffer.from(req.body) : undefined });
    const headers: Record<string, string> = {}; r.headers.forEach((v, k) => { headers[k] = v; });
    return { status: r.status, headers, body: new Uint8Array(await r.arrayBuffer()) };
  }
}
