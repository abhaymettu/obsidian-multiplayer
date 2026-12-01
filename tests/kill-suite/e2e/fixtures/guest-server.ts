// Static server for the built Web Guest with the SPEC 9 headers (same values BUILD-2's Caddy sends).
// Used when OBMP_GUEST_URL is not set; records every request it sees for the KILL-11 audit.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import type { AddressInfo } from "node:net";
import { REPO } from "./obsidian";

export const GUEST_DIST = join(REPO, "packages", "web-guest", "dist");

export function specCsp(connect = "wss://mp-relay.abhaymettu.com https://mp-relay.abhaymettu.com"): string {
  return `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src ${connect}; img-src 'self' blob: data:; font-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
}

export function guestHeaders(connect?: string): Record<string, string> {
  return {
    "Content-Security-Policy": specCsp(connect),
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

export interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
}

export interface GuestServer {
  origin: string;
  seen: SeenRequest[];
  close(): Promise<void>;
}

/** relayHttp: e.g. "http://127.0.0.1:8787"; the page's meta and CSP point at it. */
export async function startGuestServer(relayHttp: string, port = 0): Promise<GuestServer> {
  if (!existsSync(join(GUEST_DIST, "index.html"))) throw new Error("guest not built: pnpm --filter @obsidian-mp/web-guest build");
  const relayWs = relayHttp.replace(/^http/, "ws");
  const connect = `${relayWs} ${relayHttp}`;
  const seen: SeenRequest[] = [];
  const index = readFileSync(join(GUEST_DIST, "index.html"), "utf8").replace(/(<meta name="obmp-relay" content=")[^"]*(")/, `$1${relayHttp}$2`);
  const server: Server = createServer((req, res) => {
    seen.push({ method: req.method ?? "GET", url: req.url ?? "", headers: req.headers });
    const url = new URL(req.url ?? "/", "http://x");
    const headers = guestHeaders(connect);
    let file: string | null = null;
    if (url.pathname.startsWith("/r/") || url.pathname === "/") file = null;
    else {
      const p = normalize(join(GUEST_DIST, url.pathname));
      if (p.startsWith(GUEST_DIST) && existsSync(p) && statSync(p).isFile()) file = p;
      else {
        res.writeHead(404, headers).end("not found");
        return;
      }
    }
    if (!file) {
      res.writeHead(200, { ...headers, "Content-Type": TYPES[".html"], "Cache-Control": "no-store" }).end(index);
      return;
    }
    res.writeHead(200, { ...headers, "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const bound = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${bound}`,
    seen,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
