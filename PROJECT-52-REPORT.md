Code written by the repo's `implementer` subagent (`.claude/agents/implementer.md`, which pins the model); reviews by a fresh Sonnet reviewer subagent; orchestration, the review triage and three small fixes by the orchestrating session. Every test used the repo's stand-in model and embedder: no model key exists here, and nothing was seen with a real model or in a browser.

SPA-619, SPA-622, SPA-623 and SPA-626 were handed to other cloud sessions (`build/placement-b`, `build/placement-c`) by the owner mid-run; this report covers only the issues built here. SPA-624 and SPA-625 are `hitl` and were not built.

# Project 52 · Placement and steps — report for `build/placement`

Base: `1dd14e26`. Nine commits, one per issue, pushed to `origin/build/placement`. Each issue is Done in Linear, with a comment that gives the sha, what was not seen, and every choice the body did not settle.

| Issue   | Slice                                          | Commit     | Reviewer                                                             |
| ------- | ---------------------------------------------- | ---------- | -------------------------------------------------------------------- |
| SPA-612 | placement-1, the one migration                 | `98e499d1` | not required                                                         |
| SPA-613 | placement-2, one writer for a filing           | `e339b206` | approve (round 3)                                                    |
| SPA-614 | decide-1, decisions are closed answers         | `9ae29353` | not required                                                         |
| SPA-615 | steps-1, typed steps and a chain               | `567442e7` | approve (round 3)                                                    |
| SPA-616 | placement-3, fingerprints and the shortlist    | `1f39803f` | not required                                                         |
| SPA-617 | placement-4, the filing chain                  | `400a9bf4` | approve (round 2)                                                    |
| SPA-618 | events-1, the outbox and `value.changed`       | `62a0fa2b` | round 3 found a blocker; fixed after the last round, not re-reviewed |
| SPA-620 | placement-6, fits nowhere and a proposed space | `013b4dea` | approve (round 3)                                                    |
| SPA-621 | placement-7, a split                           | `fc437ec2` | not required                                                         |

## What the owner must decide

1. **SPA-614: number AI fields are not decisions.** The body lists `number` among the decision types, but the only numeric shape is a 0–1 score, and that would break fields like a fund size. Number fields keep their writing path. Should a number become a decision, and over what closed shape (bounds, buckets)?
2. **SPA-614: AI select fields no longer propose new options.** This follows from D145: a decision returns nothing else.
3. **SPA-615: "the chain as the means" lives in memory only** (`Actor.via`). History cannot show "via <chain>" without schema.
4. **SPA-617, wording I invented:**
   - the toasts `Nothing to read yet` (for `no_material`) and the sensitive-skip line;
   - `no_material` removes the app's own earlier rows;
   - should an enrichment or plugin description change trigger placement, and as whom? Today only a person's write does.
   - D141's removal card for a pin the app would leave out is not built in the filing chain. The body did not ask for it; placement-5 builds it for the re-check.
5. **SPA-620:**
   - The parent of a proposed space is the nearest root, with no minimum similarity.
   - Dismiss is admin-only, like accept.
   - `list_spaces` says `1 company fits no space` at n = 1.
   - The criteria editor allows 1000 characters, while proposals hold to 280.
6. **SPA-618: no index covers dispatched outbox rows**, so the prune check scans and runs hourly. An index needs a migration, which was closed after SPA-612.
7. **Version bumps** were made per slice for SPA-613 to SPA-617 (core 0.5.0 → 0.10.0) before your order. They were not reverted. From SPA-618 on there are none, and CLAUDE.md carries your new wording.

## Gates, and reds I did not cause

- **Baseline on `1dd14e26`:** lint green. Typecheck was red only because `packages/sdk/dist` is unbuilt in a fresh clone; it was green once the sdk was built. In test, core `plugins/install.test.ts > upgrade > refuses a version older than the row's` went red once under full load and passed 3/3 alone. That flake recurs below.
- `integrations/admin.test.ts` (heardSoon) failed once in an implementer's run, and passed 24/24 alone.
- A no-shadow lint **warning** (0 errors) in `filings/write.test.ts` has been there since SPA-613.

## Per issue

### SPA-612 · placement-1 · `98e499d1`

