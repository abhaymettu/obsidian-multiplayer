# OBRE-1 v1 contract (frozen)

`obre1-v1.json`: frame types, byte layouts (ordered `[name, size, value?]`, sizes in bytes, big-endian), labels, formulas, limits, error codes.
`obre1-vectors.json`: golden vectors. Inputs named `fixed(x)` are `SHA256("obre1-vector-seed:" || x)` (every one is listed under `fixed_seeds`); `literals` holds the other constants the generator used; `negative` and `negative_bytes` hold the reject cases NEG-01a..NEG-12; `negative_agent` and `negative_agent_bytes` hold the agent reject cases NEG-13..NEG-23 (SPEC errata E-A1), and the agent rules as data sit under `agent` in `obre1-v1.json`, which `contract.py` checks every agent vector against.
Prose form: `docs/SPEC.md` section 5. If prose and vectors disagree, the vectors win.

Regenerate and check (output must be byte-identical to the committed files):

    cd contracts/gen && npm install --no-save && node gen.mjs /tmp/v.json && cmp /tmp/v.json ../obre1-vectors.json
    python3 contracts/gen/contract.py contracts      # prints "ok contract: ..." and rewrites obre1-v1.json identically

Changing any file here is a contract bump: the driver approves it, and the TypeScript core, the Rust relay and the e2e suite move together. No build lane edits this folder alone.
