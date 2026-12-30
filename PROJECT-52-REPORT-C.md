# Project 52 · lane C report

Branch `build/placement-c`, cut from `origin/build/placement` at `400a9bf4`. Two commits, pushed, not merged. There is no PR, no version bump, no roadmap edit and no migration.

## Gates on both commits

- **Clean:** typecheck (61/61), lint including vocabulary (61/61), and prettier on touched files.
- **test:** web, worker, db and plugins all pass.
- **One core failure, already red on the base:** `packages/core/src/writes/plugins/install.test.ts › upgrade › refuses a version older than the row’s`.
  - It fails in every full parallel run, including on base `400a9bf4` in a clean worktree.
  - It passes when run alone (3 of 3).
  - Neither commit touches it. It probably shares state with another package's tests.
- **knip (CI only):** red on the base too, on the unused export `domainEventOutbox` (`packages/db/src/schema/outbox.ts`).

## SPA-619 · placement-5 · a criteria change re-places companies — `fe0b0c6e`

- **Proof.** `apps/web/src/lib/spaces/recheck-place.test.ts`: 13 fail with the production files reverted, 13 pass with them. Worker `recheck-space.test.ts`: 6 fail without, 14 pass with. No new sleeps, nothing that depends on collation. The worker file already had a 5 ms `tick()` before this change.
- **Reviewer** (fresh, Sonnet), two rounds.
  - Round 1 asked for changes. All of these were fixed:
    - the near window moved after a press filed companies, so a second press asked new ones;
    - a criteria change mid-run, or a space or company leaving, was not detected;
    - the check hid child-space placements;
    - per-company failures stopped the whole run;
    - check tests were missing.
  - Round 2 approved. I also fixed its stop-line nit myself: `left` now counts stale companies.
- **Dismissed findings, with reasons:**
  - The 200-chunk near bound: it is a documented limit, and the round 1 fix made it moot.
  - An unreadable answer counts as asked: the old re-check did the same.
  - `reasonExampleId` is null on a rewrite: the re-check does not judge against examples.
  - The offer runs up to 25 shortlist reads: the cost is bounded.
  - The near list uses the fingerprint as last embedded: re-embedding is queued, as placement-3 built it.
  - A change to an ancestor's criteria mid-run is not detected: it is unlikely.
  - A fully stale run reads `0 added, 0 removed`.
  - Roadmap: the owner said not to edit it.
- **Decision log:**
  - Pins are asked and count in `n`; Done-when 2 needs them.
  - Records that are not companies keep the yes/no question and the `May now belong` card, since D141 covers companies only.
  - A type-only `filing` field on `AiRunStep` (jsonb, no SQL) feeds the toast counts.
  - "Near" means: among the 25 live companies nearest the space's fingerprint, those whose own top-5 shortlist (pins excluded) holds the space. Filed ones are dropped after that limit. With no embedding model, nobody is near.
  - Each company is asked once per criteria version.
  - A company with nothing to read gets a step and no call.
  - A company whose data went stale mid-run gets no step and stays in the count.
  - `placement_check` takes the current criteria hash only when the last check differs by this space's criteria alone and the company has no app row below the space. Otherwise it is null.
  - D126 was rewritten to its current answer.
- **Not seen:** not seen in a browser. No real model was used.
- **For the owner to decide:**
  - Should records other than companies keep `May now belong`?
  - Is the type-only `filing` field on the run-step jsonb acceptable?
  - Should a run that hit a mid-run criteria change say so in its toast?

## SPA-623 · placement-9 · a record shows why it sits in a space — `71becb46`

- **Proof.** `apps/web/src/lib/spaces/record-spaces.test.tsx` has three tests: the popover's content, Keep, and Wrong with Undo. All 3 fail without the production files (`no where-from mark`) and pass with them. They use fake timers for the five-second hold.
- **Reviewer:** none; the run's instructions ask for one only on SPA-619. I read the diff myself.
- **Seen in a browser.** The implementer drove the built app with Playwright on the e2e harness, and I looked at the screenshots:
  - the mark and its popover, showing the line and space, `Resembles`, `Passage`, the day, `Keep` and `Wrong`;
  - a pinned row with no mark and `Filed by … · day`;
  - the `1 adjacent` fold;
  - Wrong removing the row, then Undo restoring it.
  - One screenshot shows the popover partly transparent, probably caught while it was opening.
- **Decision log:**
  - The popover head is `Criteria · <path>`, then the day.
  - A description passage reads `Description`, not a link. A file or note made private since is left out.
  - The toasts are `Kept in X` and `Removed from X`, each with a five-second Undo. Two new held verbs keep a pending decision from being lost if the page closes.
  - App rows have no ×; Wrong is how they are removed.
  - A pinned row's popover opens on hovering its name.
  - `Fits no space yet` shows when the placement check found no match and the company has no rows, on the company page only. `Suggest spaces` appears beside it only when the classify lane is routed.
  - Adjacent rows are left out of the count.
- **Not seen:** no real model was used; the placement was seeded.
- **For the owner to decide:**
  - Should app rows also keep the ×?
  - Is the wording `Filed by` and `Kept in` / `Removed from` right?
  - Should `Fits no space yet` also appear on records other than the company page?
