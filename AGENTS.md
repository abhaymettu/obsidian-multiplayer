# AGENTS.md

- Spec: `docs/SPEC.md` (frozen; agent errata E-A1..E-A9 at its end, full agent spec `docs/UNIFIED-SPEC-v0.1.md`). Contract: `contracts/` (frozen; changes are a driver-approved contract bump).
- Ownership: SPEC section 2. BUILD-1 `packages/core`, `tests/kill-suite/{core,harness}`, root files. BUILD-2 `relay/`. BUILD-3 `packages/plugin`, `packages/web-guest`, `tests/kill-suite/e2e`. BUILD-4 `packages/agent-peer`, `packages/obmp-agent`, `tests/kill-suite/agent`.
- `packages/core` never imports `obsidian`.
- Byte layouts live only in `packages/core/src/wire/`.
- No em dashes (U+2014) in code, docs or UI strings.
- Test: `pnpm install && pnpm -r test`. Build branches never commit `pnpm-lock.yaml`.
