// Presence identity for carets, chips and list rows (SPEC 8, E7.3).
// Colour is never the only cue: every badge carries an SVG shape plus initials or "AI name".
// No obsidian imports: shared with packages/web-guest.
import { sha256 } from "@noble/hashes/sha2.js";
import { b64uDecode } from "./b64u";
import { spellBidi } from "./shield";
import type { PolicyView } from "@obsidian-mp/core";

export const SHAPES = ["circle", "square", "triangle", "diamond", "pentagon", "hexagon", "star", "cross"] as const;
export type ShapeName = (typeof SHAPES)[number];

/** Okabe-Ito, index = shape index. Index 7 is black on light themes and white on dark ones. */
export const PALETTE_LIGHT = ["#E69F00", "#56B4E9", "#009E73", "#F0E442", "#0072B2", "#D55E00", "#CC79A7", "#000000"] as const;
export const PALETTE_DARK = ["#E69F00", "#56B4E9", "#009E73", "#F0E442", "#0072B2", "#D55E00", "#CC79A7", "#FFFFFF"] as const;

/** Underline dash pattern per shape (on, off, ...) in px; [] = solid. */
export const DASHES: number[][] = [[1, 2], [], [4, 2], [2, 2], [6, 2], [6, 2, 1, 2], [3, 1, 1, 1], [8, 3]];

/** E7.3: color_idx = shape = first byte of SHA256(cap_id) mod 8, from the cap id alone. */
export function hashIndex(capIdB64u: string): number {
  return sha256(b64uDecode(capIdB64u))[0] % 8;
}

const settled = new Map<string, number>();
let settledKey = "";

/**
 * Peers in one room get distinct colour and shape slots while there are at most 8. Agents (the room policy, the same
 * on every device) settle first: each takes its E7.3 hash slot, and a collision probes to the next free slot in cap-id
 * order. People present (self included) then probe around the agents the same way, so "AI Claude" and "AM Abhay"
 * never share a colour and shape. Agent slots do not move when people come and go.
 */
export function settleAgentShapes(agentCapIds: string[], peopleCapIds: string[] = []): void {
  const agents = [...new Set(agentCapIds)].sort();
  const people = [...new Set(peopleCapIds)].filter((id) => !agents.includes(id)).sort();
  const key = agents.join(",") + "|" + people.join(",");
  if (key === settledKey) return;
  settledKey = key;
  settled.clear();
  const used = new Set<number>();
  for (const id of [...agents, ...people]) {
    let i = hashIndex(id);
    if (used.size < 8) while (used.has(i)) i = (i + 1) % 8;
    used.add(i);
    settled.set(id, i);
  }
}

export function presenceIndex(capIdB64u: string): number {
  return settled.get(capIdB64u) ?? hashIndex(capIdB64u);
}

export interface PeerView {
  capIdB64u: string;
  name: string;
  initials: string;
  agent: boolean;
  role?: string;
  path?: string;
  anchor?: number;
  head?: number;
}

export function peerIndex(p: PeerView): number {
  return presenceIndex(p.capIdB64u);
}

/** Visible badge text: initials for people, "AI <name>" for agents; bidi controls spelled out (C43). */
export function badgeText(p: PeerView): string {
  if (p.agent) return `AI ${spellBidi(p.name || "agent")}`;
  const i = spellBidi((p.initials || "").trim());
  return i || initialsOf(p.name);
}

