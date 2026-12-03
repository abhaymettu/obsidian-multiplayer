// The Web Guest's HTTP transport: a plain browser page, so the browser's fetch (Obsidian's requestUrl exists only
// inside the app). CSP connect-src limits it to the relay origin.
import type { HttpReq, HttpRes, TransportPort } from "@obsidian-mp/core";
import { openSocket } from "../../plugin/src/shared/net";

export function fetchTransport(): TransportPort {
  return {
    open: openSocket,
    async http(req: HttpReq): Promise<HttpRes> {
      const r = await window.fetch(req.url, {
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
