import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { importBatchSearch } from '#/lib/route-search'
import { formatBytes } from '@spaces/core/documents'
import { columnName } from '@spaces/core/import/mapping'
import {
  DefineRow,
  ImportHeader,
  PreviewGrid,
  PreviousImportNotice,
  ReadingNotice,
  SheetTabs,
  ImportSheet,
  StepStrip,
  refuseContinue,
} from '#/components/import/import-wizard'
import {
  IdentityStrip,
  MappingGrid,
  targetLabel,
} from '#/components/import/mapping-grid'
import {
  PreviewHeader,
  PreviewLedger,
  PreviewSpacesLines,
  PreviewStrip,
} from '#/components/import/preview-ledger'
import {
  MissingRateLine,
  ReceiptHeader,
  ReceiptLedger,
  ReceiptSpaceQuestion,
  ReceiptSpaces,
  ReceiptStrip,
  VoidLine,
} from '#/components/import/commit-receipt'
import { SpaceLabelsPanel } from '#/components/import/space-labels-panel'
import { OptionValuesPanel } from '#/components/import/option-values-panel'
import { LedgerMappingStep } from '#/components/import/ledger-mapping'
import { LedgerPreviewStep } from '#/components/import/ledger-preview'
import { useConfirm } from '#/components/ui/confirm-dialog'
import {
  beginImportMapping,
  beginLedgerMapping,
  commitImport,
  createImportAttribute,
  createImportLabelSpace,
  decideImportCollision,
  defineImportBatch,
  discardImportBatch,
  getImportBatch,
  getImportMapping,
  getImportPreview,
  getImportReceipt,
  getImportSpaceQuestion,
  getLedgerImport,
  listObjects,
  mapImportColumn,
  overruleImportNameMatch,
  pickImportOptionValue,
  pickImportSpaceLabel,
  pickImportSpaceLabels,
  planImport,
  reopenImportMapping,
  selectImportSheet,
  voidLedgerBatch,
} from '#/lib/server-fns'
import type { ImportMode } from '#/components/import/import-wizard'
import type { NewAttributeDraft } from '#/components/import/mapping-grid'
import type { ColumnTarget, Replaced } from '@spaces/core/import/mapping'
import type { CollisionDecision } from '@spaces/core/import/plan'
import { landingRows } from '@spaces/core/import/plan'

/**
 * `/import/$batchId` — a staged batch.
 * 1. The define row (records into an object, or the portfolio ledger), the
 *    workbook's tabs, and the detected header over the first 20 rows.
 * 2. The same grid with the mapping in its heads.
 * 3. The resolve preview: verdict sentence, readout strip, stored plans.
 * 4. The commit's receipt: rows filling with outcomes as the job passes them.
 *
 * The step is read off the batch — a mapping on the row is step 2, a
 * planned batch step 3 — so a reload resumes exactly where the operator
 * was. `?show=` is the ledger's filter: a `loaderDeps` key, since it
 * changes which rows the server sends. The escaping `_` keeps the
 * page outside `/import`'s component.
 */
export const Route = createFileRoute('/_app/import_/$batchId')({
  validateSearch: importBatchSearch,
  loaderDeps: ({ search }) => ({
    show: search.show,
    outcome: search.outcome,
  }),
  loader: async ({ params, deps }) => {
    const batchId = params.batchId
    const batchRead = getImportBatch({ data: { batchId } })
    // The ledger steps' data answers null for a records batch, so only a
    // ledger batch asks for it — chained on the batch, beside the rest.
    const ledgerRead = batchRead.then((b) =>
      b.mode === 'ledger' ? getLedgerImport({ data: { batchId } }) : null,
    )
    const receiptRead = getImportReceipt({
      data: { batchId, filter: deps.outcome },
    })
    // The space question is offered once the commit has settled; while it
    // runs the receipt is re-read every 1.5 s and the offer is not drawn.
    const questionRead = receiptRead.then((r) =>
      r === null || r.running
        ? null
        : getImportSpaceQuestion({ data: { batchId } }),
    )
    const [batch, objects, mapping, preview, ledger, receipt, question] =
      await Promise.all([
        batchRead,
        listObjects(),
        getImportMapping({ data: { batchId } }),
        getImportPreview({ data: { batchId, filter: deps.show } }),
        ledgerRead,
        receiptRead,
        questionRead,
      ])
    return { batch, objects, mapping, preview, ledger, receipt, question }
  },
  component: ImportBatchPage,
})

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot === -1 ? 'file' : filename.slice(dot + 1).toLowerCase()
}

