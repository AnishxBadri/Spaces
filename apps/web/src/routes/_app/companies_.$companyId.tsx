import { splitReadouts } from '#/lib/records/overview'
import { pickSearch } from '#/lib/records/pick-search'
import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { toast } from 'sonner'
import { AttributeCreateDialog } from '#/components/attributes/attribute-create-dialog'
import { RailField } from '#/components/attributes/rail-field'
import { AiCellsProvider } from '#/components/attributes/ai-cell'
import {
  DitherMark,
  InitialsMark,
  PropertyGrid,
  RecordBody,
  RecordGone,
  RecordHeadPending,
  RecordLoadFailed,
  RecordHeader,
  RailReadout,
} from '#/components/record/record-parts'
import { ListPage } from '#/components/page-header'
import { RecordHeadActions } from '#/components/record/record-heads'
import {
  RecordRenameField,
  renameEntry,
} from '#/components/record/rename-field'
import { RecordNotices } from '#/components/record/record-notices'
import { recordStamp } from '#/components/record/record-archive'
import { PickPopover } from '#/components/record/details-add'
import {
  RelationSection,
  RelationSections,
  relationRows,
  useRelationEdit,
  withDerived,
} from '#/components/record/relation-section'
import { useRelationTabs } from '#/components/record/relation-tab'
import { relationTabOf } from '#/lib/records/relation-tabs'
import {
  LongTextParagraphs,
  useLongTextPick,
} from '#/components/record/long-text'
import {
  OWN_SECTIONS,
  isLongText,
  recordRailDefs,
} from '#/lib/records/rail-defs'
import { PropertyFold } from '#/components/record/property-fold'
import { RecordSpacesSection } from '#/components/record/spaces-section'
import { RecordTabs, useRecordTab } from '#/components/record/record-tabs'
import { RecordOverview } from '#/components/record/record-overview'
import { RecordPicture } from '#/components/record/record-picture'
import { OptionChip } from '#/components/attributes/value-editor'
import { fmtPct } from '@spaces/core/portfolio/format'
import { readoutDay } from '#/lib/records/readout-format'
import { LogInteractionDialog } from '#/components/log-interaction-dialog'
import { RecordNotes } from '#/components/record/record-notes'
import { RecordFiles } from '#/components/record-files'
import { RecordHistory, RecordInteractions } from '#/components/record-timeline'
import { WaitingRail } from '#/components/record/waiting-rail'
import { CreateDealDialog } from '#/components/create-deal-dialog'
import { collisionToast } from '#/lib/attributes/collision-toast'
import { fileInSpaceAction } from '#/lib/file-in-space'
import { runBinding, usePageActions } from '#/lib/page-actions'
import { useTaskSubject } from '#/lib/tasks/window'
import { emailRecordAction, useComposeHere } from '#/lib/email/compose'
import {
  linkedRecordTab,
  recordSearch,
  recordTabCounts,
} from '#/lib/records/record-tabs'
import { openModalId } from '#/lib/modal-search'
import { MeetingDialog } from '#/components/meeting-dialog'
import { NoteModal } from '#/components/notes/note-window'
import {
  getCompany,
  getRecordEnrichment,
  getEntitySensitivity,
  getRecordArchive,
  getRecordTimeline,
  listRecordActions,
  listRecordDocuments,
  listRecordDuplicates,
  listOpenSuggestionTitles,
  listRecordNotes,
  listRegistry,
  listSpaces,
  updateRecord,
} from '#/lib/server-fns'

/**
 * A company's page: the head and readouts, then the details column —
 * the property grid, Waiting, Team, Associated deals, Spaces, Tasks — and
 * the tabbed view. `?tab=` deep-links a tab.
 */
export const Route = createFileRoute('/_app/companies_/$companyId')({
  validateSearch: recordSearch,
  loader: async ({ params }) => {
    const [
      companyData,
      spaces,
      registry,
      dealRegistry,
      timeline,
      documents,
      notes,
      waiting,
      sensitivity,
      archive,
      pluginActions,
      enrichment,
      duplicates,
    ] = await Promise.all([
      getCompany({ data: { id: params.companyId } }),
      listSpaces(),
      // Derived halves too: their rows read the resolver's value.
      listRegistry({ data: { kind: 'company', includeDerived: true } }),
      listRegistry({ data: { kind: 'deal' } }),
      getRecordTimeline({ data: { entityId: params.companyId } }),
      listRecordDocuments({ data: { entityId: params.companyId } }),
      listRecordNotes({ data: { entityId: params.companyId } }),
      listOpenSuggestionTitles({ data: { entityId: params.companyId } }),
      getEntitySensitivity({ data: { entityId: params.companyId } }),
      getRecordArchive({ data: { id: params.companyId } }),
      listRecordActions({ data: { kind: 'company' } }),
      getRecordEnrichment({
        data: { entityId: params.companyId, kind: 'company' },
      }),
      listRecordDuplicates({ data: { entityId: params.companyId } }),
    ])
    // Merged-away records redirect to their survivor — stale URLs keep working.
    if (companyData.mergedIntoId) {
      throw redirect({
        to: '/companies/$companyId',
        params: { companyId: companyData.mergedIntoId },
      })
    }
    return {
      company: companyData,
      allSpaces: spaces,
      registry,
      dealRegistry,
      timeline,
      documents,
      notes,
      waiting,
      sensitivity,
      archive,
      pluginActions,
      enrichment,
      duplicates,
    }
  },
  pendingComponent: () => <RecordHeadPending kind="Company" />,
  notFoundComponent: () => (
    <RecordGone kind="Company" listTo="/companies" listLabel="Open Companies" />
  ),
  errorComponent: ({ error }) => (
    <RecordLoadFailed kind="Company" error={error} />
  ),
  component: CompanyRecordPage,
})

