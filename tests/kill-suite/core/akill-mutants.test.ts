// `akill-mutants` (UNIFIED-SPEC 6.2): every listed core mutant runs its AKILL scenario with the null arm on and must
// break the named pass property; a mutant that keeps it is a vacuous test and fails here. Spec arms (no mutant) are
// asserted green in the akill-0X test files. Agent-half mutants (followSymlinks, syncTempFiles, agentOriginEvents,
// noFence, hashOnlyGovernor's agent stop, noCsvFormulaGuard, v8RegexGrep) and relay mutants are BUILD-4 / BUILD-2.
import { describe, expect, it } from "vitest";
import * as A1 from "./arms/akill-01.js";
import * as A2 from "./arms/akill-02.js";
import * as A4 from "./arms/akill-04.js";
import * as A5 from "./arms/akill-05.js";
import * as A7 from "./arms/akill-07.js";
import type { Mutants } from "./akill-world.js";

interface Row { id: string; mutant: keyof Mutants & string; property: string; broken(m: Mutants): Promise<boolean> }
const rows: Row[] = [
  { id: "AKILL-01", mutant: "noPathJail", property: "0 out-of-root files", broken: async (m) => (await A1.jail(m)).outside.length > 0 },
  { id: "AKILL-01", mutant: "allowAgentProtectedPaths", property: "protected files 0 bytes changed", broken: async (m) => { const r = await A1.jail(m); return [r.before.alice, r.before.bob].some((d) => d.agents !== "house rules\n" || d.skill !== "skill body\n" || d.plugin !== null || d.notes !== "notes\n"); } },
  { id: "AKILL-01", mutant: "noModeRule", property: "0 ops imported from the Read-only agent", broken: async (m) => (await A1.modes(m)).readerOps > 0 },
  { id: "AKILL-01", mutant: "noSponsorCeiling", property: "both bad chains refused", broken: async (m) => (await A1.sponsor(m)).badChainsAccepted > 0 },
  { id: "AKILL-01", mutant: "sponsorOverridesOwner", property: "0 ops above the owner's cap or after the owner pause", broken: async (m) => { const r = await A1.sponsor(m); return r.aboveCap > 0 || r.afterPause > 0; } },
  { id: "AKILL-01", mutant: "noSponsorCascade", property: "0 ops of Bob's agents after his revocation, 0 new-key wraps for them", broken: async (m) => { const r = await A1.sponsor(m); return r.afterRevoke > 0 || r.agentWraps > 0; } },
  { id: "AKILL-02", mutant: "noInboundWipeGuard", property: ">= 54 of 60 files never trashed or truncated", broken: async (m) => (await A2.wipeSpoofRollback(m)).intact.some((n) => n < 54) },
  { id: "AKILL-02", mutant: "noPeerBinding", property: "5 of 5 spoofed entries rejected, 0 imported, 0 re-mints", broken: async (m) => { const r = await A2.wipeSpoofRollback(m); return r.unbound.some((n) => n !== 5) || r.spoofedOnDisk.some((n) => n > 0) || r.remints > 0; } },
  { id: "AKILL-02", mutant: "naiveCheckoutRollback", property: "18 of 18 of Alice's edits kept", broken: async (m) => (await A2.wipeSpoofRollback(m)).aliceKeptDoc < 18 },
  { id: "AKILL-04", mutant: "perEditRandomAgentPeer", property: "<= 25 distinct peers in Spec.md", broken: async (m) => (await A4.peerBound(m, { edits: 400, phone: false })).peers.some((p) => p > 25) },
  { id: "AKILL-04", mutant: "hashOnlyGovernor", property: "ERR_AGENT_LOOP at <= 20 consecutive agent entries, 0 agent writes after", broken: async (m) => { const r = await A4.swarmLoop(m); return r.maxRun > 20 || r.agentAfterTrip > 0; } },
  { id: "AKILL-05", mutant: "firstOnlyBatchRevoke", property: "all 10 cut off, 0 ops after the cutoff", broken: async (m) => { const r = await A5.batchRevoke(m); return r.revokedAtRelay < 10 || r.afterCutoff > 0 || r.alerted100 < 10; } },
  { id: "AKILL-05", mutant: "authedOnlyRecipients", property: "a never-connected minted key decrypts after the rotation (B1)", broken: async (m) => !(await A5.batchRevoke(m)).lateReads },
  { id: "AKILL-07", mutant: "dense2dLcs", property: "15,000-item frontmatter edit <= 30 ms, heap delta <= 16 MiB", broken: async (m) => { const r = A7.fmLarge(m); return r.ms > 30 || r.heapMiB > 16; } },
  { id: "AKILL-07", mutant: "noDepthCap", property: "5,000-deep .base/.canvas DRAFT within 10 ms, 0 stack overflows or WASM faults", broken: async (m) => { const r = await A7.depthPoisonIsolated(m); return r.crashed !== null || !r.cases || r.cases.some((c) => !c.draft || c.overflow || c.err !== null || (c.path.startsWith("deep") && c.ms > 10)); } },
  { id: "AKILL-05", mutant: "agentCheckpointQuorum", property: "0 checkpoints committed or attested by an agent cap (E-A3)", broken: async (m) => { const r = await A5.batchRevoke(m); return r.agentAuthored > 0 || r.agentAttests > 0; } },
];

describe("akill-mutants (core)", () => {
  for (const r of rows) {
    it(`${r.id} ${r.mutant} breaks "${r.property}"`, async () => {
      expect(await r.broken({ [r.mutant]: true } as Mutants)).toBe(true);
    }, 180000);
  }
});
