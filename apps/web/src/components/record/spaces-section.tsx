import { Link, useRouter } from '@tanstack/react-router'
import { useCallback, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { formatDay } from '@spaces/core/format'
import { useClock } from '#/components/clock'
import { PickPopover } from '#/components/record/details-add'
import { RailGroup, RailGroupRow } from '#/components/record/record-parts'
import { SpaceRailRow } from '#/components/record/space-rail-row'
import {
  SuggestSpacesRow,
  useSuggestSpaces,
} from '#/components/record/suggest-spaces'
import {
  WhereFromHead,
  WhereFromMark,
  WhereFromPopover,
} from '#/components/record/where-from'
import { AskMark } from '#/components/ui/ask-control'
import { Button } from '#/components/ui/button'
import { spacePathLabel } from '#/lib/file-in-space'
import { heldDecisions, useHeldDecisions } from '#/lib/held-decisions'
import {
  markPlacementWrong,
  pinPlacement,
  tagIntoSpace,
  untagFromSpace,
} from '#/lib/server-fns'
import type { FilingBy, RecordFiling } from '#/lib/spaces/filed-in'

/** How many spaces the popover offers for one search. */
const SHOWN = 8

/** A space the popover can offer: its path and how many companies it holds. */
type SpaceChoice = {
  id: string
  name: string
  parentId: string | null
  companies: number
}

/** The hold key of a verdict on one record's filing in one space. */
const placementHoldKey = (entityId: string, spaceId: string) =>
  `placement:${entityId}:${spaceId}`

/** The fold's quiet row: 32px, graphite, on the rail's rules. */
const FOLD_ROW =
  'focus-ring-inset flex h-8 w-full items-center border-b border-rule text-left text-label text-graphite transition-colors duration-150 ease-out-quart hover:text-foreground'

/**
 * A record's Spaces group in its rail: the spaces it is filed in, and a `+`
 * whose popover searches `Add to a space…` by path, each with its mono
 * company count, ending on `✦ Suggest spaces` while the classify lane is
 * routed. The same two server fns on every record kind.
 * - A row the app placed carries the where-from mark; its popover says what
 *   the placement was judged on and offers `Keep` and `Wrong`, each held
 *   behind the toast's `Undo`. A person's row has no mark, names who filed
 *   it on hover, and is untagged by its `×`.
 * - Adjacent rows fold under `n adjacent`, below the rest, and count nowhere.
 * - `fitsNowhere`: a company read and matched to no space says so where the
 *   rows would be, with `Suggest spaces` beside it.
 */
export function RecordSpacesSection({
  entityId,
  spaces,
  allSpaces,
  fitsNowhere = false,
}: {
  entityId: string
  spaces: ReadonlyArray<RecordFiling>
  allSpaces: ReadonlyArray<SpaceChoice>
  fitsNowhere?: boolean | undefined
}) {
  const router = useRouter()
  const suggest = useSuggestSpaces(entityId)
  const held = useHeldDecisions()
  const [adjacentOpen, setAdjacentOpen] = useState(false)
  const paths = useMemo(() => {
    const byId = new Map(allSpaces.map((s) => [s.id, s]))
    return new Map(allSpaces.map((s) => [s.id, spacePathLabel(s, byId)]))
  }, [allSpaces])
  const search = useCallback(
    (q: string) => {
      const term = q.toLowerCase()
      const filed = new Set(spaces.map((s) => s.id))
      return Promise.resolve(
        allSpaces
          .filter((s) => !filed.has(s.id))
          .map((s) => ({
            id: s.id,
            name: paths.get(s.id) ?? s.name,
            companies: s.companies,
          }))
          .filter((s) => s.name.toLowerCase().includes(term))
          .slice(0, SHOWN),
      )
    },
    [spaces, allSpaces, paths],
  )

  const heldVerb = (s: RecordFiling) =>
    held.get(placementHoldKey(entityId, s.id))?.verb
  // A `Wrong` waiting out its hold has already left the list.
  const shown = spaces.filter((s) => heldVerb(s) !== 'wrong-placement')
  const main = shown.filter((s) => s.strength !== 'adjacent')
  const adjacent = shown.filter((s) => s.strength === 'adjacent')

  const verdict = (s: RecordFiling, verb: 'keep' | 'wrong') => {
    const target = { entityId, spaceId: s.id }
    heldDecisions.hold(placementHoldKey(entityId, s.id), {
      decision: {
        verb: verb === 'keep' ? 'keep-placement' : 'wrong-placement',
        ...target,
      },
      label: `${verb === 'keep' ? 'Kept in' : 'Removed from'} ${s.name}`,
      commit: () =>
        verb === 'keep'
          ? pinPlacement({ data: target })
          : markPlacementWrong({ data: target }),
    })
  }

  const row = (s: RecordFiling) => {
    const filing = s.filing
    const keeping = heldVerb(s) === 'keep-placement'
    if (filing.by === 'app' && !keeping)
      return (
        <SpaceRailRow
          key={s.id}
          space={s}
          mark={
            <WhereFromMark label={s.name} words={placedWords(filing)}>
              <PlacedWhy
                filing={filing}
                spaceName={s.name}
                lineSpace={
                  filing.line === null
                    ? null
                    : (paths.get(filing.line.spaceId) ?? filing.line.spaceName)
                }
                onKeep={() => verdict(s, 'keep')}
                onWrong={() => verdict(s, 'wrong')}
              />
            </WhereFromMark>
          }
        />
      )
    if (filing.by === 'app') return <SpaceRailRow key={s.id} space={s} />
    return (
      <SpaceRailRow
        key={s.id}
        space={s}
        wrapName={(link) => (
          <WhereFromPopover trigger={link}>
            <FiledBy filing={filing} />
          </WhereFromPopover>
        )}
        onRemove={async () => {
          await untagFromSpace({ data: { entityId, spaceId: s.id } })
          void router.invalidate()
        }}
      />
    )
  }

  const rows: Array<ReactNode> = main.map(row)
  if (adjacent.length > 0) {
    if (adjacentOpen) rows.push(...adjacent.map(row))
    rows.push(
      // Last, so opening inserts rows before it and the focused button stays.
      <li key="adjacent-fold">
        <button
          type="button"
          aria-expanded={adjacentOpen}
          onClick={() => setAdjacentOpen(!adjacentOpen)}
          className={FOLD_ROW}
        >
          {adjacentOpen ? 'Fewer' : `${String(adjacent.length)} adjacent`}
        </button>
      </li>,
    )
  }
  const nowhere = shown.length === 0 && fitsNowhere
  if (nowhere)
    rows.push(
      <RailGroupRow key="nowhere">
        <span className="min-w-0 flex-1 truncate text-graphite">
          Fits no space yet
        </span>
        {suggest.routed ? (
          <span className="shrink-0">
            <SuggestSpacesRow
              running={suggest.running}
              onPress={() => void suggest.press()}
            />
          </span>
        ) : null}
      </RailGroupRow>,
    )

  return (
    <RailGroup
      label="Spaces"
      count={main.length}
      empty={rows.length === 0}
      add={(trigger) => (
        <PickPopover
          trigger={trigger}
          placeholder="Add to a space…"
          eager
          search={search}
          lane={(hit) => hit.companies}
          onPick={async (hit) => {
            await tagIntoSpace({ data: { entityId, spaceId: hit.id } })
            void router.invalidate()
          }}
          foot={
            suggest.routed
              ? (close) => (
                  <SuggestSpacesRow
                    running={suggest.running}
                    onPress={() => {
                      close()
                      void suggest.press()
                    }}
                  />
                )
              : undefined
          }
        />
      )}
    >
      {rows}
    </RailGroup>
  )
}

type Placed = Extract<FilingBy, { by: 'app' }>

/** The placement in one line, for the mark's accessible name. */
function placedWords(filing: Placed): string {
  return [
    filing.line?.text,
    filing.example === null ? undefined : `resembles ${filing.example.name}`,
    filing.passage === null ? undefined : passageName(filing.passage),
  ]
    .filter((w) => w !== undefined)
    .join(' · ')
}

function passageName(passage: NonNullable<Placed['passage']>): string {
  if (passage.kind !== 'attribute') return passage.name
  const words = passage.slug.replace(/_/g, ' ')
  return words.slice(0, 1).toUpperCase() + words.slice(1)
}

/** One labelled line of a placement's sheet: the label's lane, then the value. */
function WhyLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="w-20 shrink-0 text-label text-graphite">{label}</span>
      <span className="min-w-0 flex-1 truncate text-ui">{children}</span>
    </div>
  )
}

