import { useEffect, useState } from 'react'

/**
 * `Mine · Everyone`, the two-way control a list of the team's things carries
 * (Meetings, Tasks), and the reader's last choice, remembered in this
 * browser per page. Client-safe and pure but for the storage hook.
 */

/** Whose things a list holds: the reader's, or the whole team's. */
export const WHOSE = ['mine', 'everyone'] as const
export type Whose = (typeof WHOSE)[number]

export const WHOSE_LABEL: Record<Whose, string> = {
  mine: 'Mine',
  everyone: 'Everyone',
}

/** Each page keeps its own choice: `Everyone` on Meetings is not `Everyone` on Tasks. */
export type WhoseKey = 'spaces.meetings.whose' | 'spaces.tasks.whose'

function readWhose(key: WhoseKey): Whose | null {
  try {
    const v = window.localStorage.getItem(key)
    return v === 'mine' || v === 'everyone' ? v : null
  } catch {
    return null
  }
}

/** Remembers the reader's pick for the page under `key`. */
export function keepWhose(key: WhoseKey, whose: Whose) {
  try {
    window.localStorage.setItem(key, whose)
  } catch {
    // Storage refused (a private window): the URL still holds the choice.
  }
}

/**
 * The remembered choice, read after mount so the server and the first
 * client render agree; `ready` once it has been read.
 */
export function useStoredWhose(key: WhoseKey): {
  stored: Whose | null
  ready: boolean
} {
  const [state, setState] = useState<{
    stored: Whose | null
    ready: boolean
  }>({ stored: null, ready: false })
  useEffect(() => {
    setState({ stored: readWhose(key), ready: true })
  }, [key])
  return state
}
