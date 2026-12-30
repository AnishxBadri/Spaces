import { Effect, Fiber, Layer } from 'effect'
import { PgBoss } from 'pg-boss'
import { requireEnv } from '#web/lib/server/env'
import { QUEUES } from '@spaces/core/queue/names'
import { startHeartbeat, workerIdentity } from './heartbeat'
import { workerEnqueue } from './plugins/enqueue'
import { FAKE_PROVIDERS_ENV, loadFakeProviders } from './plugins/fakes/switch'
import { makePluginHost } from './plugins/host'
import { meetingLaneLive } from './plugins/meetings'
import { mailLaneLive } from './plugins/mail'
import { storageSourcesLayer } from './plugins/storage-source'
import {
  AUTOUPDATE_ENV,
  autoupdateModeOf,
  autoupdatePlugins,
} from './plugins/autoupdate'
import { listenPluginChanged } from './plugins/listen'
import { makePluginReloader } from './plugins/reload'
import { pgBossHost, runJob } from './run-job'
import { createQueue, updateQueue } from './create-queue'
import { scheduleCoreJobs } from './schedules'
import { ExtractionStore, extractDocument } from './jobs/extract-document'
import { clipDocument } from './jobs/clip-document'
import {
  fetchStorageEnqueue,
  fetchStorageFile,
} from './jobs/fetch-storage-file'
import { bindStorageFolder } from './jobs/bind-storage-folder'
import { rebindStorageFolder } from './jobs/rebind-storage-folder'
import { fetchRemoteBytes, retainBackfill } from './jobs/restore-bytes'
import { MailAttachments } from '#web/lib/arrival/mail-attachments'
import { syncStorageBinding } from './jobs/sync-storage-binding'
import {
  EXPORT_RETRY_DELAY_MAX_SECONDS,
  exportDocument,
  exportDocumentRetry,
} from './jobs/export-document'
import {
  pollStorageChanges,
  pollStorageChangesRetry,
} from './jobs/poll-storage-changes'
import { pluginBreakerLayer } from './plugins/breaker'
import { dedupeSweep } from './jobs/dedupe-sweep'
import { sweepOrphanBlobs } from './jobs/sweep-orphan-blobs'
import { pruneIngress } from './jobs/prune-ingress'
import { pruneMcpCalls } from './jobs/prune-mcp-calls'
import {
  feedEnqueue,
  feedFetch,
  feedImages,
  feedLogo,
  feedLogos,
  feedPoll,
  feedPrune,
} from './jobs/feeds'
import { rollInteractionStats } from './jobs/roll-interaction-stats'
import { readDeck } from './jobs/read-deck'
import { summarize } from './jobs/summarize'
import { summarizeEmail, summarizeEmailBackfill } from './jobs/summarize-email'
import { recordedNoteTasks } from './jobs/recorded-note-tasks'
import { embedDocument } from './jobs/embed-document'
import { embedSource } from './jobs/embed-source'
import { restampSensitivity } from './jobs/restamp-sensitivity'
import {
  WebsiteReaderLive,
  enrichmentEnqueue,
  enrichmentRun,
} from './jobs/enrichment-run'
import { EnrichmentSourcesLive } from './plugins/enrichment-sources'
import { ModelCallLive } from './plugins/model-call'
import {
  EMBED_BACKFILL_EXPIRE_SECONDS,
  embedBackfill,
  embedBackfillRetry,
} from './jobs/embed-backfill'
import { classifyDocument } from './jobs/classify-document'
import { proposeLedgerEvent } from './jobs/ledger-event'
import { suggestSpaces } from './jobs/suggest-spaces'
import { placeEntity } from './jobs/place-entity'
import { proposeSpaces } from './jobs/propose-spaces'
import { splitSpace } from './jobs/split-space'
import { RECHECK_EXPIRE_SECONDS, recheckSpace } from './jobs/recheck-space'
import { resumeChain } from './jobs/resume-chain'
import { wakeChains } from './jobs/wake-chains'
import { fingerprintSpaces } from './jobs/fingerprint-spaces'
import {
  outboxEnqueue,
  sweepOutboxJob,
  sweepWhenOwed,
} from './jobs/sweep-outbox'
import { extractKeyTerms } from './jobs/extract-key-terms'
import { visionDocument } from './jobs/vision-document'
import { attributeRun } from './jobs/attribute-run'
import {
  COLUMN_RUN_EXPIRE_SECONDS,
  attributeColumnRun,
} from './jobs/attribute-column-run'
import {
  pollMailbox,
  pollMailboxRetry,
  syncMailScheduleProgram,
} from './jobs/poll-mailbox'
import { mailScheduleLayer } from '#web/lib/arrival/schedule'
import {
  IMPORT_COMMIT_EXPIRE_SECONDS,
  importCommit,
} from './jobs/import-commit'
import {
  EXPORT_WORKSPACE_EXPIRE_SECONDS,
  exportWorkspace,
} from './jobs/export-workspace'

/**
 * The worker process. Second process in the app container (or run locally
 * with `pnpm worker`). pg-boss keeps its state in Postgres — no Redis.
 *
 * Every job goes through `runJob` — one wrapper, typed outcomes, and a
 * promise that never rejects, because a rejecting batch handler fails the
 * whole batch and an uncaught throw past it is a container death.
 */

