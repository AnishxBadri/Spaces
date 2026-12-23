import { splitReadouts } from '#/lib/records/overview'
import { pickSearch } from '#/lib/records/pick-search'
import { readoutDay } from '#/lib/records/readout-format'
import {
  createFileRoute,
  Link,
  redirect,
  useRouter,
} from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { AttributeCreateDialog } from '#/components/attributes/attribute-create-dialog'
import { RailField } from '#/components/attributes/rail-field'
import { AiCellsProvider } from '#/components/attributes/ai-cell'
import {
  DitherMark,
  InitialsMark,
  PropertyGrid,
  RailGroup,
  RailGroupRow,
  RecordBody,
  RecordGone,
  RecordHeadPending,
  RecordLoadFailed,
  RecordHeader,
  RailReadout,
} from '#/components/record/record-parts'
import { ListPage } from '#/components/page-header'
import { RecordHeadActions } from '#/components/record/record-heads'
import { RecordNotices } from '#/components/record/record-notices'
import { recordStamp } from '#/components/record/record-archive'
import { PickPopover } from '#/components/record/details-add'
import {
  LongTextParagraphs,
  useLongTextPick,
} from '#/components/record/long-text'
import {
  RecordRenameField,
  personRenameEntries,
} from '#/components/record/rename-field'
import { RenamePersonDialog } from '#/components/record/rename-person'
import {
  OWN_SECTIONS,
  isLongText,
  recordRailDefs,
} from '#/lib/records/rail-defs'
import {
  RelationSection,
  RelationSections,
  relationRows,
  useRelationEdit,
  withDerived,
} from '#/components/record/relation-section'
import { PropertyFold } from '#/components/record/property-fold'
import { RecordSpacesSection } from '#/components/record/spaces-section'
import { RecordTabs, useRecordTab } from '#/components/record/record-tabs'
import { useRelationTabs } from '#/components/record/relation-tab'
import { relationTabOf } from '#/lib/records/relation-tabs'
import { RecordOverview } from '#/components/record/record-overview'
import { RecordPicture } from '#/components/record/record-picture'
import { LogInteractionDialog } from '#/components/log-interaction-dialog'
import { RecordNotes } from '#/components/record/record-notes'
import { RecordFiles } from '#/components/record-files'
import { RecordHistory, RecordInteractions } from '#/components/record-timeline'
import { WaitingRail } from '#/components/record/waiting-rail'
import { recordPath } from '#/lib/record-path'
import { collisionToast } from '#/lib/attributes/collision-toast'
import { jsonString } from '@spaces/core/json'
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
  getEntitySensitivity,
  getRecordArchive,
  getPerson,
  getRecordEnrichment,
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
 * A person's page: the head and readouts, then the details column —
 * the property grid, Companies with the role, Deals, Waiting, Spaces, Tasks
 * — and the tabbed view. `?tab=` deep-links a tab.
 */
