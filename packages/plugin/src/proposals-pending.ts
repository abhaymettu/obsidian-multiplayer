// Pending proposals for one vault path, with agent names, presence shapes and the proposed text (inline review, 4.6).
import type { ProposalInfo } from "@obsidian-mp/core";
import type { Controller } from "./controller";
import { presenceIndex } from "./shared/presence";

export interface PendingProposal extends ProposalInfo {
  name: string;
  shape: number;
  /** proposed body, only when the core exposes it (handle.proposalText, a core ask) */
  text?: string;
}

export function pendingFor(ctrl: Controller, vaultPath: string): PendingProposal[] {
  const rec = ctrl.recordFor(vaultPath);
  if (!rec) return [];
  const room = rec.room_id_b64u;
  const h = ctrl.handle(room) as (ReturnType<Controller["handle"]> & { proposalText?: (p: string, pid: string) => string | undefined }) | undefined;
  if (!h || h.role < 3) return [];
  const rel = ctrl.relPath(rec, vaultPath);
  const agents = new Map(ctrl.policy(room).agents.map((a) => [a.capIdB64u, a.name]));
  return ctrl.proposalsFor(room, rel).map((p) => {
    let text: string | undefined;
    try {
      // the Worker snapshot keys proposals by vault path and already carries the text (U3): ask by share path only when absent
      text = p.text ?? h.proposalText?.(rel, p.pidHex);
    } catch {
      text = undefined;
    }
    return { ...p, name: (p.fromCapB64u && agents.get(p.fromCapB64u)) || "Agent", shape: p.fromCapB64u ? presenceIndex(p.fromCapB64u) : 0, text };
  });
}
