// `pnpm --filter @obsidian-mp/kill-suite relay:mem --port N`: the in-memory relay as a real HTTP + WebSocket
// server (SPEC 13 cross conformance: BUILD-2's relay/tests/conformance.rs runs against it).
// WebSocket: GET /v1/ws?room=<b64u>, binary frames only. HTTP: every other path goes to MemRelay.http.
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { MemRelay } from "./mem-relay.js";

const argv = process.argv.slice(2);
const pi = argv.indexOf("--port");
const port = pi >= 0 ? Number(argv[pi + 1]) : Number(process.env.PORT ?? 8787);
const relay = new MemRelay();

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k.toLowerCase()] = v;
    const body = chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined;
    const method = (req.method ?? "GET") as "GET" | "PUT" | "POST";
    relay.http({ method, url: `http://${req.headers.host ?? "127.0.0.1"}${req.url ?? "/"}`, headers, body })
      .then((r) => { res.writeHead(r.status, r.headers); res.end(Buffer.from(r.body)); })
      .catch((e: unknown) => { res.writeHead(500); res.end(String(e)); });
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
server.on("upgrade", (req, sock, head) => {
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname !== "/v1/ws") { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, (ws) => {
    const s = relay.connect(u.searchParams.get("room") ?? "");
    s.onMessage((f) => { if (ws.readyState === ws.OPEN) ws.send(f, { binary: true }); });
    s.onClose((code) => { if (ws.readyState === ws.OPEN) ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011); });
    ws.on("message", (data, isBinary) => {
      if (!isBinary) { ws.close(1003); return; }
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      s.send(new Uint8Array(buf));
    });
    ws.on("close", () => s.close(1000));
  });
});

server.listen(port, "127.0.0.1", () => { process.stdout.write(`relay:mem listening on ws://127.0.0.1:${port}\n`); });
