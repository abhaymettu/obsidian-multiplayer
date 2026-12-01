# P3 design notes: plugin and Web Guest agent UX

Decisions the P3 build makes on top of `UNIFIED-SPEC-v0.1.md` (4.5, 5.5, 6.3, 6.4, 7 P3 row). Where the spec is silent or a core API is missing, the choice is stated here.

## Rendering (5.5 L7)

1. Authorship of a remote op comes from the engine's op stream (`op.agent` = sponsored agent cert, set by core at import). The controller hands it to the doc's binding with `noteOp(agent)`.
2. Agent ops render on their own lane: a timer at 100 ms (10 Hz), stretched so agent flushes use at most 4/16.7 of main-thread time (`agentMs = max(100, cost / 0.24)`, capped at 1000 ms).
3. People's ops render on the next frame. A pending agent or flood timer is cancelled so the frame carries both.
4. Flood rule (04 FM-14 defence 4) is kept for non-agent ops only: more than 30 non-agent changes per second per doc switch to the flood timer. A person types well under that; a swarm of link-capped writers (KILL-12's 20 peers are link caps, not agent certs) trips it. Agent-cert ops never count toward it.
5. Agent carets redraw at 5 Hz when only agent carets moved.

## Identity and scoping

1. A cap that is an agent in the policy doc is always drawn as that agent, under the policy's name, whatever its presence says (`trustPresence`). Presence names of members are remembered per share (localStorage) so `via <sponsor>` survives the sponsor going offline.
2. Agent shapes: hash slot of the cap id, probing on collision over the sorted policy caps, so every device draws the same distinct shapes.

## Agent form and keys

1. `Connect agent` (desktop) writes `$OBMP_HOME/agents/<alias>.key` (default `~/.obmp`), 0600 in a 0700 dir, exclusive create. An alias already on disk is never replaced; the next free `<alias>-<n>` is used and the copied command names it.
2. `Copy command` mirrors `obmp-agent setup <client> <alias>` (agent-peer `setupLines`). Elsewhere starts with `obmp-agent add <alias> --stdin`.
3. Sponsors see expiry presets 1h to 30d; core clamps to the sponsor's own expiry (the Engine does not expose it).

## Proposals

1. Bulk `Accept all` / `Reject all` skip protected paths (core `isProtected`, 2.5.2) and the share's `protected_extra`. Commands exist for every non-read agent.
2. Markers anchor on line 1 and the review shows Accept / Reject without a diff until core exposes proposal text (`proposalText(path, pid)` is optional in the plugin).

## AINV-08 shield

1. Default ON for a share with an agent, a link this device made (persisted), or any joined device (a joined device cannot see whether link caps exist).
2. CSV formula notice: on the vault `modify` that follows an agent op (within 7 s), count formula cells the edit added (multiset diff, RFC 4180 cells); `Review` opens the file.

## Rollback (3.7)

1. Owners revoke first by default (toggle `Revoke first`); sponsors roll back without revoking (relay revocation is owner-only).
2. The result lists orphans, tainted ops and the core limits. The agent op log (seq, time, path) persists 24 h in app localStorage for previews and time windows.

## Engine worker

1. `BigInt.prototype.toJSON` is set in the engine Worker realm only: core `proposalList` returns `ProposalInfo.base` peers as bigint and the worker snapshot is JSON. Remove when core returns `String(peer)`.

## LOAD-01 sizes

1. Two named profiles, printed in the test title: `smoke` (default: 2 people, 2 agents x 5 op/s, 10 docs, 20 s) and `envelope` (`LOAD01_PROFILE=envelope`: 10 people with 1 in Obsidian, 20 agents x 13.5 op/s, 40 docs, 600 s).
2. The envelope cannot pass today: every engine judges each agent entry against a full fork of the doc (core `scratchJudge`), which saturates a Node worker at 54 agent op/s. The 3-Obsidian part and the OP_ACK p99 bound live in `relay/tests/load_01.rs` and a future multi-Obsidian fixture.