/** 5.9 B24: up to 3 ASCII letters from the display name, "?" for non-ASCII names. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  let out = "";
  for (const w of words.slice(0, 3)) {
    const c = w[0];
    out += /^[A-Za-z]$/.test(c) ? c.toUpperCase() : "?";
  }
  if (words.length === 1 && /^[A-Za-z]{2}/.test(words[0])) out = words[0].slice(0, 2).toUpperCase();
  return out.slice(0, 3);
}

export function ariaLabel(p: PeerView): string {
  const role = p.role ?? (p.agent ? "agent" : "collaborator");
  return `${p.name || badgeText(p)}, ${role}, ${SHAPES[peerIndex(p)]}`;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function regular(n: number, r: number, cx: number, cy: number, rot = -Math.PI / 2): string {
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = rot + (i * 2 * Math.PI) / n;
    pts.push(`${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`);
  }
  return pts.join(" ");
}

function star(cx: number, cy: number, ro: number, ri: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? ri : ro;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    pts.push(`${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`);
  }
  return pts.join(" ");
}

/** Geometry of each shape in a 12 x 12 box. */
export const SHAPE_GEOMETRY: Array<{ tag: "circle" | "rect" | "polygon"; attrs: Record<string, string> }> = [
  { tag: "circle", attrs: { cx: "6", cy: "6", r: "5" } },
  { tag: "rect", attrs: { x: "1.5", y: "1.5", width: "9", height: "9", rx: "0.6" } },
  { tag: "polygon", attrs: { points: "6,0.8 11.4,10.6 0.6,10.6" } },
  { tag: "polygon", attrs: { points: "6,0.4 11.6,6 6,11.6 0.4,6" } },
  { tag: "polygon", attrs: { points: regular(5, 5.7, 6, 6.4) } },
  { tag: "polygon", attrs: { points: regular(6, 5.6, 6, 6, 0) } },
  { tag: "polygon", attrs: { points: star(6, 6.4, 6, 2.5) } },
  { tag: "polygon", attrs: { points: "4.3,0.8 7.7,0.8 7.7,4.3 11.2,4.3 11.2,7.7 7.7,7.7 7.7,11.2 4.3,11.2 4.3,7.7 0.8,7.7 0.8,4.3 4.3,4.3" } },
];

export function shapeSvg(doc: Document, idx: number, cls = "obmp-shape"): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("data-shape", SHAPES[idx]);
  const g = SHAPE_GEOMETRY[idx];
  const el = doc.createElementNS(SVG_NS, g.tag);
  for (const [k, v] of Object.entries(g.attrs)) el.setAttribute(k, v);
  svg.appendChild(el);
  return svg;
}

/** Badge: shape + text on the peer colour. Used on carets, chips and list rows. */
export function badgeEl(doc: Document, p: PeerView, extraCls = ""): HTMLElement {
  const idx = peerIndex(p);
  const el = doc.createElement("span");
  el.className = `obmp-badge obmp-c${idx}${p.agent ? " obmp-agent" : ""}${extraCls ? " " + extraCls : ""}`;
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", ariaLabel(p));
  el.setAttribute("data-cap", p.capIdB64u);
  el.appendChild(shapeSvg(doc, idx));
  const t = doc.createElement("span");
  t.className = "obmp-badge-text";
  t.textContent = badgeText(p);
  el.appendChild(t);
  return el;
}

/** Fixed-width avatar for list rows: shape + initials, "AI" for agents (the row carries the name). */
export function avatarEl(doc: Document, p: PeerView): HTMLElement {
  const el = badgeEl(doc, p, "obmp-avatar");
  const t = el.querySelector(".obmp-badge-text");
  if (t) t.textContent = p.agent ? "AI" : badgeText(p);
  return el;
}

/** Presence is self-described. A cap that is an agent in the policy doc is drawn as that agent, under the policy name. */
export function trustPresence<P extends { capIdB64u: string; name?: string; agent?: boolean }>(peers: P[], policy: PolicyView): P[] {
  const agents = new Map(policy.agents.map((a) => [a.capIdB64u, a] as const));
  return peers.map((p) => {
    const a = agents.get(p.capIdB64u);
    return a ? { ...p, agent: true, name: a.name } : p;
  });
}

/** vault path of an op path: core names folder-share files `<root>/<rel>`; a bare relative path joins the root */
export function vaultPathFor(root: string, path: string | undefined): string {
  const p = path ?? "";
  if (!p || /\.(md|canvas|base)$/i.test(root) || p === root) return root;
  if (p.startsWith(root + "/")) return p;
  return `${root}/${p.replace(/^\/+/, "")}`;
}