function CompanyRecordPage() {
  const {
    company,
    allSpaces,
    registry,
    dealRegistry,
    timeline,
    documents,
    notes,
    waiting,
    sensitivity,
    archive,
    pluginActions,
    enrichment,
    duplicates,
  } = Route.useLoaderData()
  const stageDef = dealRegistry.find((d) => d.slug === 'stage')
  const router = useRouter()
  const go = Route.useNavigate()
  const search = Route.useSearch()
  const [renaming, setRenaming] = useState(false)

  // Both sides of each relationship come from the one resolver.
  const team = relationRows(company.relations, 'team', true)
  const deals = relationRows(company.relations, 'associated_deals', true)
  const teamEdit = useRelationEdit({
    recordId: company.id,
    slug: 'team',
    name: 'Team',
  })
  // A deal is added to a company by making it here, as the rail does.
  const newDeal = (trigger: ReactElement) => (
    <CreateDealDialog
      registry={dealRegistry}
      presetCompany={{ id: company.id, name: company.name }}
      trigger={trigger}
    />
  )
  const relationTabs = useRelationTabs({
    record: { id: company.id, name: company.name },
    defs: registry,
    halves: company.relations,
    add: { associated_deals: newDeal },
  })
  const [tab, changeTab] = useRecordTab(
    linkedRecordTab(search),
    relationTabs.map((t) => t.id),
    (next) =>
      void go({ search: { tab: next }, replace: true, resetScroll: false }),
  )
  const values = withDerived(company.values, company.relations)
  const rail = recordRailDefs('company', registry)
  const longText = useLongTextPick(() => changeTab('overview'))
  async function saveValue(slug: string, v: unknown) {
    await updateRecord({ data: { id: company.id, patch: { [slug]: v } } })
    void router.invalidate()
  }
  const searchPeople = useMemo(
    () =>
      pickSearch(
        company.id,
        { kind: 'person' },
        team.map((p) => p.id),
      ),
    [company.id, team],
  )

  const composeHere = useComposeHere('interactions')
  usePageActions(
    [
      { id: 'log', label: 'Log interaction', key: 'L', run: runBinding('L') },
      emailRecordAction(company.name, () => composeHere()),
      { id: 'note', label: 'New note', key: 'N', run: runBinding('N') },
      { id: 'task', label: 'New task', key: 'T', run: runBinding('T') },
      fileInSpaceAction({
        id: company.id,
        name: company.name,
        filedIds: company.spaces.map((s) => s.id),
      }),
    ],
    company.name,
  )
  useTaskSubject({ id: company.id, name: company.name, kind: 'company' })

  const readoutSplit = splitReadouts([
    {
      label: 'Last contact',
      value: readoutDay(company.readouts.lastContact, company.readouts.today),
    },
    {
      label: 'Next meeting',
      value: readoutDay(company.readouts.nextMeeting, company.readouts.today),
      meetingId: company.readouts.nextMeetingId,
    },
    {
      label: 'Moving, 30 days',
      value: company.readouts.moving30,
    },
    {
      label: 'Ownership',
      value: !company.readouts.ownership
        ? null
        : company.readouts.ownership.kind === 'implied'
          ? `~${fmtPct(company.readouts.ownership.pct)}`
          : fmtPct(company.readouts.ownership.pct),
    },
  ])

  return (
    <ListPage from="xl">
      <RecordHeader
        stamp={recordStamp('Company', sensitivity, archive)}
        archived={archive !== null}
        {...(renaming
          ? {
              nameField: (
                <RecordRenameField
                  id={company.id}
                  name={company.name}
                  kind="company"
                  onDone={() => setRenaming(false)}
                />
              ),
            }
          : {})}
        actions={
          <RecordHeadActions
            record={{ id: company.id, name: company.name, kind: 'company' }}
            archived={archive !== null}
            enrich={enrichment}
            sensitivity={sensitivity}
            template="company"
            pluginActions={pluginActions}
            more={[renameEntry(() => setRenaming(true))]}
          />
        }
        mark={
          <RecordPicture
            entityId={company.id}
            picture={company.picture}
            size={16}
            fallback={<DitherMark size={16} />}
          />
        }
        name={company.name}
      />

      <RecordNotices
        recordId={company.id}
        archive={archive}
        duplicates={duplicates}
        parked={enrichment.parked}
      />

      <RecordBody
        groups
        details={
          <>
            <AiCellsProvider entityIds={[company.id]} registry={registry}>
              <PropertyGrid>
                <PropertyFold
                  after={<RailReadout readout={readoutSplit.rail} />}
                  defs={rail}
                  away={isLongText}
                  onPickAway={longText.pick}
                  valueOf={(def) => values[def.slug]}
                  render={(def) => (
                    <RailField
                      key={def.slug}
                      entityId={company.id}
                      def={def}
                      attr={def}
                      objectLabel={'company'}
                      objectPlural="Companies"
                      fillFrom="company"
                      whereFrom={enrichment.whereFrom[def.slug]}
                      onAttributeSaved={() => router.invalidate()}
                      value={values[def.slug] ?? null}
                      refNames={company.refNames}
                      onSave={async (v) => {
                        const result = await updateRecord({
                          data: { id: company.id, patch: { [def.slug]: v } },
                        })
                        // A domain another company holds was refused; say so.
                        const collision = collisionToast(result, 'company')
                        if (collision)
                          toast(collision.title, {
                            description: collision.description,
                          })
                        void router.invalidate()
                      }}
                    />
                  )}
                  create={(opener) => (
                    <AttributeCreateDialog
                      objectKind="company"
                      onCreated={() => router.invalidate()}
                      {...opener}
                    />
                  )}
                />
              </PropertyGrid>
            </AiCellsProvider>

            <RelationSection
              label="Team"
              rows={team}
              tab={relationTabOf(relationTabs, 'team')}
              mark={(p) => <InitialsMark name={p.name} outline />}
              lane={(p) =>
                p.id in company.teamRoles ? (
                  <span className="truncate label-caps text-graphite">
                    {company.teamRoles[p.id]}
                  </span>
                ) : null
              }
              add={(trigger) => (
                <PickPopover
                  trigger={trigger}
                  placeholder="Add a person…"
                  eager
                  search={searchPeople}
                  onPick={(hit) => teamEdit.link(hit.id)}
                />
              )}
              onRemove={teamEdit.unlink}
            />

            <RelationSection
              label="Associated deals"
              rows={deals}
              tab={relationTabOf(relationTabs, 'associated_deals')}
              lane={(d) => {
                const stage = company.dealStages[d.id]
                return stage && stageDef ? (
                  <OptionChip def={stageDef} id={stage} className="shrink-0" />
                ) : null
              }}
              add={newDeal}
            />

            <RelationSections
              recordId={company.id}
              defs={registry}
              halves={company.relations}
              skip={OWN_SECTIONS.company}
              tabs={relationTabs}
            />

            <RecordSpacesSection
              entityId={company.id}
              spaces={company.spaces}
              allSpaces={allSpaces}
              fitsNowhere={company.fitsNowhere}
            />

            <WaitingRail entityId={company.id} waiting={waiting} />
          </>
        }
      >
        <RecordTabs
          label={company.name}
          recordId={company.id}
          tab={tab}
          onTabChange={changeTab}
          counts={recordTabCounts({ notes, timeline, documents })}
          relations={relationTabs}
          panels={{
            overview: (
              <RecordOverview
                record={{ id: company.id, name: company.name, kind: 'company' }}
                lead={
                  <LongTextParagraphs
                    defs={registry}
                    valueOf={(def) => values[def.slug]}
                    opened={longText.opened}
                    onSave={saveValue}
                  />
                }
                readouts={readoutSplit.strip}
                timeline={timeline}
                documents={documents}
                onTab={changeTab}
                logInteraction={(trigger) => (
                  <LogInteractionDialog
                    seed={{
                      id: company.id,
                      name: company.name,
                      kind: 'company',
                    }}
                    trigger={trigger}
                  />
                )}
              />
            ),
            notes: (
              <RecordNotes
                notes={notes}
                about={{
                  entityId: company.id,
                  label: company.name,
                  kind: 'company',
                }}
              />
            ),
            interactions: (
              <RecordInteractions
                items={timeline}
                record={{ id: company.id, name: company.name }}
                logInteraction={(trigger) => (
                  <LogInteractionDialog
                    seed={{
                      id: company.id,
                      name: company.name,
                      kind: 'company',
                    }}
                    trigger={trigger}
                  />
                )}
              />
            ),
            files: (
              <RecordFiles
                entityId={company.id}
                recordName={company.name}
                documents={documents}
              />
            ),
            history: <RecordHistory items={timeline} registry={registry} />,
          }}
        />
      </RecordBody>
      <MeetingDialog
        id={openModalId(search, 'meeting')}
        onOpenChange={(open) => {
          if (!open)
            void go({
              search: { tab: tab },
              replace: true,
              resetScroll: false,
            })
        }}
        onOpenNote={(noteId) =>
          void go({
            search: { tab: tab, modal: 'note', id: noteId },
            replace: true,
            resetScroll: false,
          })
        }
        onChanged={() => void router.invalidate()}
      />
      <NoteModal />
    </ListPage>
  )
}
