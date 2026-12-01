// Anti-loop delivery rules L1 to L3 (UNIFIED-SPEC 5.5): own events never return (L1); by default an agent receives
// people's edits and handoff lines addressed to it or to `anyone` (L2); steer only from people, and unverified
// steer (Native) only with `steer_unverified` (L3, 1.4).
import type { BackendEvent } from "../backend/types.js";
import type { Mutants } from "../mutants.js";

export interface DeliveryOpts { me: string; origin?: "human" | "any"; steerUnverified?: boolean; mutant?: Mutants }
export function deliver(ev: BackendEvent, o: DeliveryOpts): boolean {
  const origin = o.mutant?.agentOriginEvents ? "any" : o.origin ?? "human";
  switch (ev.type) {
    case "file":
      if (ev.origin === "self") return false;
      if (ev.origin === "agent") return origin === "any";
      return true;
    case "handoff":
      if (ev.origin === "self" || ev.line.from === o.me) return false;
      if (origin === "any") return true;
      return ev.line.to === undefined || ev.line.to === "anyone" || ev.line.to === o.me;
    case "steer":
      if (!ev.verified && !o.steerUnverified) return false;
      return ev.target === undefined || ev.target === o.me.toLowerCase();
    default:
      return true;
  }
}