/**
 * Why the app placed a record: the criteria line with the space it is on,
 * the example it resembles, the passage it read, the day; then `Keep` and
 * `Wrong`.
 */
function PlacedWhy({
  filing,
  spaceName,
  lineSpace,
  onKeep,
  onWrong,
}: {
  filing: Placed
  spaceName: string
  /** The path of the space the criteria line is on. */
  lineSpace: string | null
  onKeep: () => void
  onWrong: () => void
}) {
  const { today } = useClock()
  const passage = filing.passage
  return (
    <div data-placement-why className="flex flex-col">
      <WhereFromHead lead={<AskMark />} day={formatDay(filing.at, today)}>
        {lineSpace === null ? spaceName : `Criteria · ${lineSpace}`}
      </WhereFromHead>
      {filing.line === null ? null : (
        <p className="px-3 pt-2.5 font-serif text-ui text-foreground">
          {filing.line.text}
        </p>
      )}
      {filing.example === null && passage === null ? null : (
        <div className="flex flex-col gap-1 px-3 pt-2.5">
          {filing.example === null ? null : (
            <WhyLine label="Resembles">
              <Link
                to="/companies/$companyId"
                params={{ companyId: filing.example.id }}
                className="focus-ring hover:underline"
              >
                {filing.example.name}
              </Link>
            </WhyLine>
          )}
          {passage === null ? null : (
            <WhyLine label="Passage">
              {passage.kind === 'file' ? (
                <Link
                  to="/files/$fileId"
                  params={{ fileId: passage.id }}
                  className="focus-ring hover:underline"
                >
                  {passage.name}
                </Link>
              ) : passage.kind === 'note' ? (
                <Link
                  to="/notes/$noteId"
                  params={{ noteId: passage.id }}
                  className="focus-ring hover:underline"
                >
                  {passage.name}
                </Link>
              ) : (
                passageName(passage)
              )}
            </WhyLine>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 px-3 py-2.5">
        <Button variant="outline" size="sm" onClick={onKeep}>
          Keep
        </Button>
        <Button variant="outline" size="sm" onClick={onWrong}>
          Wrong
        </Button>
      </div>
    </div>
  )
}

/** A person's filing: who filed or kept it, and the day. */
function FiledBy({ filing }: { filing: Extract<FilingBy, { by: 'person' }> }) {
  const { today } = useClock()
  return (
    <WhereFromHead day={formatDay(filing.at, today)}>
      {filing.name === null ? 'Filed' : `Filed by ${filing.name}`}
    </WhereFromHead>
  )
}
