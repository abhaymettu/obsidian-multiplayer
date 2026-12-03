// HTTP for the Node agent over node:http and node:https. The agent never runs inside Obsidian, so Obsidian's
// requestUrl is not there; this keeps the agent off the browser fetch global the plugin directory checks for.
import { setTimeout, clearTimeout } from "node:timers";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";

export interface NodeHttpRes { status: number; headers: Record<string, string>; body: Uint8Array }

/** One request, the whole body buffered. Redirects are returned as they are, never followed. `timeoutMs` bounds the whole exchange. */
export function nodeHttp(url: string, o: { method?: string; headers?: Record<string, string>; body?: Uint8Array; timeoutMs?: number } = {}): Promise<NodeHttpRes> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") { reject(new Error(`unsupported URL scheme ${u.protocol}`)); return; }
    const headers = { ...o.headers, ...(o.body ? { "content-length": String(o.body.length) } : {}) };
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: o.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => { chunks.push(c); });
      res.on("error", (e) => { clearTimeout(timer); reject(e); });
      res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode ?? 0, headers: flat(res.headers), body: new Uint8Array(Buffer.concat(chunks)) }); });
    });
    const timer = o.timeoutMs ? setTimeout(() => req.destroy(new Error(`no answer within ${o.timeoutMs} ms`)), o.timeoutMs) : undefined;
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end(o.body);
  });
}

function flat(h: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(", ") : v;
  return out;
}
