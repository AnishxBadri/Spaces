import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { db } from '@spaces/db'
import { document, note } from '@spaces/db/schema'
import { canRead } from '../../read-policy'
import { documentWidenedSql, noteWidenedSql } from '../read/can-read-sql'
import { ContextEntityNotFound, ContextQueryFailed } from '../../context/errors'
import type { ContextLeak } from '../../context/errors'
import { SimilarLane } from '../../context/similar-lane'
import type { ContextKind } from '../../context/types'
import { assembleProgram } from './assemble'
import type { ContextAudience } from './assemble'
import { resolveRefsProgram } from './names'

/**
 * A record's context as one program, behind `get_context`: assemble the
 * record for the requesting user, then label every item's ref for a person
 * to read. The
 * clock and the budget are arguments — the caller stamps them at its
 * boundary — so this stays as deterministic as the assembler is.
 * Declares the `SimilarLane` service rather than importing the embedding
 * substrate: `similarAvailable` is the lane's `pinned()`.
 */

export type RecordContextItem = {
  ref: string
  kind: ContextKind
  text: string
  at: string | null
  /** Human citation — `resolveRefsProgram` over `cite`. */
  cite: string
  /** `asOf − at`, for `formatSince`; null for a timeless fact. */
  sinceMs: number | null
  /** From the judgment-memory lane: another company's, not this one's. */
  similar: boolean
  /** The company a `similar` item's judgment was about; absent otherwise. */
  otherCompany?: { id: string; name: string }
}

export type RecordContext = {
  seed: { id: string; kind: string; name: string }
  items: Array<RecordContextItem>
  usedChars: number
  /** Something assembled is sensitive — `AssembleResult.sensitive`. */
  sensitive: boolean
  /** Every entity the context is about, for an egress gate. */
  reveals: ReadonlyArray<string>
  /**
   * Whether the judgment-memory mode can say anything: an embedding model is
   * pinned. The readout shows its toggle only when this is true.
   */
  similarAvailable: boolean
}

export type RecordContextInput = {
  entityId: string
  user: { id: string }
  /** `AssembleOptions.audience`: whose memory the context may read. */
  audience: ContextAudience
  /** ISO 8601 — the only clock. */
  asOf: string
  budgetChars: number
  /**
   * The judgment-memory mode — `AssembleOptions.similar`, which runs only for
   * a deal or a company. Asked for with no embedding model pinned, it is off:
   * no lane statement runs and the context is the one without it.
   */
  similar?: boolean | undefined
  /**
   * Task text — `AssembleOptions.taskText`, the lexical lane. The MCP
   * `get_context` tool passes its `task`.
   */
  taskText?: string | undefined
  /** A space id to ask from — `AssembleOptions.space`. */
  space?: string | undefined
  /** `AssembleOptions.excludeSensitive`: set by an AI caller on a non-local route. */
  excludeSensitive?: boolean | undefined
}

/** The budget `get_context` takes when it is given none. */
export const DEFAULT_BUDGET_CHARS = 8000

export const recordContextProgram = Effect.fn('recordContextProgram')(
  function* (
    input: RecordContextInput,
  ): Effect.fn.Return<
    RecordContext,
    ContextQueryFailed | ContextEntityNotFound | ContextLeak,
    SimilarLane
  > {
    // A private note or document is its author's: asked for as the seed by
    // anyone else, it does not exist — not even its title leaves as the
    // seed's name. The assembler filters what it reaches over a link; this
    // is the one door it does not walk through (a token asks by id).
    const gates = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          db
            .select({
              visibility: note.visibility,
              authorId: note.authorId,
              widened: noteWidenedSql(input.user.id),
            })
            .from(note)
            .where(eq(note.entityId, input.entityId)),
          db
            .select({
              visibility: document.visibility,
              authorId: document.authorId,
              widened: documentWidenedSql(input.user.id),
            })
            .from(document)
            .where(eq(document.entityId, input.entityId)),
        ]),
      catch: (cause) => new ContextQueryFailed({ cause }),
    })
    if (gates.flat().some((row) => !canRead(input.user, row)))
      return yield* new ContextEntityNotFound({
        id: input.entityId,
        message: 'Record not found',
      })
    // A pin that cannot be read reads as none: the toggle hides and the mode
    // stays off rather than failing the whole context.
    const lane = yield* SimilarLane
    const similarAvailable = yield* lane
      .pinned()
      .pipe(Effect.orElseSucceed(() => false))
    const result = yield* assembleProgram(
      { entityId: input.entityId },
      {
        user: input.user,
        audience: input.audience,
        asOf: input.asOf,
        budgetChars: input.budgetChars,
        similar: input.similar === true && similarAvailable,
        taskText: input.taskText,
        excludeSensitive: input.excludeSensitive,
        space: input.space,
      },
    )
    const resolved = yield* resolveRefsProgram(result.items.map((i) => i.ref))
    const asOfMs = Date.parse(input.asOf)
    return {
      seed: result.seed,
      usedChars: result.usedChars,
      sensitive: result.sensitive,
      reveals: result.reveals,
      similarAvailable,
      items: result.items.map((i, n) => {
        const atMs = i.at === null ? Number.NaN : Date.parse(i.at)
        return {
          ref: i.ref,
          kind: i.kind,
          text: i.text,
          at: i.at,
          cite: resolved[n].label,
          sinceMs: Number.isNaN(atMs) ? null : Math.max(0, asOfMs - atMs),
          similar: i.hop === 'similar',
          ...(i.otherCompany === undefined
            ? {}
            : { otherCompany: i.otherCompany }),
        }
      }),
    }
  },
)
