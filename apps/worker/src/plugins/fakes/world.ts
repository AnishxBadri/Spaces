import { readFileSync, statSync } from 'node:fs'
import { makeWorldFeed } from '@spaces/sdk/testing'
import type { WorldFeed } from '@spaces/sdk/testing'

/**
 * The reader over the world file at `file`. A file that is not there yet
 * reads as empty, so a run may start before its first line is written.
 */
export const worldFeedFrom = (file: string): WorldFeed =>
  makeWorldFeed({
    version: () => {
      const stat = statSync(file, { throwIfNoEntry: false })
      return stat === undefined ? 'absent' : `${stat.size}:${stat.mtimeMs}`
    },
    text: () =>
      statSync(file, { throwIfNoEntry: false }) === undefined
        ? ''
        : readFileSync(file, 'utf8'),
  })
