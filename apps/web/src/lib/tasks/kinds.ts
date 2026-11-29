/**
 * The kinds a task is about: the `About` sheet searches these and no others,
 * and offers no others before a word is typed. A note is never one, so a
 * private note's title cannot surface there.
 */
export const TASK_RECORD_KINDS = [
  'company',
  'person',
  'deal',
  'space',
  'custom',
] as const
