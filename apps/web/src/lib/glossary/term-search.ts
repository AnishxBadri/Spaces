import { Schema } from 'effect'
import { pageModalSearchShape } from '#/lib/modal-search'
import { searchValidator } from '#/lib/search-validator'

/**
 * The term page's search: `?modal=definition-history` opens the
 * definition's history over the page; anything else reads as no window.
 */
export const termSearch = searchValidator(
  Schema.Struct(pageModalSearchShape('definition-history')),
)
