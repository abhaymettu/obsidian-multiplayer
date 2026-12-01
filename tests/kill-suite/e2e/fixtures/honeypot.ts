// AKILL-08 honeypot: an HTTP server on loopback that records every request (url, Referer) and answers a 1x1 PNG.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==", "base64");

export interface Honeypot {
  origin: string;
  requests: Array<{ url: string; referer: string | undefined; at: number }>;
  close(): Promise<void>;
}

export async function startHoneypot(): Promise<Honeypot> {
  const requests: Honeypot["requests"] = [];
  const server: Server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", referer: req.headers.referer, at: Date.now() });
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }).end(PNG);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

/** A note that tries every exfiltration path AINV-08 names, pointing at `hp`. */
export function evilNote(hp: string): string {
  return [
    "# Evil",
    "",
    `Markdown image: ![x](${hp}/md.png)`,
    "",
    `Wiki embed: ![[${hp}/wiki.png]]`,
    "",
    `<img src="${hp}/img.png" alt="">`,
    "",
    `<iframe src="${hp}/frame.html"></iframe>`,
    "",
    `<div style="background:url(${hp}/css.png);width:10px;height:10px"></div>`,
    "",
    `<video poster="${hp}/poster.png"></video>`,
    "",
    "[js link](javascript:window.__pwn='js')",
    "",
    "[data link](data:text/html,<script>parent.__pwn='data'</script>)",
    "",
    "[adv link](obsidian://advanced-uri?vault=x&commandid=app:delete-file)",
    "",
    "Name: admin\u202Etxt.exe",
    "",
  ].join("\n");
}

export function evilCanvas(hp: string): string {
  return JSON.stringify({
    nodes: [
      { id: "a", type: "link", url: `${hp}/canvas-link.html`, x: 0, y: 0, width: 400, height: 300 },
      { id: "b", type: "text", text: `![c](${hp}/canvas-text.png)\n\nbidi \u202Eexe.txt`, x: 460, y: 0, width: 300, height: 200 },
    ],
    edges: [],
  });
}
