import { MEMORY_CARD } from './memory-offer'

/**
 * The id and kind of the Review card that holds proposed spaces: they sit
 * on no record, so like the memory card it is not a uuid, and no record
 * scope, link or bulk accept can take it.
 */
export const NEW_SPACE_CARD = 'new-space'

/** Whether a card's head is one of the cards that sit on no record. */
export const onNoRecord = (headId: string): boolean =>
  headId === NEW_SPACE_CARD || headId === MEMORY_CARD

/** What a member reads where an admin's verbs would be on a proposed space. */
export const ADMIN_ACCEPTS_SPACE = 'An admin accepts a new space'

/** Why a member's dismiss of a proposed space is refused. */
export const ADMIN_DECIDES_SPACE = 'An admin decides a new space'
