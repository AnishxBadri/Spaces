import { Checkmark, icon } from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { SectionHead } from '#/components/ledger-section'
import { Button } from '#/components/ui/button'
import { heldDecisions } from '#/lib/held-decisions'
import { decisionWords } from '#/lib/inbox/decision-words'
import { recordPath } from '#/lib/record-path'
import {
  acceptSuggestion,
  decideSuggestionGroup,
  rejectSuggestion,
} from '#/lib/server-fns'
import type {
  SpaceAnswerEntry,
  SpaceAnswerGroup,
  SpaceAnswersRow,
} from '#/lib/server-fns'

/**
 * A space-wide question's answers in Review (a re-check): a bone head with
 * the space's path, what asked and the mono count, then each group under
 * its label with `Dismiss all` and `Accept all`, then one row per record.
 * Every verb is held behind the one 5-second Undo toast; a group's verbs
 * hold every row of it as one decision.
 * - The groups are data, so a second group is one more entry in the row.
 */

/** The reason's first line, or null when the proposal gave none. */
export function reasonLine(rationale: string | null): string | null {
  const first = rationale?.split('\n').at(0)?.trim() ?? ''
  return first === '' ? null : first
}

/** The head: the space's path, what asked, the count. */
export function SpaceAnswersHead({ row }: { row: SpaceAnswersRow }) {
  const n = row.groups.reduce((sum, g) => sum + g.entries.length, 0)
  return (
    <SectionHead
      title={
        <a
          href={`/spaces/${row.space.id}`}
          title={row.space.path}
          className="focus-ring hover:underline"
        >
          {row.space.path}
        </a>
      }
      action={<span>{row.origin}</span>}
      count={String(n)}
    />
  )
}

/** One record: its kind, its name, the reason's first line, the two verbs. */
export function SpaceAnswerItem({
  entry,
  onAccept,
  onDismiss,
}: {
  entry: SpaceAnswerEntry
  onAccept: () => void
  onDismiss: () => void
}) {
  const words = decisionWords(entry.item)
  const href = recordPath(entry.record)
  const reason = reasonLine(entry.item.rationale)
  return (
    <li className="flex min-h-10 flex-col gap-2 border-b border-rule px-3 py-2 last:border-b-0 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <KindIcon of={{ kind: entry.record.kind }} />
          {href === null ? (
            <span className="min-w-0 truncate text-ui font-medium">
              {entry.record.name}
            </span>
          ) : (
            <a
              href={href}
              className="focus-ring min-w-0 truncate text-ui font-medium hover:underline"
            >
              {entry.record.name}
            </a>
          )}
        </div>
        {reason === null ? null : (
          <p className="truncate text-label text-graphite" title={reason}>
            {reason}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button size="xs" variant="ghost" onClick={onDismiss}>
          <icon.close className="size-4" />
          {words.reject}
        </Button>
        <Button size="xs" onClick={onAccept}>
          <Checkmark className="size-4" />
          {words.accept}
        </Button>
      </div>
    </li>
  )
}

/** A group's label, its count and its two verbs. */
function GroupLabel({
  group,
  onAcceptAll,
  onDismissAll,
}: {
  group: SpaceAnswerGroup
  onAcceptAll: () => void
  onDismissAll: () => void
}) {
  return (
    <div className="flex min-h-10 items-center gap-3 border-b border-rule px-3 py-1.5">
      <h3 className="label-caps text-graphite">{group.label}</h3>
      <span className="tabular mono text-micro text-graphite">
        {String(group.entries.length)}
      </span>
      <span className="ml-auto flex items-center gap-2">
        <Button size="xs" variant="ghost" onClick={onDismissAll}>
          <icon.close className="size-4" />
          Dismiss all
        </Button>
        <Button size="xs" onClick={onAcceptAll}>
          <icon.acceptAll className="size-4" />
          Accept all
        </Button>
      </span>
    </div>
  )
}

export function SpaceAnswersGroup({ row }: { row: SpaceAnswersRow }) {
  const into = row.space.name

  function accept(entry: SpaceAnswerEntry) {
    heldDecisions.hold(entry.item.id, {
      decision: { verb: 'accept', id: entry.item.id },
      label: `${entry.record.name} added to ${into}`,
      commit: () => acceptSuggestion({ data: { id: entry.item.id } }),
    })
  }

  function dismiss(entry: SpaceAnswerEntry) {
    heldDecisions.hold(entry.item.id, {
      decision: { verb: 'dismiss', id: entry.item.id },
      label: `${entry.record.name} dismissed from ${into}`,
      commit: () => rejectSuggestion({ data: { id: entry.item.id } }),
    })
  }

  function decideAll(group: SpaceAnswerGroup, verb: 'accept' | 'dismiss') {
    const ids = group.entries.map((e) => e.item.id)
    const n = ids.length
    const which = verb === 'accept' ? 'accept-group' : 'dismiss-group'
    heldDecisions.hold(`${which}:${row.id}:${group.key}`, {
      decision: { verb: which, ids },
      label:
        verb === 'accept'
          ? `${String(n)} added to ${into}`
          : `${String(n)} dismissed from ${into}`,
      commit: () => decideSuggestionGroup({ data: { verb: which, ids } }),
    })
  }

  return (
    <li className="flex flex-col border border-rule bg-paper">
      <SpaceAnswersHead row={row} />
      {row.groups.map((group) => (
        <section
          key={group.key}
          aria-label={group.label}
          className="flex flex-col"
        >
          <GroupLabel
            group={group}
            onAcceptAll={() => decideAll(group, 'accept')}
            onDismissAll={() => decideAll(group, 'dismiss')}
          />
          <ul className="flex flex-col">
            {group.entries.map((entry) => (
              <SpaceAnswerItem
                key={entry.item.id}
                entry={entry}
                onAccept={() => accept(entry)}
                onDismiss={() => dismiss(entry)}
              />
            ))}
          </ul>
        </section>
      ))}
    </li>
  )
}
