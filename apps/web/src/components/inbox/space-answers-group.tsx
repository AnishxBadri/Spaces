import { Checkmark, icon } from '#/components/icons'
import { KindIcon } from '#/components/kind-icon'
import { SectionHead } from '#/components/ledger-section'
import { Button } from '#/components/ui/button'
import { heldDecisions } from '#/lib/held-decisions'
import { writeHeldGroup } from '#/lib/inbox/held'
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
 * A space-wide question's answers in Review (a re-check, or an import's
 * offer): a bone head with the space's path, what asked (`Re-check`, or the
 * import's file name) and the mono count, then each group under its label
 * with its two verbs (`Dismiss all` / `Accept all`, or `Keep all` / `Remove
 * all` for the removals), then one row per record. An import's head has one
 * group and no label: its verb line sits straight under the head. Every
 * verb is held behind the one 5-second Undo toast; a group's verbs hold
 * every row of it as one decision, so an Undo decides none of them.
 */

/** A group's verbs and toasts: filing into the space, or out of it. */
const GROUP_WORDS: Record<
  SpaceAnswerGroup['key'],
  {
    acceptAll: string
    dismissAll: string
    accepted: (who: string, space: string) => string
    dismissed: (who: string, space: string) => string
  }
> = {
  may_now_belong: {
    acceptAll: 'Accept all',
    dismissAll: 'Dismiss all',
    accepted: (who, space) => `${who} added to ${space}`,
    dismissed: (who, space) => `${who} dismissed from ${space}`,
  },
  may_no_longer_belong: {
    acceptAll: 'Remove all',
    dismissAll: 'Keep all',
    accepted: (who, space) => `${who} removed from ${space}`,
    dismissed: (who, space) => `${who} kept in ${space}`,
  },
  proposed: {
    acceptAll: 'Accept all',
    dismissAll: 'Dismiss all',
    accepted: (who, space) => `${who} added to ${space}`,
    dismissed: (who, space) => `${who} dismissed from ${space}`,
  },
}

/** A group the head already names: its verb line carries no label or count. */
const UNLABELLED: ReadonlySet<SpaceAnswerGroup['key']> = new Set(['proposed'])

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
  const words = GROUP_WORDS[group.key]
  return (
    <div className="flex min-h-10 items-center gap-3 border-b border-rule px-3 py-1.5">
      {UNLABELLED.has(group.key) ? null : (
        <>
          <h3 className="label-caps text-graphite">{group.label}</h3>
          <span className="tabular mono text-micro text-graphite">
            {String(group.entries.length)}
          </span>
        </>
      )}
      <span className="ml-auto flex items-center gap-2">
        <Button size="xs" variant="ghost" onClick={onDismissAll}>
          <icon.close className="size-4" />
          {words.dismissAll}
        </Button>
        <Button size="xs" onClick={onAcceptAll}>
          <icon.acceptAll className="size-4" />
          {words.acceptAll}
        </Button>
      </span>
    </div>
  )
}

export function SpaceAnswersGroup({ row }: { row: SpaceAnswersRow }) {
  const into = row.space.name

  function accept(group: SpaceAnswerGroup, entry: SpaceAnswerEntry) {
    heldDecisions.hold(entry.item.id, {
      decision: { verb: 'accept', id: entry.item.id },
      label: GROUP_WORDS[group.key].accepted(entry.record.name, into),
      commit: () => acceptSuggestion({ data: { id: entry.item.id } }),
    })
  }

  function dismiss(group: SpaceAnswerGroup, entry: SpaceAnswerEntry) {
    heldDecisions.hold(entry.item.id, {
      decision: { verb: 'dismiss', id: entry.item.id },
      label: GROUP_WORDS[group.key].dismissed(entry.record.name, into),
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
          ? GROUP_WORDS[group.key].accepted(n.toLocaleString('en-US'), into)
          : GROUP_WORDS[group.key].dismissed(n.toLocaleString('en-US'), into),
      commit: () =>
        writeHeldGroup({ verb: which, ids }, (data) =>
          decideSuggestionGroup({ data }),
        ),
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
                onAccept={() => accept(group, entry)}
                onDismiss={() => dismiss(group, entry)}
              />
            ))}
          </ul>
        </section>
      ))}
    </li>
  )
}
