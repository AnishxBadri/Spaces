import { useSyncExternalStore } from 'react'

/**
 * Whether the Notes tray stands unfolded (`Show all`), remembered per
 * browser like the chassis' folded groups: no table, so it does not follow
 * the member to another device.
 * - Read through useSyncExternalStore: the server render and the first
 *   client render agree (folded), and the stored choice snaps in after
 *   hydration.
 * - localStorage is a boundary: anything but the one stored word reads as
 *   folded.
 */

const KEY = 'notes:tray-open'

const listeners = new Set<() => void>()

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === 'true'
  } catch {
    return false
  }
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) cb()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(cb)
    window.removeEventListener('storage', onStorage)
  }
}

export function useNotesTrayOpen(): boolean {
  return useSyncExternalStore(subscribe, read, () => false)
}

export function setNotesTrayOpen(open: boolean) {
  try {
    localStorage.setItem(KEY, String(open))
  } catch {
    /* private mode / quota — the choice is lost, nothing else is */
  }
  for (const l of listeners) l()
}
