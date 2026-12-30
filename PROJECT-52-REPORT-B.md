# Project 52 · lane B report

Branch `build/placement-b`, cut from `origin/build/placement` at `400a9bf4` (SPA-612 to 617). I made no migration, ran no `release:bump`, and left `docs/roadmap.md` and `CLAUDE.md` alone. Gates were run here on the cloud Postgres, which sorts text in byte order. No new test depends on collation.

## SPA-622 · placement-8, import places what it could not map: `d7b7b974`

**Gates:** typecheck, test, prettier and lint (0 errors) are all green, and the web build and client-bundle check pass too. The first full `pnpm test` had one red, core `writes/plugins/install.test.ts > upgrade > refuses a version older…`. This slice doesn't touch it. It passed 3 of 3 on its own and the whole suite passed on a rerun, so it looks like a flake when packages run at the same time. knip is red on `domainEventOutbox`, the same as on the base commit `400a9bf4`. With `filings.ts` reverted, or with the act step's `batchId` reverted, both tests in `place-batch.test.ts` fail.

**Decision log:**

- "One run for the batch": the chain runner opens one `ai_run` per company. So the job and chain input carry `batchId`, and every placement's `reason.batchId` is the import batch id. Other runs still use their run id.
- A company that an import sends always gets a recorded run, with no model call when nothing has changed, so the report can count it.
- `n` counts the batch's live companies that are in no space and not yet sent. A company whose run failed goes back into the offer. One that is running or parked shows as an extra `· n placing` part.
- The counts read the current placement check. A finished run with no check counts as "had nothing to read".
- The estimate is companies with something to read × 1 with an embedding model, or × (1 + tree depth, capped at 12) without one.
- Each count's list is the receipt ledger filtered by `?outcome=placed|no_match|no_material`.
- `Remove these filings` removes a batch placement (`source: ai`, no `created_by`, reason names the batch) through the app's unplace writer. A person's pin stays.
- The import path was removed from Suggest spaces. Old import cards stay decidable through the unchanged inbox code.
- D128 is rewritten to its current answer.

**Not seen:** the batch report page in a browser, or a real model.

**Owner decides:** whether "one run for the batch" should mean one aggregate `ai_run`. Today it is one run per company, tied together by the batch id.

## SPA-626 · placement-11, `pnpm eval:placement`: `a30ecc8f`

**Gates:** typecheck, test, prettier and lint are all green. knip shows only the same `domainEventOutbox` finding. With `recordUsage` set to true, both eval tests fail on `ai_usage`. With the pins-hidden read turned off, the scoring test fails. The test checks every table's row count and an order-free hash, before and after the run.

**Decision log:**

- The model is the key's provider's default model.
- The cap is still checked.
- The script runs as the first admin.
- Pins and the app's rows are hidden on read, and refusals still block.
- A placement is `does` or `adjacent`.
- There is no parent credit, and recall is per pin.
- Companies are taken in id order, and `--limit` caps them before they are read.
- There is an added "not asked" count.
- `--quiet` numbers the roots.
- The doc is `docs/eval-placement.md`.

**Not seen:** any real-model numbers, the cost per run, how the cap behaves, or the example bias. With an embedding model, a pinned example shortlists its own space, which would inflate recall.

**Owner decides:**

1. The script is read-only through `PGOPTIONS=default_transaction_read_only=on`, not through one rolled-back transaction, because the readers open their own transactions on the shared pool. Is that acceptable?
2. The existing demo seed (`apps/web/src/lib/seeds/demo.ts`) uses names that look like real companies. This slice adds none.