function ImportBatchPage() {
  const { batch, objects, mapping, preview, ledger, receipt, question } =
    Route.useLoaderData()
  const router = useRouter()
  const navigate = useNavigate()
  const { confirm, confirmDialog } = useConfirm()
  const [busy, setBusy] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [continuing, setContinuing] = useState(false)
  const [backing, setBacking] = useState(false)
  const [committing, setCommitting] = useState<'commit' | 'retry' | null>(null)
  const [voiding, setVoiding] = useState(false)

  const staged = batch.status === 'staged'
  const step = mapping ? 1 : 0
  const target = objects.find((o) => o.id === batch.targetObjectId) ?? null
  const title =
    batch.mode === 'ledger'
      ? 'Import portfolio events from a spreadsheet'
      : target
        ? `Import ${target.plural.toLowerCase()} from a spreadsheet`
        : 'Import from a spreadsheet'
  const mappedCount = mapping
    ? mapping.mapping.filter((t) => t.target !== 'ignore').length
    : 0

  async function write(run: () => Promise<unknown>) {
    setBusy(true)
    try {
      await run()
      await router.invalidate()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    } finally {
      setBusy(false)
    }
  }

  /** Changing the object or the sheet on step 2 starts the mapping over. */
  async function keepsMapping(what: string): Promise<boolean> {
    if (!mapping) return true
    return confirm({
      title: `Change the ${what}?`,
      body: 'The column mapping starts over from the header.',
      action: `Change ${what}`,
    })
  }

  async function define(mode: ImportMode, targetObjectId: string | null) {
    if (!(await keepsMapping('object'))) return
    void write(() =>
      defineImportBatch({
        data: { batchId: batch.id, mode, targetObjectId },
      }),
    )
  }

  async function selectSheet(sheet: string) {
    if (!(await keepsMapping('sheet'))) return
    void write(() => selectImportSheet({ data: { batchId: batch.id, sheet } }))
  }

  /** Name what a choice took from another column — the only word on it. */
  function sayReplaced(replaced: Array<Replaced>) {
    if (!mapping) return
    for (const r of replaced) {
      toast(
        `${columnName(r.column, batch.header)} no longer maps to ${targetLabel(r.previous, mapping).name}`,
      )
    }
  }

  async function mapColumn(column: number, next: ColumnTarget) {
    await write(async () => {
      const out = await mapImportColumn({
        data: { batchId: batch.id, column, target: next },
      })
      sayReplaced(out.replaced)
    })
  }

  async function createAttribute(column: number, draft: NewAttributeDraft) {
    await write(async () => {
      const out = await createImportAttribute({
        data: {
          batchId: batch.id,
          column,
          name: draft.name,
          type: draft.type,
          options: draft.options,
          dateOrder: draft.dateOrder,
        },
      })
      sayReplaced(out.replaced)
      toast.success(`${draft.name} added to ${target?.plural ?? 'the object'}`)
    })
  }

  /** The label panel: one label takes a space, or none. */
  async function pickLabel(
    column: number,
    label: string,
    spaceId: string | null,
  ) {
    await write(() =>
      pickImportSpaceLabel({
        data: { batchId: batch.id, column, label, spaceId },
      }),
    )
  }

  /** The label panel: every ticked label takes one space, or none. */
  async function pickLabels(
    column: number,
    labels: Array<string>,
    spaceId: string | null,
  ) {
    await write(() =>
      pickImportSpaceLabels({
        data: { batchId: batch.id, column, labels, spaceId },
      }),
    )
  }

  /** The value panel: one value takes an option, or is left empty. */
  async function pickValue(
    column: number,
    value: string,
    optionId: string | null,
  ) {
    await write(() =>
      pickImportOptionValue({
        data: { batchId: batch.id, column, value, optionId },
      }),
    )
  }

  /** `Create space…`: the space exists at once, at the top of the tree. */
  async function createLabelSpace(column: number, label: string, name: string) {
    await write(async () => {
      await createImportLabelSpace({
        data: { batchId: batch.id, column, label, name },
      })
      toast.success(`${name} created`)
    })
  }

  /**
   * Step 1 → 2 once records have an object. On step 2 the mapping is
   * checked before anything advances — a refusal names its reason, and a
   * column where nothing parses is called out — and then every row is
   * planned and step 3 opens.
   */
  const canContinue =
    staged &&
    !busy &&
    batch.reading === null &&
    (step === 1 || batch.mode === 'ledger' || batch.targetObjectId !== null)

  function onContinue() {
    if (step === 0) {
      refuseContinue([])
      setContinuing(true)
      const begin =
        batch.mode === 'ledger' ? beginLedgerMapping : beginImportMapping
      void write(() => begin({ data: { batchId: batch.id } })).finally(() =>
        setContinuing(false),
      )
      return
    }
    if (!mapping) return
    if (refuseContinue(mapping.problems)) return
    setContinuing(true)
    void write(() => planImport({ data: { batchId: batch.id } })).finally(() =>
      setContinuing(false),
    )
  }

  /** Step 3 → 2: the stored plan is thrown away with the step. */
  function backToMapping() {
    setBacking(true)
    void write(() =>
      reopenImportMapping({ data: { batchId: batch.id } }),
    ).finally(() => setBacking(false))
  }

  function decide(rowNum: number, decision: CollisionDecision) {
    void write(() =>
      decideImportCollision({ data: { batchId: batch.id, rowNum, decision } }),
    )
  }

  function overrule(rowNum: number, verdict: 'attach' | 'create') {
    void write(() =>
      overruleImportNameMatch({ data: { batchId: batch.id, rowNum, verdict } }),
    )
  }

  /**
   * Commit, or Retry failed rows: the job is enqueued keyed by the batch,
   * and the page turns into its receipt on the next load.
   */
  function commit(onlyFailed: boolean) {
    setCommitting(onlyFailed ? 'retry' : 'commit')
    void write(async () => {
      const out = await commitImport({
        data: { batchId: batch.id, onlyFailed },
      })
      if (!out.queued) toast('A commit of this import is already running')
    }).finally(() => setCommitting(null))
  }

  const ledgerLanding = ledger?.preview
    ? ledger.preview.counts.total - ledger.preview.counts.noLand
    : 0
  const canCommit =
    receipt === null &&
    ((preview !== null &&
      preview.counts.collide === 0 &&
      landingRows(preview.counts) > 0) ||
      ledgerLanding > 0)

  /**
   * Void a committed ledger batch through the reversal path:
   * every investment, mark and distribution it appended gets its
   * compensating event; its rounds stay.
   */
  async function voidBatch() {
    if (!receipt?.ledger) return
    const ok = await confirm({
      title: `Void ${batch.filename}?`,
      body: 'Every investment, mark and distribution this import appended gets a compensating entry, dated as the original. Rounds stay. Nothing is deleted.',
      action: 'Void batch',
    })
    if (!ok) return
    setVoiding(true)
    void write(async () => {
      const out = await voidLedgerBatch({ data: { batchId: batch.id } })
      toast.success(`${out.reversed.toLocaleString('en-US')} entries voided`)
    }).finally(() => setVoiding(false))
  }

  /**
   * After a void the re-run is `Re-import ›` under the voided line, and it
   * asks first. It is the same commit as `Commit again`: a row the batch
   * already committed is passed over, voided or not.
   */
  async function reimport() {
    const ok = await confirm({
      title: `Re-import ${batch.filename}?`,
      body: 'The commit runs again over this batch. Rows it already committed are passed over, voided or not; to append these events again, upload the sheet as a new import.',
      action: 'Re-import',
    })
    if (ok) commit(false)
  }

  /**
   * Progress by polling, deliberately: while a run is live the receipt is
   * re-read every 1.5 s, and every read comes from `import_row`, `job_run`
   * and the queue, so a reopened page recovers exactly where the commit is.
   */
  const live = receipt?.running ?? false
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => void router.invalidate(), 1500)
    return () => window.clearInterval(timer)
  }, [live, router])

  // An import plugin is staging the rows: re-read until they arrive. A run
  // that failed may still be retried, so the page keeps asking.
  const reading = batch.reading !== null
  useEffect(() => {
    if (!reading) return
    const timer = window.setInterval(() => void router.invalidate(), 1500)
    return () => window.clearInterval(timer)
  }, [reading, router])

  // ⌘↵ is in Continue's and Commit's tooltips, so it works wherever they do.
  // The receipt has no Commit: a re-run is Retry failed rows, or a voided
  // ledger batch's Re-import, which asks first.
  useEffect(() => {
    const armed = receipt === null && canCommit && !busy
    if (!canContinue && !armed) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        if (armed) commit(false)
        else onContinue()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  async function discard() {
    const ok = await confirm({
      title: `Discard ${batch.filename}?`,
      body: 'The staged rows go; nothing was written to your records.',
      action: 'Discard',
    })
    if (!ok) return
    setDiscarding(true)
    try {
      await discardImportBatch({ data: { batchId: batch.id } })
      await navigate({ to: '/import' })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not discard')
      setDiscarding(false)
    }
  }

  const uploadHint = `${extensionOf(batch.filename)} · ${formatBytes(batch.sizeBytes)}`
  const mapHint =
    mapping && mapping.problems.length === 0
      ? `${mappedCount} of ${mapping.mapping.length} mapped`
      : null

  // Step 4 comes first: a ledger batch is still `planned` while its commit
  // runs, and its receipt is the page from the first row on.
  if (receipt) {
    return (
      <div className="flex h-full flex-col">
        <ReceiptHeader
          view={receipt}
          filename={batch.filename}
          onRetry={() => commit(true)}
          pending={committing}
        />
        <StepStrip
          step={3}
          mode={batch.mode}
          uploadHint={uploadHint}
          mapHint={mapHint ?? 'mapped'}
          previewHint={`${batch.rowCount.toLocaleString('en-US')} rows`}
        />
        <ImportSheet className="gap-6 pb-6">
          <div className="flex flex-col gap-3">
            <ReceiptStrip
              counts={receipt.counts}
              batchId={batch.id}
              ledger={receipt.ledger?.counts ?? null}
            />
            {receipt.ledger ? (
              <MissingRateLine ledger={receipt.ledger} />
            ) : null}
            <ReceiptSpaces
              spaces={receipt.spaces}
              batchId={batch.id}
              running={receipt.running}
            />
            <ReceiptSpaceQuestion question={question} batchId={batch.id} />
          </div>
          <div className="px-(--inset)">
            {receipt.ledger ? (
              <VoidLine
                ledger={receipt.ledger}
                voiding={voiding}
                onVoid={() => void voidBatch()}
                onReimport={() => void reimport()}
                reimporting={committing === 'commit'}
              />
            ) : null}
            <ReceiptLedger view={receipt} batchId={batch.id} />
          </div>
        </ImportSheet>
        {confirmDialog}
      </div>
    )
  }

  // Ledger mode: steps 2 and 3 are the ledger's own components.
  if (batch.mode === 'ledger' && ledger?.preview)
    return (
      <LedgerPreviewStep
        batch={batch}
        view={ledger.preview}
        uploadHint={uploadHint}
        committing={committing === 'commit'}
        {...(canCommit ? { onCommit: () => commit(false) } : {})}
      />
    )
  if (batch.mode === 'ledger' && ledger?.mapping)
    return (
      <>
        <LedgerMappingStep
          batch={batch}
          view={ledger.mapping}
          objects={objects}
          uploadHint={uploadHint}
          discarding={discarding}
          onDiscard={() => void discard()}
        />
        {confirmDialog}
      </>
    )

  if (preview) {
    return (
      <div className="flex h-full flex-col">
        <PreviewHeader
          counts={preview.counts}
          objects={{ plural: preview.object.plural, related: preview.related }}
          filename={batch.filename}
          onBack={backToMapping}
          backing={backing}
          committing={committing === 'commit'}
          {...(canCommit ? { onCommit: () => commit(false) } : {})}
        />
        <StepStrip step={2} uploadHint={uploadHint} mapHint={mapHint} />
        <ImportSheet className="gap-6 pb-6">
          <div className="flex flex-col gap-3">
            <PreviewStrip counts={preview.counts} batchId={batch.id} />
            <PreviewSpacesLines spaces={preview.spaces} />
          </div>
          <div className="px-(--inset)">
            <PreviewLedger
              view={preview}
              batchId={batch.id}
              disabled={busy}
              onDecide={decide}
              onOverrule={overrule}
            />
          </div>
        </ImportSheet>
        {confirmDialog}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <ImportHeader
        mode={batch.mode}
        title={title}
        readout={
          <span className="tabular">
            {batch.filename} · sheet {batch.sheet} ·{' '}
            {batch.rowCount.toLocaleString('en-US')} rows · {batch.columnCount}{' '}
            columns
          </span>
        }
        discarding={discarding}
        continuing={continuing}
        {...(staged ? { onDiscard: () => void discard() } : {})}
        {...(canContinue ? { onContinue } : {})}
      />
      <StepStrip
        step={step}
        uploadHint={uploadHint}
        mapHint={mapHint}
        mode={batch.mode}
      />
      <ImportSheet className="gap-4 px-(--inset) py-6">
        {batch.previous ? (
          <PreviousImportNotice previous={batch.previous} />
        ) : null}
        <DefineRow
          objects={objects}
          mode={batch.mode}
          targetObjectId={batch.targetObjectId}
          onChange={(mode, id) => void define(mode, id)}
          disabled={busy || !staged}
        />
        <SheetTabs
          sheets={batch.sheets}
          current={batch.sheet}
          disabled={busy || !staged}
          onSelect={(sheet) => void selectSheet(sheet)}
        />
        {batch.reading ? (
          <ReadingNotice reading={batch.reading} />
        ) : mapping ? (
          <>
            <IdentityStrip
              view={mapping}
              header={batch.header}
              disabled={busy || !staged}
              onMap={(column, next) => void mapColumn(column, next)}
            />
            <MappingGrid
              view={mapping}
              header={batch.header}
              rows={batch.preview}
              rowCount={batch.rowCount}
              disabled={busy || !staged}
              onMap={mapColumn}
              onCreate={createAttribute}
            />
            {mapping.columns.map((c, i) =>
              c.spaceLabels === null ? null : (
                <SpaceLabelsPanel
                  key={i}
                  columnName={columnName(i, batch.header)}
                  labels={c.spaceLabels}
                  spaces={mapping.spaces}
                  disabled={busy || !staged}
                  onPick={(label, spaceId) => void pickLabel(i, label, spaceId)}
                  onPickMany={(labels, spaceId) =>
                    pickLabels(i, labels, spaceId)
                  }
                  onCreate={(label, name) => createLabelSpace(i, label, name)}
                />
              ),
            )}
            {mapping.columns.map((c, i) => {
              const t = mapping.mapping.at(i)
              if (c.optionValues === null || t?.target !== 'attribute')
                return null
              const attr = mapping.attributes.find(
                (a) => a.id === t.attributeId,
              )
              return (
                <OptionValuesPanel
                  key={i}
                  columnName={columnName(i, batch.header)}
                  attributeName={attr?.name ?? 'Values'}
                  view={c.optionValues}
                  disabled={busy || !staged}
                  onPick={(value, optionId) =>
                    void pickValue(i, value, optionId)
                  }
                />
              )
            })}
          </>
        ) : (
          <PreviewGrid
            header={batch.header}
            columnCount={batch.columnCount}
            rows={batch.preview}
            rowCount={batch.rowCount}
          />
        )}
      </ImportSheet>
      {confirmDialog}
    </div>
  )
}