- **Gates:** typecheck 61/61, prettier, lint 61/61, test 46/46 tasks.
- **Migration:** `0105_placement` adds:
  - on `entity_space`: strength, reason, reason_example_id, placed_at (backfilled from created_at) and is_example;
  - the `space` chunk kind;
  - `space_propose` and `space_split`;
  - a run's `parked` and `waiting`;
  - `placement_check` and `domain_event_outbox`.
- **Decisions:**
  - I widened `suggestion_entity_optional()` in 0105 for the two new kinds, so placement-6 needed no second migration. A test fails without it.
  - The hashes are nullable.
  - New FKs are `no action`, and deletes and merges go through `ENTITY_REFS`:
    - the example reason is repointed on merge and orphaned on delete;
    - `placement_check` is repointed or dropped on merge and cascades on delete.
  - The kind-table heuristic in `entity-refs.test.ts` is narrowed.
  - `OutboxEvent` is checked against the sdk's `DomainEvent` at type level.
- **Not seen:** schema only.

### SPA-613 · placement-2 · `e339b206`

- **Gates:** typecheck, prettier, lint, test 46/46, web build and the client-bundle check all green.
- **Review:**
  - Round 1, four fixes:
    - the brief's member count counted adjacent filings;
    - a merge dropped the loser's pin;
    - a placement could race a `Wrong` (now a per-pair advisory lock);
    - `Move here` lost a filing's provenance.
  - Round 2, two fixes: a refusal on move is kept typed, and a placement moved onto a placement keeps the target's reason.
  - Round 3: approve. Nothing dismissed.
- **Decisions:**
  - An app row is `ai` with no `created_by`, so older accepted `ai` rows count as pins.
  - An accepted suggestion writes `manual`.
  - A person filing over the app's row makes it their pin.
  - `Wrong` writes a rejected `space_tag` and a history line.
  - Examples take a lock on the space row.
  - `rejectionStands` moved to core.
  - The seeds are fenced out.
  - The property test is seeded (no fast-check).
- **Not seen:** browser, real model.

### SPA-614 · decide-1 · `9ae29353`

- **Gates:** typecheck, prettier, lint green. Test 45/46, the core flake; core alone 3154/3154.
- **Decisions:**
  - The wire shapes, plus a fifth "one of, for each of n", so label picks stay one call.
  - `rating` gets the classify mode, and the lane is derived from the type.
  - `summarize-email` also moved onto `decideProgram`.
  - The plugin port is exempt from the scan test.
- **Owner questions:** items 1 and 2 above.
- **Not seen:** browser, real model.

### SPA-615 · steps-1 · `567442e7`

- **Gates:** all green, test 46/46.
- **Review:**
  - Round 1, five fixes:
    - (blocker) an `ask` on a held, already-decided card waited forever;
    - a race between two resumes repeated finished steps;
    - a lost wake-up;
    - `supersedes` closes did not wake the run;
    - an overstated comment on what the type holds.
  - Round 2: approve, with two follow-ups, both fixed: a deleted card stranded its run, and the sweep resent forever.
  - Round 3: approve.
  - Dismissed: persisting the means (needs schema; owner question 3), and a version-skew limit between web and worker (matters only with mixed deploys).
- **Decisions:**
  - Each kind's body is handed only its own capability service.
  - `chain_step` records each step's output.
  - Resume happens once, guarded by `reopenRunProgram`.
  - `chain.resume` is keyed on the card, with a 15-minute `chain.wake` sweep behind it.
  - `Reader` reads context and sensitivity only.
- **Not seen:** browser, real model. No app chain used it until SPA-617.

### SPA-616 · placement-3 · `1f39803f`

- **Gates:** all green.
- **Decisions:**
  - An hourly `space.fingerprint` catch-up, which I added: without it no existing space would have a fingerprint.
  - Semantic search leaves out `space` chunks.
  - The query compares `::text` and sets `iterative_scan`, so it walks the HNSW index.
- **Not built:** a company's rename does not rebuild the spaces that list it as an example.
- **Not seen:** browser, real embedder.

### SPA-617 · placement-4 · `400a9bf4`

