import { Effect, Option, Schema } from 'effect'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { LanguageModel } from 'ai'
import { db } from '@spaces/db'
import { entity, space } from '@spaces/db/schema'
import { liveCriteria } from '@spaces/core/writes/standing/read'
import { JSON_SCHEMA_DRAFT } from '@spaces/core/ai/schema'
import type { JsonSchema } from '@spaces/core/ai/schema'
import { between, finite } from '@spaces/core/attributes/registry'
import { PICK_CONFIDENCE } from '@spaces/core/import/spaces'
import type {
  SpaceLabelCount,
  SpaceLabelPick,
} from '@spaces/core/import/spaces'
import { liveSpaceSql } from '#/lib/spaces/live'
import { completeProgram } from '#/lib/ai/complete'
import { ImportFailed } from './stage'

/**
 * The AI's picks for a `spaces` column's labels: one `classify` call over
 * the labels no space's name matched, with the map of the tree, answered
 * with a space or nothing for each label and a confidence.
 * - Labels are not records, so the call carries no record's sensitivity;
 *   a sensitive space, and everything under it, is left out of the map.
 * - Best effort: an unrouted lane, a refusal, a cap or a bad answer gives
 *   no picks and says nothing; the panel is whole without them.
 * - Only a pick at `PICK_CONFIDENCE` or above, naming a space on the map,
 *   comes back.
 */

/** One line of the tree's map: a space by its path, and its criteria's first line. */
type LabelMapSpace = {
  id: string
  path: string
  criteria: string | null
}

/** Labels beyond this many are not asked about. */
const LABELS_MAX = 500
const LABEL_CHARS = 80
const CRITERIA_CHARS = 200
const NONE = 'none'

/**
 * Every live space a model may be shown, by path: none archived above, none
 * merged away, none sensitive or under a sensitive space.
 */
const readLabelMap = () =>
  Effect.tryPromise({
    try: async (): Promise<Array<LabelMapSpace>> => {
      const rows = await db
        .select({
          id: space.entityId,
          path: space.path,
          name: entity.canonicalName,
          criteria: liveCriteria(space.entityId),
        })
        .from(space)
        .innerJoin(entity, eq(entity.id, space.entityId))
        .where(
          and(
            isNull(entity.mergedIntoId),
            liveSpaceSql,
            sql`not exists (
              select 1 from space up join entity ue on ue.id = up.entity_id
              where up.path @> ${space.path} and ue.sensitive
            )`,
          ),
        )
        .orderBy(asc(space.path))
      const nameAt = new Map(rows.map((r) => [r.path, r.name]))
      return rows.map((r) => {
        const segments = r.path.split('.')
        const names = segments.map(
          (_, i) => nameAt.get(segments.slice(0, i + 1).join('.')) ?? r.name,
        )
        return { id: r.id, path: names.join(' / '), criteria: r.criteria }
      })
    },
    catch: (cause) => new ImportFailed({ cause }),
  })

const firstLine = (text: string): string => {
  const line = text.trim().split('\n').at(0)?.trim() ?? ''
  return line.length <= CRITERIA_CHARS
    ? line
    : `${line.slice(0, CRITERIA_CHARS - 1)}…`
}

const clip = (label: string): string =>
  label.length <= LABEL_CHARS ? label : `${label.slice(0, LABEL_CHARS - 1)}…`

const INSTRUCTIONS = [
  'An old tool’s sector labels are being mapped onto the fund’s space tree. A space is a market, sector or theme the fund tracks; its criteria say what belongs in it.',
  `For each numbered label, answer with the id of the one space it means, or "${NONE}" when no space fits, and a confidence between 0 and 1. Spellings, abbreviations and synonyms of a space's name or criteria mean that space. Answer for every label.`,
].join('\n')

/** The map of the tree, one space a line. */
function mapLines(spaces: ReadonlyArray<LabelMapSpace>): string {
  return [
    'The space tree:',
    ...spaces.map((s) => {
      const head = `${s.id} — ${s.path}`
      const criteria = s.criteria === null ? '' : firstLine(s.criteria)
      return criteria === '' ? head : `${head} · ${criteria}`
    }),
  ].join('\n')
}

