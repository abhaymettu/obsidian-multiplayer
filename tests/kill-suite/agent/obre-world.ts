// ObreSyncBackend over P1's in-memory relay world (tests/kill-suite/core/akill-world.ts): Alice (ADMIN) creates the
// share, mints an agent key with makeAgentKey, and the agent engine mounts it onto its own virtual disk. Moves and
// deletes reach the engine through that disk's watcher, as a mounted folder's would.
import { ObreSyncBackend, type Mutants as AgentMutants } from "@obsidian-mp/agent";
import { agentWorld, type Actor, type AgentWorld, type Mutants as EngineMutants } from "../core/akill-world.js";

export interface ObreAgent { world: AgentWorld; actor: Actor; backend: ObreSyncBackend; key: { key: string; capIdB64u: string; slug: string } }

export async function obreAgent(o: { files?: Record<string, string>; slug?: string; mode?: "editor" | "propose" | "read"; world?: AgentWorld; mutant?: AgentMutants; engineMutant?: EngineMutants; agentEngineMutant?: EngineMutants } = {}): Promise<ObreAgent> {
  const world = o.world ?? await agentWorld({ files: o.files, mutant: o.engineMutant });
  const slug = o.slug ?? "agent";
  const key = await world.drive(world.alice.share.makeAgentKey({ name: slug, slug, role: 3, mode: o.mode ?? "editor" }));
  const actor = await world.agent(key.key, slug, { disk: true, mutant: o.agentEngineMutant });
  const v = actor.vfs!;
  const backend = new ObreSyncBackend({
    engine: actor.engine, share: actor.share, root: actor.root, slug, name: slug, capIdB64u: key.capIdB64u, expiresAt: key.expiresAt, sponsor: "Alice",
    mutant: o.mutant, drive: (p) => world.drive(p), sleep: async (ms) => { await world.clock.advance(ms); await new Promise<void>((r) => setTimeout(r, ms)); },
    files: {
      // as a real folder's rename and trash: a missing file is ENOENT, never a silent no-op
      async rename(a, b) { if (!v.files.has(v.key(actor.path(a)))) throw new Error(`ENOENT: rename ${a}`); v.externalRename(actor.path(a), actor.path(b)); },
      async trash(p) { if (!v.files.has(v.key(actor.path(p)))) throw new Error(`ENOENT: trash ${p}`); v.externalDelete(actor.path(p)); },
      exists: (p) => v.exists(actor.path(p)),
    },
  });
  return { world, actor, backend, key };
}