- **Gates:** all green.
- **Review:**
  - Round 1, six fixes, plus a missing trigger (Ask's Add):
    - an unreadable reply was stored as `no_match`;
    - stale vectors were used;
    - the hash depended on how candidates were found, which failed "nothing changed asks nothing";
    - a failed run reported success;
    - parked runs piled up;
    - leaving out sensitive material could delete placements.
  - Round 2: approve.
  - Dismissed as non-blocking edges:
    - a garbled reply deeper in the walk ends that branch;
    - a parked run is not superseded when the material is reverted;
    - a partially hidden deck can lose a placement.
- **Decisions:**
  - The actor per trigger.
  - Material is the description plus shared notes and documents, up to 10,000 characters.
  - The criteria hash covers the mandate and every live space's line.
  - Candidates are five plus the app's own rows.
  - One `each` decision over them.
  - `reason_example_id` is set only with an embedding model.
  - A stale resume writes nothing (`checkedSince`).
- **Not seen:** browser, real model.

### SPA-618 · events-1 · `62a0fa2b`

- **Gates:** all green, full `turbo run build`. Postgres peaked at 34 connections.
- **Review:**
  - Round 1, five fixes:
    - (blocker) a birth sent `identity.added` and `value.changed`;
    - (blocker) a failed send, or a failed auto-enrich, lost the event;
    - `job_run` grew every minute;
    - an ordering comment was false;
    - the docs named "SDK 2.3".
  - Round 2: a deleted record's row redelivered forever. Fixed, along with an attempt counter.
  - Round 3, a blocker: every drain counted a failure, so a short outage could give an event up. Review rounds were exhausted, so I fixed it myself: a row is given up only after 10 failures **and** at a day old. The test failed without the fix and passes with it. This fix was not re-reviewed.
- **A regression I found after review:** test runs peaked at 100 Postgres connections, against 23 on `400a9bf4`; I measured both. pg-boss sender pools were leaking in the web suite. Fixed: a failed `createSender` now stops its client, and every web test file gets the queue stub, with a guard test.
- **Decisions:**
  - Dedupe uses a pg-boss job id built from the row and the queue.
  - "A plugin's own write" is read narrowly: the writing integration is left out of dispatch.
  - `value.changed` is never sent for system, import, seed, merge, birth, custom-object or chain writes.
  - Write order within a transaction is kept with `clock_timestamp()` plus i µs.
  - Worker writes wait for the sweep.
- **Dismissed:** two different plugins can still trigger each other. The spec allows it.
- **Not seen:** browser, real model, a real plugin receiving `value.changed`.

### SPA-620 · placement-6 · `013b4dea`

- **Gates:** typecheck, prettier, lint, web build and the client-bundle check all green. Test 45/46, the core flake; core alone 3181/3181.
- **Review:**
  - Round 1, four fixes:
    - (blocker) a new space was missed forever, because placement shortlisted before its fingerprint existed;
    - a member could still dismiss;
    - parked runs piled up;
    - an accept racing a run made a duplicate card.
  - Round 2 found that a failed embed still counted as fingerprinted. I fixed it myself; the test failed without the fix and passes with it.
  - Round 3: approve.
- **Decisions:**
  - Grouping links companies at cosine ≥ 0.6, as connected sets. With no embedding model each company is its own group.
  - "Same group" means sharing any company. A dismissed group returns at ceil(1.5n).
  - The five most central companies are marked examples.
  - Rewording at accept goes through `revise` and a held verb.
  - Proposals show on Today, admin-only.
- **Owner questions:** item 5 above.
- **Not seen:** browser, real model.

### SPA-621 · placement-7 · `fc437ec2`

- **Gates:** all green.
- **Grouping rule:**
  - Counted: direct `does` companies, pins and app rows; a space needs 12 or more.
  - Pool: those at normal sensitivity with vectors from the pinned model. No model, no split.
  - Two companies link at a best cosine of 0.6 or above; groups are connected sets.
  - A group qualifies at 3 or more companies, at most half the pool, with a margin (mean inside minus mean to the rest) of at least 0.20; a missing pair counts as 0.
  - Pick the widest margin, then the larger group, then the lowest id. Members are ordered most central first.
  - One open split per space. A dismissed split stands until ceil(1.5n).
- **Decisions:**
  - A new writer function, `moveFilingInSplit`. An app row stays the app's, with the child's line, the card as its batch, and its example cleared. A pin keeps its original person.
  - The pins among the first five become examples.
  - A listed company no longer in the parent is skipped; the accept is refused if none are left.
  - An archived parent is refused.
- **Not seen:** browser, real model.