async function main() {
  const boss = new PgBoss({
    connectionString: requireEnv('DATABASE_URL'),
    schema: 'pgboss',
  })

  boss.on('error', (err: Error) => console.error('[worker] pg-boss error', err))

  await boss.start()
  console.log('[worker] pg-boss started')

  const host = pgBossHost(boss)

  // Boot reconciliation: every enabled plugin row is checked against its
  // files and marked enabled or degraded, then each loaded plugin gets a
  // Layer per job and a `plugin.<id>.<job>` queue per job, schedules
  // reconciled (`makePluginHost`). It never stops the boot — a plugin never
  // crashes the box — so even a database error here is logged and the
  // worker goes on. After boot, `plugin_changed` reloads through the same
  // reloader (`listenPluginChanged` below).
  // SPACES_FAKE_PROVIDERS=1: a plugin with an in-repo provider fake runs
  // against it, keyless. Unset, nothing of the fakes is loaded.
  const fakes = await loadFakeProviders()
  if (fakes !== null)
    console.log(
      `[plugins] ${FAKE_PROVIDERS_ENV}=1: plugins with a recorded cassette answer from it, not the network`,
    )
  const plugins = makePluginHost({
    enqueue: workerEnqueue(requireEnv('DATABASE_URL')),
    meetings: meetingLaneLive,
    mail: mailLaneLive,
    queues: { boss, host },
    fakes,
  })
  const reloader = makePluginReloader({ host: plugins, fakes })
  // Off unless SPACES_PLUGINS_AUTOUPDATE=compatible; before the first
  // reconcile, so a version taken here loads in this boot.
  await Effect.runPromise(
    autoupdatePlugins(autoupdateModeOf(process.env[AUTOUPDATE_ENV])),
  )
  reloader.request(null)
  await Effect.runPromise(reloader.settled())

  // The deck reader's queue is `exclusive`: with `singletonKey` set to the
  // document id, pg-boss refuses a second job for a deck while one is queued
  // or active. Created before the loop below, whose plain create would
  // otherwise make it `standard` first; a queue's policy is fixed at create.
  await createQueue(boss, QUEUES.readDeck, { policy: 'exclusive' })
  // Notes and embeddable attributes → chunks: `document.embed`'s
  // replace-stamp-embed for sources that are not documents. Born `stately`
  // (one queued, one active per `singletonKey`) before the plain create loop,
  // so a burst of note autosaves is one queued job reading the latest body.
  await createQueue(boss, QUEUES.embedSource, { policy: 'stately' })
  if (embedSource.retry)
    await updateQueue(boss, QUEUES.embedSource, {
      retryLimit: embedSource.retry.limit,
      retryDelay: embedSource.retry.delaySeconds,
      retryBackoff: embedSource.retry.backoff,
    })
  await boss.work(
    QUEUES.embedSource,
    { batchSize: 1, includeMetadata: true },
    runJob(embedSource, { host, layer: Layer.empty }),
  )
  // The lowering half of `chunk.sensitive`: `stately` with
  // `singletonKey = entityId`, so a burst of unfilings is one queued job and
  // a change made while one runs still gets a run after it. Created before
  // the plain create loop below; a queue's policy is fixed at create.
  await createQueue(boss, QUEUES.restampSensitivity, { policy: 'stately' })
  if (restampSensitivity.retry)
    await updateQueue(boss, QUEUES.restampSensitivity, {
      retryLimit: restampSensitivity.retry.limit,
      retryDelay: restampSensitivity.retry.delaySeconds,
      retryBackoff: restampSensitivity.retry.backoff,
    })
  await boss.work(
    QUEUES.restampSensitivity,
    { batchSize: 1, includeMetadata: true },
    runJob(restampSensitivity, { host, layer: Layer.empty }),
  )
  // A chain's waiting run, resumed once its card is decided: `stately` with
  // `singletonKey = runId`, so two decisions queue one resume. Never
  // retried (`resumeChain.retry`); an hour, since the steps after the card
  // may each call a model. Created before the plain create loop below.
  await createQueue(boss, QUEUES.resumeChain, {
    policy: 'stately',
    expireInSeconds: 60 * 60,
  })
  if (resumeChain.retry)
    await updateQueue(boss, QUEUES.resumeChain, {
      retryLimit: resumeChain.retry.limit,
      retryDelay: resumeChain.retry.delaySeconds,
      retryBackoff: resumeChain.retry.backoff,
      expireInSeconds: 60 * 60,
    })
  await boss.work(
    QUEUES.resumeChain,
    { batchSize: 1, includeMetadata: true },
    runJob(resumeChain, { host, layer: Layer.empty }),
  )
  // A binding's sync: `stately` with `singletonKey = bindingId`, so two
  // syncs of one binding never overlap and a re-sync sent meanwhile runs
  // after. A data room's walk is many downloads, so an hour before pg-boss
  // expires it. Created before the plain create loop below; a queue's policy
  // is fixed at create.
  await createQueue(boss, QUEUES.syncStorageBinding, {
    policy: 'stately',
    expireInSeconds: 60 * 60,
  })
  if (syncStorageBinding.retry)
    await updateQueue(boss, QUEUES.syncStorageBinding, {
      retryLimit: syncStorageBinding.retry.limit,
      retryDelay: syncStorageBinding.retry.delaySeconds,
      retryBackoff: syncStorageBinding.retry.backoff,
    })
  await boss.work(
    QUEUES.syncStorageBinding,
    { batchSize: 1, includeMetadata: true },
    runJob(syncStorageBinding, {
      host,
      layer: Layer.mergeAll(
        storageSourcesLayer(plugins, { fakes }),
        fetchStorageEnqueue,
        pluginBreakerLayer(plugins),
      ),
    }),
  )
  // Write-through: `stately` with `singletonKey = documentId`, so a burst of
  // re-files is one queued export. Backoff capped at an hour, about a day of
  // retries while no connection can write. Created before the plain create
  // loop below; a queue's policy is fixed at create.
  await createQueue(boss, QUEUES.exportDocument, { policy: 'stately' })
  await updateQueue(boss, QUEUES.exportDocument, {
    retryLimit: exportDocumentRetry.limit,
    retryDelay: exportDocumentRetry.delaySeconds,
    retryBackoff: exportDocumentRetry.backoff,
    retryDelayMax: EXPORT_RETRY_DELAY_MAX_SECONDS,
  })
  await boss.work(
    QUEUES.exportDocument,
    { batchSize: 1, includeMetadata: true },
    runJob(exportDocument, {
      host,
      layer: Layer.mergeAll(
        storageSourcesLayer(plugins, { fakes }),
        pluginBreakerLayer(plugins),
      ),
    }),
  )
  // Retain per binding: a `remote` document's bytes fetched back through its
  // connection, for the viewer (`fetchRemoteBytes`) or for a `text → full`
  // flip (`retainBackfill`). Both `stately` with `singletonKey = documentId`,
  // so a burst of opens or a flip sent twice is one queued fetch. Created
  // before the plain create loop below; a queue's policy is fixed at create.
  for (const def of [fetchRemoteBytes, retainBackfill]) {
    await createQueue(boss, def.name, { policy: 'stately' })
    if (def.retry)
      await updateQueue(boss, def.name, {
        retryLimit: def.retry.limit,
        retryDelay: def.retry.delaySeconds,
        retryBackoff: def.retry.backoff,
      })
    await boss.work(
      def.name,
      { batchSize: 1, includeMetadata: true },
      runJob(def, {
        host,
        layer: Layer.mergeAll(
          storageSourcesLayer(plugins, { fakes }),
          fetchStorageEnqueue,
          MailAttachments.layer,
        ),
      }),
    )
  }
  // The storage change poll, every quarter hour: `singleton`, so two polls
  // never share one connection's cursor, and never retried — the next tick
  // is the retry. A page of new files is many downloads, so an hour before
  // pg-boss expires it. Created before the plain create loop below.
  await createQueue(boss, QUEUES.pollStorageChanges, {
    policy: 'singleton',
    expireInSeconds: 60 * 60,
    retryLimit: pollStorageChangesRetry.limit,
  })
  await updateQueue(boss, QUEUES.pollStorageChanges, {
    retryLimit: pollStorageChangesRetry.limit,
    retryDelay: pollStorageChangesRetry.delaySeconds,
    retryBackoff: pollStorageChangesRetry.backoff,
  })
  await boss.work(
    QUEUES.pollStorageChanges,
    { batchSize: 1, includeMetadata: true },
    runJob(pollStorageChanges, {
      host,
      layer: Layer.mergeAll(
        storageSourcesLayer(plugins, { fakes }),
        fetchStorageEnqueue,
        pluginBreakerLayer(plugins),
      ),
    }),
  )
  // Feeds: the half-hourly poll sends one fetch per feed and is never
  // retried; a fetch is `stately` with `singletonKey = feedId`, so one feed
  // is never fetched twice at once, and retries a timeout or a 5xx within
  // the half hour. A fetch sends its new headlines' photos to `feed.images`
  // (plain: each job carries its own item ids), so a slow image host never
  // holds a fetch. A logo is `stately` per feed, sent on add and by the
  // weekly `feed.logos` fan-out. Created before the plain create loop below.
  await createQueue(boss, QUEUES.feedPoll, { policy: 'singleton' })
  await createQueue(boss, QUEUES.feedFetch, { policy: 'stately' })
  await createQueue(boss, QUEUES.feedLogo, { policy: 'stately' })
  await createQueue(boss, QUEUES.feedLogos, { policy: 'singleton' })
  await createQueue(boss, QUEUES.feedImages)
  for (const def of [feedPoll, feedFetch, feedImages, feedLogo, feedLogos]) {
    const retry = def.retry
    if (retry)
      await updateQueue(boss, def.name, {
        retryLimit: retry.limit,
        retryDelay: retry.delaySeconds,
        retryBackoff: retry.backoff,
      })
  }
  await boss.work(
    QUEUES.feedPoll,
    { batchSize: 1, includeMetadata: true },
    runJob(feedPoll, { host, layer: feedEnqueue }),
  )
  await boss.work(
    QUEUES.feedFetch,
    { batchSize: 1, includeMetadata: true },
    runJob(feedFetch, { host, layer: feedEnqueue }),
  )
  await boss.work(
    QUEUES.feedImages,
    { batchSize: 1, includeMetadata: true },
    runJob(feedImages, { host, layer: Layer.empty }),
  )
  await boss.work(
    QUEUES.feedLogo,
    { batchSize: 1, includeMetadata: true },
    runJob(feedLogo, { host, layer: Layer.empty }),
  )
  await boss.work(
    QUEUES.feedLogos,
    { batchSize: 1, includeMetadata: true },
    runJob(feedLogos, { host, layer: feedEnqueue }),
  )
  // An enrichment run: `stately` with `singletonKey = entityId`, so a
  // burst of triggers on one record is one queued run. Its sources run in
  // process on the wired plugin host; the built-in Website reads through the
  // URL guard and the Extract lane. Created before the plain create loop
  // below; a queue's policy is fixed at create.
  await createQueue(boss, QUEUES.enrichmentRun, { policy: 'stately' })
  if (enrichmentRun.retry)
    await updateQueue(boss, QUEUES.enrichmentRun, {
      retryLimit: enrichmentRun.retry.limit,
      retryDelay: enrichmentRun.retry.delaySeconds,
      retryBackoff: enrichmentRun.retry.backoff,
    })
  await boss.work(
    QUEUES.enrichmentRun,
    { batchSize: 1, includeMetadata: true },
    runJob(enrichmentRun, {
      host,
      layer: Layer.mergeAll(
        EnrichmentSourcesLive(plugins),
        enrichmentEnqueue,
        WebsiteReaderLive(),
        ModelCallLive(),
      ),
    }),
  )
  // The corpus backfill: `exclusive` on one fixed singletonKey, so one run is
  // queued, active or paused for the AI cap at a time; created before the loop
  // below for the deck reader's reason. A run can take hours, so expiry is a
  // heartbeat: a dead worker's job retries within a minute and the resumed run
  // skips every chunk already on the pin. No Layer — its I/O is `db`, `embed()`.
  // `updateQueue` carries expiry, heartbeat and retry to a queue an earlier
  // boot made; its policy stays whatever that boot gave it.
  const embedBackfillQueue = {
    expireInSeconds: EMBED_BACKFILL_EXPIRE_SECONDS,
    heartbeatSeconds: 60,
    retryLimit: embedBackfillRetry.limit,
    retryDelay: embedBackfillRetry.delaySeconds,
    retryBackoff: embedBackfillRetry.backoff,
  }
  await createQueue(boss, QUEUES.embedBackfill, {
    policy: 'exclusive',
    ...embedBackfillQueue,
  })
  await updateQueue(boss, QUEUES.embedBackfill, embedBackfillQueue)
  await boss.work(
    QUEUES.embedBackfill,
    { batchSize: 1, includeMetadata: true },
    runJob(embedBackfill, { host, layer: Layer.empty }),
  )
  // Kind classify: enqueued only by `onDocumentExtracted`, with
  // `singletonKey = documentId` — `exclusive`, so a re-extraction while one
  // is queued or active adds nothing. Created before the plain create loop
  // below for the deck reader's reason; a queue's policy is fixed at create.
  // A model call per document, so a batch of one; never retried
  // (`classifyDocument.retry`). No Layer — its I/O is `db` and `complete()`.
  await createQueue(boss, QUEUES.classifyDocument, { policy: 'exclusive' })
  if (classifyDocument.retry)
    await updateQueue(boss, QUEUES.classifyDocument, {
      retryLimit: classifyDocument.retry.limit,
      retryDelay: classifyDocument.retry.delaySeconds,
      retryBackoff: classifyDocument.retry.backoff,
    })
  await boss.work(
    QUEUES.classifyDocument,
    { batchSize: 1, includeMetadata: true },
    runJob(classifyDocument, { host, layer: Layer.empty }),
  )
  // Live-file ledger events: classify's shape — enqueued only by
  // `onDocumentExtracted`, `exclusive` on `<documentId>:<revision>`, a model
  // call per job and never retried. No Layer — its I/O is `db` and
  // `complete()`.
  await createQueue(boss, QUEUES.proposeLedgerEvent, { policy: 'exclusive' })
  if (proposeLedgerEvent.retry)
    await updateQueue(boss, QUEUES.proposeLedgerEvent, {
      retryLimit: proposeLedgerEvent.retry.limit,
      retryDelay: proposeLedgerEvent.retry.delaySeconds,
      retryBackoff: proposeLedgerEvent.retry.backoff,
    })
  await boss.work(
    QUEUES.proposeLedgerEvent,
    { batchSize: 1, includeMetadata: true },
    runJob(proposeLedgerEvent, { host, layer: Layer.empty }),
  )
  // Summarize: the deck reader's shape — `exclusive`, so pg-boss refuses a
  // second press on one (record, source) key while one is queued or active,
  // and no retries: every failure is permanent and every retry a frontier
  // call. Created before the plain create loop below; `updateQueue` carries
  // the retry policy to a queue an earlier boot made.
  await createQueue(boss, QUEUES.summarize, { policy: 'exclusive' })
  if (summarize.retry)
    await updateQueue(boss, QUEUES.summarize, {
      retryLimit: summarize.retry.limit,
      retryDelay: summarize.retry.delaySeconds,
      retryBackoff: summarize.retry.backoff,
    })
  await boss.work(
    QUEUES.summarize,
    { batchSize: 1, includeMetadata: true },
    runJob(summarize, { host, layer: Layer.empty }),
  )
  // An email's summary and categories: `stately` with
  // `singletonKey = interactionId`, so one email is one queued job; created
  // before the plain create loop below, which would make it `standard`. A
  // model call or two per email, so a batch of one. No Layer.
  await createQueue(boss, QUEUES.summarizeEmail, { policy: 'stately' })
  if (summarizeEmail.retry)
    await updateQueue(boss, QUEUES.summarizeEmail, {
      retryLimit: summarizeEmail.retry.limit,
      retryDelay: summarizeEmail.retry.delaySeconds,
      retryBackoff: summarizeEmail.retry.backoff,
    })
  await boss.work(
    QUEUES.summarizeEmail,
    { batchSize: 1, includeMetadata: true },
    runJob(summarizeEmail, { host, layer: Layer.empty }),
  )
  // A recorded note's action items: `stately` with
  // `singletonKey = noteId`, so one note is one queued job; created before
  // the plain create loop below. One model call per note. No Layer.
  await createQueue(boss, QUEUES.recordedNoteTasks, { policy: 'stately' })
  if (recordedNoteTasks.retry)
    await updateQueue(boss, QUEUES.recordedNoteTasks, {
      retryLimit: recordedNoteTasks.retry.limit,
      retryDelay: recordedNoteTasks.retry.delaySeconds,
      retryBackoff: recordedNoteTasks.retry.backoff,
    })
  await boss.work(
    QUEUES.recordedNoteTasks,
    { batchSize: 1, includeMetadata: true },
    runJob(recordedNoteTasks, { host, layer: Layer.empty }),
  )
  // Its nightly backfill: `singleton`, so two runs never walk one page; a
  // run can take a while, so the expiry is a heartbeat, as the embed
  // backfill's is. Never retried — the next night is the retry.
  await createQueue(boss, QUEUES.summarizeEmailBackfill, {
    policy: 'singleton',
    expireInSeconds: 6 * 60 * 60,
    heartbeatSeconds: 60,
  })
  await boss.work(
    QUEUES.summarizeEmailBackfill,
    { batchSize: 1, includeMetadata: true },
    runJob(summarizeEmailBackfill, { host, layer: Layer.empty }),
  )
  // Space-tag suggestions: pressed on a record's Spaces rail,
  // with `singletonKey = entityId` — `exclusive`, so a second press while
  // one is queued or active adds nothing. Created before the plain create
  // loop below for the deck reader's reason. One model call per record, a
  // batch of one, never retried (`suggestSpaces.retry`). No Layer.
  await createQueue(boss, QUEUES.suggestSpaces, { policy: 'exclusive' })
  if (suggestSpaces.retry)
    await updateQueue(boss, QUEUES.suggestSpaces, {
      retryLimit: suggestSpaces.retry.limit,
      retryDelay: suggestSpaces.retry.delaySeconds,
      retryBackoff: suggestSpaces.retry.backoff,
    })
  await boss.work(
    QUEUES.suggestSpaces,
    { batchSize: 1, includeMetadata: true },
    runJob(suggestSpaces, { host, layer: Layer.empty }),
  )
  // The filing chain: `stately` with `singletonKey = companyId`, so a burst
  // of triggers and presses is one queued run beside the one running.
  // Created before the plain create loop below; a queue's policy is fixed at
  // create. Never retried (`placeEntity.retry`): a run re-spends. No Layer.
  await createQueue(boss, QUEUES.placeEntity, { policy: 'stately' })
  if (placeEntity.retry)
    await updateQueue(boss, QUEUES.placeEntity, {
      retryLimit: placeEntity.retry.limit,
      retryDelay: placeEntity.retry.delaySeconds,
      retryBackoff: placeEntity.retry.backoff,
    })
  await boss.work(
    QUEUES.placeEntity,
    { batchSize: 1, includeMetadata: true },
    runJob(placeEntity, { host, layer: Layer.empty }),
  )
  // Proposed spaces: one fixed `singletonKey` under `stately`, so a burst of
  // placement runs is one queued job beside the one running. Created before
  // the plain create loop below. Never retried (`proposeSpaces.retry`): a
  // run re-spends. No Layer.
  await createQueue(boss, QUEUES.proposeSpaces, { policy: 'stately' })
  if (proposeSpaces.retry)
    await updateQueue(boss, QUEUES.proposeSpaces, {
      retryLimit: proposeSpaces.retry.limit,
      retryDelay: proposeSpaces.retry.delaySeconds,
      retryBackoff: proposeSpaces.retry.backoff,
    })
  await boss.work(
    QUEUES.proposeSpaces,
    { batchSize: 1, includeMetadata: true },
    runJob(proposeSpaces, { host, layer: Layer.empty }),
  )
  // Proposed splits: `singletonKey = spaceId` under `stately`, so a burst of
  // placements in one space is one queued job beside the one running.
  // Never retried (`splitSpace.retry`): a run re-spends. No Layer.
  await createQueue(boss, QUEUES.splitSpace, { policy: 'stately' })
  if (splitSpace.retry)
    await updateQueue(boss, QUEUES.splitSpace, {
      retryLimit: splitSpace.retry.limit,
      retryDelay: splitSpace.retry.delaySeconds,
      retryBackoff: splitSpace.retry.backoff,
    })
  await boss.work(
    QUEUES.splitSpace,
    { batchSize: 1, includeMetadata: true },
    runJob(splitSpace, { host, layer: Layer.empty }),
  )
  // Re-check: every company once turned down for one space, asked again
  // after its criteria changed, with `singletonKey = spaceId` — `exclusive`,
  // so a second press while one is queued or active adds nothing. Created
  // before the plain create loop for the deck reader's reason. One long job,
  // a batch of one, never retried (`recheckSpace.retry`): a retry would
  // re-spend on every company already asked. Hours before an active run
  // expires: it is one lane call per company. No Layer.
  await createQueue(boss, QUEUES.recheckSpace, {
    policy: 'exclusive',
    expireInSeconds: RECHECK_EXPIRE_SECONDS,
  })
  if (recheckSpace.retry)
    await updateQueue(boss, QUEUES.recheckSpace, {
      retryLimit: recheckSpace.retry.limit,
      retryDelay: recheckSpace.retry.delaySeconds,
      retryBackoff: recheckSpace.retry.backoff,
      expireInSeconds: RECHECK_EXPIRE_SECONDS,
    })
  await boss.work(
    QUEUES.recheckSpace,
    { batchSize: 1, includeMetadata: true },
    runJob(recheckSpace, { host, layer: Layer.empty }),
  )
  // Key terms: the deck reader's shape — `exclusive` with
  // `singletonKey = documentId`, so pg-boss refuses a second press while one
  // is queued or active; no retries, since every failure is permanent and
  // every retry a model call. Created before the plain create loop below.
  // No Layer — its I/O is `db` and `complete()`.
  await createQueue(boss, QUEUES.extractKeyTerms, { policy: 'exclusive' })
  if (extractKeyTerms.retry)
    await updateQueue(boss, QUEUES.extractKeyTerms, {
      retryLimit: extractKeyTerms.retry.limit,
      retryDelay: extractKeyTerms.retry.delaySeconds,
      retryBackoff: extractKeyTerms.retry.backoff,
    })
  await boss.work(
    QUEUES.extractKeyTerms,
    { batchSize: 1, includeMetadata: true },
    runJob(extractKeyTerms, { host, layer: Layer.empty }),
  )
  // Read with vision: the deck reader's shape — `exclusive` with
  // `singletonKey = documentId`, so a second press while one is queued or
  // active is refused by pg-boss; no retries, since every failure is
  // permanent and a retry re-pays for every page before the one that broke.
  // Created before the plain create loop below for the deck reader's reason.
  // A batch of one; its Layer is extraction's, because its write *is*
  // extraction's (`ExtractionStore.markExtracted` / `onExtracted`).
  await createQueue(boss, QUEUES.visionDocument, { policy: 'exclusive' })
  if (visionDocument.retry)
    await updateQueue(boss, QUEUES.visionDocument, {
      retryLimit: visionDocument.retry.limit,
      retryDelay: visionDocument.retry.delaySeconds,
      retryBackoff: visionDocument.retry.backoff,
    })
  await boss.work(
    QUEUES.visionDocument,
    { batchSize: 1, includeMetadata: true },
    runJob(visionDocument, { host, layer: ExtractionStore.layer }),
  )
  // AI attributes: one cell per job, pressed on the record rail or
  // in the table, with `singletonKey = <entityId>:<attributeId>` —
  // `exclusive`, so a second press on one cell while one is queued or active
  // adds nothing. Created before the plain create loop below for the deck
  // reader's reason. A model call per cell, a batch of one, never retried
  // (`attributeRun.retry`). No Layer.
  await createQueue(boss, QUEUES.attributeRun, { policy: 'exclusive' })
  if (attributeRun.retry)
    await updateQueue(boss, QUEUES.attributeRun, {
      retryLimit: attributeRun.retry.limit,
      retryDelay: attributeRun.retry.delaySeconds,
      retryBackoff: attributeRun.retry.backoff,
    })
  await boss.work(
    QUEUES.attributeRun,
    { batchSize: 1, includeMetadata: true },
    runJob(attributeRun, { host, layer: Layer.empty }),
  )
  // Column run: the per-cell program over every row of one saved
  // view, with `singletonKey = <viewId>:<attributeId>` — `exclusive`, so a
  // second press while one is queued or active adds nothing. Created before
  // the plain create loop for the deck reader's reason. One long job, a
  // batch of one, never retried (`attributeColumnRun.retry`): a retry would
  // re-spend on every row the first attempt had not proposed. Hours, not
  // pg-boss's default 15 minutes, before an active run expires: it is one
  // lane call per row of a view. No Layer.
  await createQueue(boss, QUEUES.attributeColumnRun, {
    policy: 'exclusive',
    expireInSeconds: COLUMN_RUN_EXPIRE_SECONDS,
  })
  if (attributeColumnRun.retry)
    await updateQueue(boss, QUEUES.attributeColumnRun, {
      retryLimit: attributeColumnRun.retry.limit,
      retryDelay: attributeColumnRun.retry.delaySeconds,
      retryBackoff: attributeColumnRun.retry.backoff,
      expireInSeconds: COLUMN_RUN_EXPIRE_SECONDS,
    })
  await boss.work(
    QUEUES.attributeColumnRun,
    { batchSize: 1, includeMetadata: true },
    runJob(attributeColumnRun, { host, layer: Layer.empty }),
  )
  // The forwarding mailbox: `singleton`, so two polls never share
  // one IMAP cursor, and never retried — the next scheduled tick is the
  // retry, and a refused login backs off on the mailbox row instead. Created
  // before the plain create loop below for the deck reader's reason. The
  // schedule follows `mailbox.cadence_minutes`: synced here at boot and again
  // at the top of every poll, so with no mailbox row the queue exists and
  // nothing is scheduled into it.
  await createQueue(boss, QUEUES.pollMailbox, {
    policy: 'singleton',
    retryLimit: pollMailboxRetry.limit,
  })
  await updateQueue(boss, QUEUES.pollMailbox, {
    retryLimit: pollMailboxRetry.limit,
    retryDelay: pollMailboxRetry.delaySeconds,
    retryBackoff: pollMailboxRetry.backoff,
  })
  const mailSchedule = mailScheduleLayer(boss)
  await boss.work(
    QUEUES.pollMailbox,
    { batchSize: 1, includeMetadata: true },
    runJob(pollMailbox, { host, layer: mailSchedule }),
  )
  await Effect.runPromise(
    Effect.provide(syncMailScheduleProgram(), mailSchedule),
  )
  // The import commit: keyed by the batch, so a double click is
  // refused by pg-boss; never retried — a failed row is re-run on its own.
  await createQueue(boss, QUEUES.importCommit, {
    policy: 'exclusive',
    retryLimit: 0,
    expireInSeconds: IMPORT_COMMIT_EXPIRE_SECONDS,
  })
  await boss.work(
    QUEUES.importCommit,
    { batchSize: 1, includeMetadata: true },
    runJob(importCommit, { host, layer: Layer.empty }),
  )
  // The workspace export: one fixed key on an `exclusive` queue, so a
  // second press while one is queued or running is refused; never retried —
  // the admin presses again. Created before the plain create loop below; a
  // queue's policy is fixed at create.
  await createQueue(boss, QUEUES.exportWorkspace, {
    policy: 'exclusive',
    retryLimit: 0,
    expireInSeconds: EXPORT_WORKSPACE_EXPIRE_SECONDS,
  })
  await boss.work(
    QUEUES.exportWorkspace,
    { batchSize: 1, includeMetadata: true },
    runJob(exportWorkspace, { host, layer: Layer.empty }),
  )
  // Every other queue, `standard`; one made above or on an earlier boot is
  // left as it is.
  for (const queue of Object.values(QUEUES)) {
    await createQueue(boss, queue)
  }

  // JobDef.retry is the queue's policy, not the wrapper's: JobRetryable just
  // fails the job and lets pg-boss count. updateQueue is how it reaches a
  // queue row that createQueue already created on an earlier boot.
  for (const def of [
    extractDocument,
    embedDocument,
    clipDocument,
    readDeck,
    fetchStorageFile,
    bindStorageFolder,
    rebindStorageFolder,
  ]) {
    const retry = def.retry
    if (retry) {
      await updateQueue(boss, def.name, {
        retryLimit: retry.limit,
        retryDelay: retry.delaySeconds,
        retryBackoff: retry.backoff,
      })
    }
  }

  // Extraction is the CPU-bound one: a whole batch on one tick would block
  // this process the way inline extraction would block the web one.
  // includeMetadata is what gives JobContext its attempt / isFinalAttempt.
  await boss.work(
    QUEUES.extractDocument,
    { batchSize: 1, includeMetadata: true },
    runJob(extractDocument, { host, layer: ExtractionStore.layer }),
  )
  // Chunking + embedding, enqueued by extraction once the text is
  // stored. Runs with or without an embedding pin — no pin writes chunks
  // with null vectors for the lexical lane. Batch of one: a document's
  // embed calls are one provider's latency, and two in series on one tick
  // would be two. No Layer — its I/O is `db` and `embed()`.
  await boss.work(
    QUEUES.embedDocument,
    { batchSize: 1, includeMetadata: true },
    runJob(embedDocument, { host, layer: Layer.empty }),
  )
  // The URL clip's fetch half: `clipUrlProgram` wrote the row before any
  // network call, so a slow page is never somebody's request. Batch of one:
  // pages fetched on one tick are timeouts sharing a process. No Layer — its
  // I/O is `db` and one guarded `fetch`.
  await boss.work(
    QUEUES.clipDocument,
    { batchSize: 1, includeMetadata: true },
    runJob(clipDocument, { host, layer: Layer.empty }),
  )
  // A pasted storage-source link: the plugin's provider is built per job from
  // the wired host, bound to the pasting user's connection. Batch of one, for
  // the clip's reason: each is one provider's latency.
  await boss.work(
    QUEUES.fetchStorageFile,
    { batchSize: 1, includeMetadata: true },
    runJob(fetchStorageFile, {
      host,
      layer: Layer.merge(
        storageSourcesLayer(plugins, { fakes }),
        fetchStorageEnqueue,
      ),
    }),
  )
  // Link a Drive folder: one getFolder through the binding user's grant,
  // then the guarded bind, which sends the first sync. Batch of one, for the
  // fetch's reason.
  await boss.work(
    QUEUES.bindStorageFolder,
    { batchSize: 1, includeMetadata: true },
    runJob(bindStorageFolder, {
      host,
      layer: Layer.merge(
        storageSourcesLayer(plugins, { fakes }),
        fetchStorageEnqueue,
      ),
    }),
  )
  // A re-bind's folder check, and its commit, which sends the re-list.
  // Batch of one, for the bind's reason.
  await boss.work(
    QUEUES.rebindStorageFolder,
    { batchSize: 1, includeMetadata: true },
    runJob(rebindStorageFolder, {
      host,
      layer: Layer.merge(
        storageSourcesLayer(plugins, { fakes }),
        fetchStorageEnqueue,
      ),
    }),
  )
  // The chain wake, on the quarter-hour schedule below: one read of the
  // waiting runs and a send per decided card. No Layer.
  await boss.work(
    QUEUES.wakeChains,
    { includeMetadata: true },
    runJob(wakeChains, { host, layer: Layer.empty }),
  )
  // The outbox sweep, on the minute schedule below: what no post-commit
  // drain stamped is dispatched through the worker's sender. An idle minute
  // skips the ledger (`sweepWhenOwed`). `singleton`, so
  // a slow sweep never runs beside the next; created before the plain create
  // loop below, since a queue's policy is fixed at create.
  await createQueue(boss, QUEUES.sweepOutbox, {
    policy: 'singleton',
    retryLimit: 0,
  })
  await boss.work(
    QUEUES.sweepOutbox,
    { includeMetadata: true },
    sweepWhenOwed(runJob(sweepOutboxJob, { host, layer: outboxEnqueue })),
  )
  // The fingerprint catch-up, on the hourly schedule below: one read of the
  // spaces with no fingerprint and an embed sent for each. No Layer.
  await boss.work(
    QUEUES.fingerprintSpaces,
    { includeMetadata: true },
    runJob(fingerprintSpaces, { host, layer: Layer.empty }),
  )
  // The nightly dedupe sweep, on the 03:30 schedule below. One statement per
  // run, so the default batch of one is right; includeMetadata is what
  // `runJob` reads retryCount/retryLimit from, and the job itself carries no
  // Layer — its whole I/O is that statement.
  await boss.work(
    QUEUES.dedupeSweep,
    { includeMetadata: true },
    runJob(dedupeSweep, { host, layer: Layer.empty }),
  )
  // The deck reader. A model call per filed record, so a batch of
  // one: two decks on one tick would be two providers' latency in series.
  await boss.work(
    QUEUES.readDeck,
    { batchSize: 1, includeMetadata: true },
    runJob(readDeck, { host, layer: Layer.empty }),
  )
  // The orphan-blob sweep, registered exactly as the dedupe sweep
  // above: one statement's worth of work per candidate, so the default batch
  // of one is right, and includeMetadata is what `runJob` reads
  // retryCount/retryLimit from. No Layer — its I/O is `db` and `storage()`.
  await boss.work(
    QUEUES.sweepOrphanBlobs,
    { includeMetadata: true },
    runJob(sweepOrphanBlobs, { host, layer: Layer.empty }),
  )
  // Stored webhook deliveries past their retention: one delete, no Layer.
  await boss.work(
    QUEUES.pruneIngress,
    { includeMetadata: true },
    runJob(pruneIngress, { host, layer: Layer.empty }),
  )
  // Headlines past their 90 days: one delete, no Layer.
  await boss.work(
    QUEUES.feedPrune,
    { includeMetadata: true },
    runJob(feedPrune, { host, layer: Layer.empty }),
  )
  // MCP call log rows past their 90 days: one delete, no Layer.
  await boss.work(
    QUEUES.mcpCallPrune,
    { includeMetadata: true },
    runJob(pruneMcpCalls, { host, layer: Layer.empty }),
  )
  // A next meeting that has started becomes last contact: one recompute.
  await boss.work(
    QUEUES.rollInteractionStats,
    { includeMetadata: true },
    runJob(rollInteractionStats, { host, layer: Layer.empty }),
  )

  // The clock's jobs (`CORE_SCHEDULES`): dedupe, orphan blobs, ingress
  // prune, stats roll, storage change poll, feed poll, prune and logos, the
  // MCP log sweep, the chain wake, the fingerprint catch-up and the outbox
  // sweep.
  await scheduleCoreJobs(boss)

  // The heartbeat. Last, so the row only appears once this process
  // is actually working queues — a row written before `boss.work` would claim
  // a worker that is not one yet.
  const identity = workerIdentity()
  const heartbeat = startHeartbeat(identity)
  await heartbeat.booted
  console.log(
    `[worker] heartbeat: role '${identity.role}' instance '${identity.instance}' pid ${String(identity.pid)}`,
  )

  // Enable, disable and upgrade without a restart: each notification reloads
  // one plugin, and every (re)connect reconciles them all.
  const listener = Effect.runFork(
    listenPluginChanged({
      connectionString: requireEnv('DATABASE_URL'),
      onChange: reloader.request,
      onListening: () => reloader.request(null),
    }),
  )

  const shutdown = async () => {
    console.log('[worker] shutting down')
    await Effect.runPromise(Fiber.interrupt(listener))
    await Effect.runPromise(
      reloader.settled().pipe(Effect.timeoutOption(15_000)),
    )
    // Stop beating, but leave the row: staleness is the signal, so a graceful
    // stop still tells the operator when this worker last beat.
    heartbeat.stop()
    await boss.stop({ graceful: true, timeout: 15000 })
    await Effect.runPromise(plugins.shutdown())
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}

main().catch((err) => {
  console.error('[worker] fatal', err)
  process.exit(1)
})