export const Route = createFileRoute('/_app/people_/$personId')({
  validateSearch: recordSearch,
  loader: async ({ params }) => {
    const [
      personData,
      spaces,
      registry,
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
      getPerson({ data: { id: params.personId } }),
      listSpaces(),
      // Derived halves too: their rows read the resolver's value.
      listRegistry({ data: { kind: 'person', includeDerived: true } }),
      getRecordTimeline({ data: { entityId: params.personId } }),
      listRecordDocuments({ data: { entityId: params.personId } }),
      listRecordNotes({ data: { entityId: params.personId } }),
      listOpenSuggestionTitles({ data: { entityId: params.personId } }),
      getEntitySensitivity({ data: { entityId: params.personId } }),
      getRecordArchive({ data: { id: params.personId } }),
      listRecordActions({ data: { kind: 'person' } }),
      getRecordEnrichment({
        data: { entityId: params.personId, kind: 'person' },
      }),
      listRecordDuplicates({ data: { entityId: params.personId } }),
    ])
    if (personData.mergedIntoId) {
      throw redirect({
        to: '/people/$personId',
        params: { personId: personData.mergedIntoId },
      })
    }
    return {
      person: personData,
      allSpaces: spaces,
      registry,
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
  pendingComponent: () => <RecordHeadPending kind="Person" />,
  notFoundComponent: () => (
    <RecordGone kind="Person" listTo="/people" listLabel="Open People" />
  ),
  errorComponent: ({ error }) => (
    <RecordLoadFailed kind="Person" error={error} />
  ),
  component: PersonRecordPage,
})

function PersonRecordPage() {
  const {
    person,
    allSpaces,
    registry,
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
  const router = useRouter()
  const go = Route.useNavigate()
  const search = Route.useSearch()
  const relationTabs = useRelationTabs({
    record: { id: person.id, name: person.name },
    defs: registry,
    halves: person.relations,
  })
  const [tab, changeTab] = useRecordTab(
    linkedRecordTab(search),
    relationTabs.map((t) => t.id),
    (next) =>
      void go({ search: { tab: next }, replace: true, resetScroll: false }),
  )

  const role = jsonString(person.values.job_title)
  // Both sides of each relationship come from the one resolver.
  const companies = relationRows(person.relations, 'companies', false)
  const deals = relationRows(person.relations, 'deals', true)
  const companiesEdit = useRelationEdit({
    recordId: person.id,
    slug: 'companies',
    name: 'Companies',
  })
  const dealsEdit = useRelationEdit({
    recordId: person.id,
    slug: 'deals',
    name: 'Deals',
  })
  const values = withDerived(person.values, person.relations)
  // Beside the name: `role · company`.
  const nameMeta = [role, companies.at(0)?.name]
    .filter((part) => part !== null && part !== undefined && part !== '')
    .join(' · ')
  const rail = recordRailDefs('person', registry)
  const longText = useLongTextPick(() => changeTab('overview'))
  const [renaming, setRenaming] = useState(false)
  const [editingParts, setEditingParts] = useState(false)
  const searchCompanies = useMemo(
    () =>
      pickSearch(
        person.id,
        { kind: 'company' },
        companies.map((c) => c.id),
      ),
    [person.id, companies],
  )
  const searchDeals = useMemo(
    () =>
      pickSearch(
        person.id,
        { kind: 'deal' },
        deals.map((d) => d.id),
      ),
    [person.id, deals],
  )

  /** Write one of this person's values; for a derived relationship half,
   *  `setValues` puts the write on its owner. */
  async function saveValue(slug: string, value: unknown) {
    await updateRecord({ data: { id: person.id, patch: { [slug]: value } } })
    void router.invalidate()
  }

  const composeHere = useComposeHere('interactions')
  usePageActions(
    [
      { id: 'log', label: 'Log interaction', key: 'L', run: runBinding('L') },
      emailRecordAction(person.name, () => composeHere()),
      { id: 'note', label: 'New note', key: 'N', run: runBinding('N') },
      { id: 'task', label: 'New task', key: 'T', run: runBinding('T') },
      fileInSpaceAction({
        id: person.id,
        name: person.name,
        filedIds: person.spaces.map((s) => s.id),
      }),
    ],
    person.name,
  )
  useTaskSubject({ id: person.id, name: person.name, kind: 'person' })

  const readoutSplit = splitReadouts([
    {
      label: 'Last contact',
      value: readoutDay(person.readouts.lastContact, person.readouts.today),
    },
    {
      label: 'Last email',
      value: readoutDay(person.readouts.lastEmail, person.readouts.today),
    },
    {
      label: 'Next meeting',
      value: readoutDay(person.readouts.nextMeeting, person.readouts.today),
      meetingId: person.readouts.nextMeetingId,
    },
    {
      label: 'First contact',
      value: readoutDay(person.readouts.firstContact, person.readouts.today),
    },
  ])

  return (
    <ListPage from="xl">
      <RecordHeader
        stamp={recordStamp('Person', sensitivity, archive)}
        archived={archive !== null}
        {...(renaming
          ? {
              nameField: (
                <RecordRenameField
                  id={person.id}
                  name={person.name}
                  kind="person"
                  onDone={() => setRenaming(false)}
                />
              ),
            }
          : {})}
        actions={
          <RecordHeadActions
            record={{ id: person.id, name: person.name, kind: 'person' }}
            archived={archive !== null}
            enrich={enrichment}
            sensitivity={sensitivity}
            template="person"
            pluginActions={pluginActions}
            more={personRenameEntries(
              () => setRenaming(true),
              () => setEditingParts(true),
            )}
          />
        }
        mark={
          <RecordPicture
            entityId={person.id}
            picture={person.picture}
            size={16}
            fallback={<InitialsMark name={person.name} size="xs" />}
          />
        }
        name={person.name}
        suffix={nameMeta === '' ? undefined : { role: nameMeta }}
      />

      <RecordNotices
        recordId={person.id}
        archive={archive}
        duplicates={duplicates}
        parked={enrichment.parked}
      />

      <RecordBody
        groups
        details={
          <>
            <AiCellsProvider entityIds={[person.id]} registry={registry}>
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
                      entityId={person.id}
                      def={def}
                      attr={def}
                      objectLabel={'person'}
                      objectPlural="People"
                      fillFrom="person"
                      whereFrom={enrichment.whereFrom[def.slug]}
                      onAttributeSaved={() => router.invalidate()}
                      value={values[def.slug] ?? null}
                      refNames={person.refNames}
                      onSave={async (v) => {
                        const result = await updateRecord({
                          data: { id: person.id, patch: { [def.slug]: v } },
                        })
                        // An email another person holds was refused; say so.
                        const collision = collisionToast(result, 'person')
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
                      objectKind="person"
                      onCreated={() => router.invalidate()}
                      {...opener}
                    />
                  )}
                />
              </PropertyGrid>
            </AiCellsProvider>

            {/* The person's `companies` value, the role on the first. */}
            <RelationSection
              label="Companies"
              rows={companies}
              tab={relationTabOf(relationTabs, 'companies')}
              mark={() => <DitherMark size={14} />}
              lane={(_, i) =>
                i === 0 && role ? (
                  <span className="truncate mono text-micro text-graphite">
                    {role}
                  </span>
                ) : null
              }
              add={(trigger) => (
                <PickPopover
                  trigger={trigger}
                  placeholder="Add a company…"
                  eager
                  search={searchCompanies}
                  onPick={(hit) => companiesEdit.link(hit.id)}
                />
              )}
              onRemove={companiesEdit.unlink}
            />

            <RelationSection
              label="Deals"
              rows={deals}
              tab={relationTabOf(relationTabs, 'deals')}
              add={(trigger) => (
                <PickPopover
                  trigger={trigger}
                  placeholder="Add to a deal…"
                  eager
                  search={searchDeals}
                  onPick={(hit) => dealsEdit.link(hit.id)}
                />
              )}
              onRemove={dealsEdit.unlink}
            />

            <RelationSections
              recordId={person.id}
              defs={registry}
              halves={person.relations}
              skip={OWN_SECTIONS.person}
              tabs={relationTabs}
            />

            {/* Inbound record-references outside any relationship, one
                section per attribute — heading and grouping are both data. */}
            {person.referencedBy.map((group) => (
              <RailGroup
                key={`${group.label}:${group.attrSlug}`}
                label={group.label}
                count={`${group.items.length} via ${group.via.toLowerCase()}`}
              >
                {group.items.map((item) => {
                  const href = recordPath({
                    kind: item.kind,
                    id: item.id,
                    objectSlug: item.objectSlug,
                  })
                  return (
                    <RailGroupRow key={item.id}>
                      {href ? (
                        <Link
                          to={href}
                          className="focus-ring min-w-0 flex-1 truncate hover:underline"
                        >
                          {item.name}
                        </Link>
                      ) : (
                        <span className="min-w-0 flex-1 truncate text-graphite">
                          {item.name}
                        </span>
                      )}
                    </RailGroupRow>
                  )
                })}
              </RailGroup>
            ))}

            <RecordSpacesSection
              entityId={person.id}
              spaces={person.spaces}
              allSpaces={allSpaces}
            />

            <WaitingRail entityId={person.id} waiting={waiting} />
          </>
        }
      >
        <RecordTabs
          label={person.name}
          recordId={person.id}
          tab={tab}
          onTabChange={changeTab}
          counts={recordTabCounts({ notes, timeline, documents })}
          relations={relationTabs}
          panels={{
            overview: (
              <RecordOverview
                record={{ id: person.id, name: person.name, kind: 'person' }}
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
                    seed={{ id: person.id, name: person.name, kind: 'person' }}
                    trigger={trigger}
                  />
                )}
              />
            ),
            notes: (
              <RecordNotes
                notes={notes}
                about={{
                  entityId: person.id,
                  label: person.name,
                  kind: 'person',
                }}
              />
            ),
            interactions: (
              <RecordInteractions
                items={timeline}
                record={{ id: person.id, name: person.name }}
                logInteraction={(trigger) => (
                  <LogInteractionDialog
                    seed={{ id: person.id, name: person.name, kind: 'person' }}
                    trigger={trigger}
                  />
                )}
              />
            ),
            files: (
              <RecordFiles
                entityId={person.id}
                recordName={person.name}
                documents={documents}
              />
            ),
            history: <RecordHistory items={timeline} registry={registry} />,
          }}
        />
      </RecordBody>
      <RenamePersonDialog
        open={editingParts}
        onOpenChange={setEditingParts}
        first={jsonString(person.values.first_name) ?? ''}
        last={jsonString(person.values.last_name) ?? ''}
        onSave={async (name) => {
          await updateRecord({ data: { id: person.id, patch: name } })
          void router.invalidate()
        }}
      />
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
