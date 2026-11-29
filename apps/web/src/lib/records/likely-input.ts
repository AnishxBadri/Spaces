import { Schema } from 'effect'
import { uuidString } from '@spaces/core/attributes/registry'

/**
 * What a rail picker asks for before a word is typed: the record it adds to,
 * the target (a core `kind`, or a custom object's `objectId`; neither means
 * any record of an object) and the ids the relationship already holds.
 * Imports no `db`: a server fn's `.validator()` ships to the client bundle.
 */
export const likelyRecordsInput = Schema.Struct({
  recordId: uuidString,
  kind: Schema.optional(Schema.Literals(['company', 'person', 'deal'])),
  objectId: Schema.optional(uuidString),
  linked: Schema.Array(uuidString).check(Schema.isMaxLength(2000)),
})

export type LikelyRecordsInput = typeof likelyRecordsInput.Type
