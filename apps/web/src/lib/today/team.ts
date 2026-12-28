/**
 * The team's activity as Today prints it: one sentence per entry, the
 * actor first, no verb code — `Anika Rao filed Q3 board deck.pdf on
 * Exponent`. Pure, so the rail and its test read the same words.
 */

export type TeamEntry = {
  id: string
  verb: string
  at: string
  actorName: string
  /** Null when the reader may not read the subject, or it is gone. */
  subjectName: string | null
  subjectKind: string | null
  /** The entity the verb acted on, e.g. the space a record went into. */
  objectEntityName: string | null
  objectKind: string | null
  /** What the verb acted on when it is not a record: a file's name, a deleted note's title. */
  objectName: string | null
  /** A refile's direction: `unfiled` took the file off its subject. */
  action: string | null
}

/** A verb's past tense, its subject after it. */
const PHRASES: Record<string, string> = {
  'company.created': 'added',
  'person.created': 'added',
  'record.created': 'added',
  'note.created': 'wrote a note on',
  'note.filed': 'filed a note on',
  'mark.added': 'recorded a mark on',
  'investment.added': 'recorded a check in',
  'round.added': 'recorded a round for',
  'holding.created': 'opened a holding in',
  'space.created': 'made the space',
  'space.moved': 'moved',
  'space.archived': 'archived',
  'space.restored': 'restored',
  'space.criteria_changed': 'changed the criteria of',
  'note.unfiled': 'unfiled a note from',
  'note.kind_changed': 'changed the kind of',
  'note.visibility_changed': 'changed who reads',
  'document.kind_changed': 'changed the kind of',
  'document.reclassified': 'reclassified',
  'entity.merged': 'merged',
  'entity.enriched': 'enriched',
  'interaction.call': 'logged a call with',
  'term.created': 'defined',
}

/** `filed Q3 board deck.pdf on Exponent`: what the actor did, to what. */
function phraseOf(e: TeamEntry): string {
  const subject =
    e.subjectName ??
    (e.subjectKind === 'note'
      ? 'a note'
      : e.subjectKind === 'document'
        ? 'a file'
        : 'a record')
  if (e.verb === 'space.tagged')
    return `added ${subject} to ${e.objectEntityName ?? 'a space'}`
  if (e.verb === 'space.untagged')
    return `took ${subject} out of ${e.objectEntityName ?? 'a space'}`
  // A note filed under nothing is its own line's subject.
  if (e.verb === 'note.created' && e.subjectKind === 'note')
    return `wrote ${subject}`
  const file = e.objectName ?? e.objectEntityName ?? 'a file'
  // Filed to no record or to several, the file is its own line's subject.
  if (e.verb === 'document.filed' && e.subjectKind === 'document')
    return `added ${file}`
  // The deal is the object; its company is the subject.
  if (e.verb === 'deal.created')
    return e.objectEntityName === null
      ? `opened a deal on ${subject}`
      : `opened the deal ${e.objectEntityName} on ${subject}`
  // The subject is the mandate's own memo, whose title is "Mandate".
  if (e.verb === 'mandate.created') return 'wrote the mandate'
  // A dedupe's arrival is written on the file's own stream.
  if (e.verb === 'document.arrived') return `received ${subject} again`
  if (e.verb === 'document.refiled' && e.action === 'unfiled')
    return `took ${file} off ${subject}`
  if (e.verb === 'document.filed' || e.verb === 'document.refiled')
    return `filed ${file} under ${subject}`
  // The record stays; only the file went.
  if (e.verb === 'document.deleted')
    return `deleted ${e.objectName ?? 'a file'} from ${subject}`
  if (e.verb === 'note.deleted')
    return `deleted ${e.objectName ?? 'a note'} from ${subject}`
  if (Object.hasOwn(PHRASES, e.verb)) return `${PHRASES[e.verb]} ${subject}`
  // An unnamed verb reads as its words: `space.moved` → `moved Fintech`.
  const action = e.verb.split('.').at(-1) ?? e.verb
  return `${action.replace(/_/g, ' ')} ${subject}`
}

/** The whole line after the time lane. */
export function teamLine(e: TeamEntry): string {
  return `${e.actorName} ${phraseOf(e)}`
}
