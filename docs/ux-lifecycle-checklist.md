# UX lifecycle checklist

One row per lifecycle event. Each row names the automated test that decides it. A release is blocked while any row has no green test.

Run before every tag, after the release gate (`docs/RELEASE-0.2-GATE.md`):

1. The tests named below, in their suites (`pnpm -r test`, `pnpm --filter @obsidian-mp/kill-suite exec vitest run <file>`, `cd tests/kill-suite/e2e && npx playwright test guest-editor.spec.ts --project=guest-chromium --project=guest-webkit`).
2. `scripts/check-live-deploy.sh --ref HEAD` after the hearth deploy: the live relay and guest match the tagged commit.
3. Neon `design-gate check --profile code` with 0 serious findings.

## Presence and session

| Event | Host (Obsidian) must | Guest (browser) must | Test |
|---|---|---|---|
| Guest tab closed | drop caret and pill within 2 s | n/a | e2e `guest-editor` GED-08 |
| Guest crash or network cut | drop within the 35 s ttl, at once when its last socket closes | reconnect, no lockout | kill-suite `presence-expiry` PRES-02b, `presence-peer-gone` |
| Guest reload, Back, Forward, iOS tab discard | same person returns | editor live, no second claim, never in another tab | e2e `guest-editor` GED-01 |
| Idle 5 min | still listed | still listed | kill-suite `presence-expiry` PRES-03, PRES-09 |
| Text inserted above an idle caret | caret stays on its word | same | kill-suite `presence-expiry` PRES-10 |
| Two sessions on one link | listed apart | listed apart | kill-suite `presence-session-tag` |
| Plugin disable or quit | leave sent first, timers and sockets closed | n/a | plugin `p2-polish` P2-7, kill-suite `presence-expiry` PRES-06 |

## Access

| Event | Host (Obsidian) must | Guest (browser) must | Test |
|---|---|---|---|
| Revoke | person gone from lists | read-only, "Access removed.", tab forgets the link | e2e `guest-editor` GED-06, kill-suite `presence-expiry` PRES-08 |
| Edit-link access nears 24 h | admin renews it, member keeps editing | n/a | kill-suite `cert-renewal`, plugin `link-book` |
| Link expired | no Rejoin offered, plain copy | "This link expired. Ask for a new one." | plugin `reason-copy` |
| Edit link already used | n/a | "This link was already used. Ask for a new one." | kill-suite `kill-11-link-single-use` |
| First join fails after the claim | n/a | retry with the kept nonce opens it, link not burned | kill-suite `claim-nonce` |

## Share shape

| Event | Host (Obsidian) must | Guest (browser) must | Test |
|---|---|---|---|
| Rename or move the share root | still shared under the new path, no deletes sent | files intact | kill-suite `root-rename`, plugin `share-roots` |
| Join or share into a used folder | refused with one line of copy | n/a | kill-suite `root-overlap`, plugin `share-roots` |
| Open file deleted | n/a | Reading view, "Deleted.", button to the next file | e2e `guest-editor` GED-07 |
| Many files deleted at once | held above max(5, 10%) | n/a | kill-suite `c29-mass-delete-boundary` |

## Relay and runtime

| Event | Host (Obsidian) must | Guest (browser) must | Test |
|---|---|---|---|
| Room gone, or relay needs a newer version | detached with copy, no reconnect loop | same | kill-suite `relay-codes` |
| Share full | one alert, no resend loop | same | kill-suite `relay-codes` |
| Engine Worker dies | one Notice, respawn once | n/a | plugin `worker-fail` |
| Join | "Joined" waits for the first sync | name dialog keeps the first letter and the editor | plugin `join-notices`, e2e `guest-editor` GED-02 |
| Follow a peer across files | opens the peer's file, stops when they leave | n/a | plugin `follow-mode` |
| Split view, same note | one copy of every edit | n/a | plugin `split-view-once` |

## Guest editor

| Event | Guest (browser) must | Test |
|---|---|---|
| Checkbox click | one character changes; inert on a View link | e2e `guest-editor` GED-03 |
| Raw HTML or `javascript:` link in a note | stays text, nothing runs | e2e `guest-editor` GED-04 |
| Phone keyboard open | toolbar in the viewport, acts on the selection | e2e `guest-editor` GED-05 |
| Formatting commands | minimal text change at the exact offset, undo through Loro | web-guest `editor.test.ts` |