function outputSchema(ids: ReadonlyArray<string>, count: number): JsonSchema {
  return {
    $schema: JSON_SCHEMA_DRAFT,
    title: 'label spaces',
    type: 'object',
    properties: {
      labels: {
        type: 'array',
        description: 'One answer per numbered label.',
        items: {
          type: 'object',
          properties: {
            n: { type: 'integer', minimum: 1, maximum: count },
            spaceId: { type: 'string', enum: [...ids, NONE] },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
          },
          required: ['n', 'spaceId', 'confidence'],
          additionalProperties: false,
        },
      },
    },
    required: ['labels'],
    additionalProperties: false,
  }
}

/** The answer's shape, read leniently: numbers and ids are checked after. */
const answerSchema = Schema.decodeUnknownOption(
  Schema.Struct({
    labels: Schema.Array(
      Schema.Struct({
        n: Schema.Number,
        spaceId: Schema.String,
        confidence: Schema.Number.check(finite, between(0, 1)),
      }),
    ),
  }),
)

/**
 * The model's answer as picks by label key: confident, on the map, the
 * first answer for a label. Anything else is dropped.
 */
function readLabelPicks(
  output: unknown,
  asked: ReadonlyArray<Pick<SpaceLabelCount, 'key'>>,
  ids: ReadonlySet<string>,
): Record<string, SpaceLabelPick> {
  const answer = Option.getOrNull(answerSchema(output))
  if (answer === null) return {}
  const out: Record<string, SpaceLabelPick> = {}
  for (const a of answer.labels) {
    const label = Number.isInteger(a.n) ? asked.at(a.n - 1) : undefined
    if (a.n < 1 || label === undefined || Object.hasOwn(out, label.key))
      continue
    if (!ids.has(a.spaceId) || a.confidence < PICK_CONFIDENCE) continue
    out[label.key] = { spaceId: a.spaceId, confidence: a.confidence }
  }
  return out
}

export type LabelPicksInput = {
  /** The labels that matched nothing, as the panel lists them. */
  labels: ReadonlyArray<SpaceLabelCount>
  /** Who chose the target: `ai_usage.caller`. */
  userId: string
  /** The test seam: an injected model replaces the vault lookup. */
  model?: LanguageModel
}

const askProgram = Effect.fn('labelPicks.ask')(function* (
  input: LabelPicksInput,
) {
  const asked = input.labels.slice(0, LABELS_MAX)
  if (asked.length === 0) return {}
  const map = yield* readLabelMap()
  if (map.length === 0) return {}
  const shared = mapLines(map)
  const subject = [
    'Labels:',
    ...asked.map((l, i) => `${String(i + 1)}. ${clip(l.label)}`),
  ].join('\n')
  const done = yield* completeProgram(
    'classify',
    [],
    outputSchema(
      map.map((s) => s.id),
      asked.length,
    ),
    {
      caller: { type: 'user', id: input.userId },
      sensitivity: 'normal',
      instructions: INSTRUCTIONS,
      shared,
      subject,
      // Sized to what is sent, so nothing is cut: the labels and each
      // criteria line are capped above, and the map is the tree it shows.
      budgetChars: INSTRUCTIONS.length + shared.length + subject.length + 64,
      ...(input.model === undefined ? {} : { model: input.model }),
    },
  )
  if (done.output.kind !== 'object') return {}
  return readLabelPicks(
    done.output.object,
    asked,
    new Set(map.map((s) => s.id)),
  )
})

/**
 * The AI's confident picks by label key; empty whenever it cannot answer.
 * Never a failure: an unrouted lane is silent, anything else is logged.
 */
export const labelPicksProgram = (input: LabelPicksInput) =>
  askProgram(input).pipe(
    Effect.catch((failure) =>
      failure._tag === 'LaneNotRouted'
        ? Effect.succeed<Record<string, SpaceLabelPick>>({})
        : Effect.logWarning(`label picks skipped: ${failure.message}`).pipe(
            Effect.as<Record<string, SpaceLabelPick>>({}),
          ),
    ),
  )
