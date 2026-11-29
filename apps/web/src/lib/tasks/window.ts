import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { TaskWriteUp } from './write-up'

/**
 * The one task window, mounted once by the app shell, and every door into
 * it: `T` on any page, a `+ New task` button, a composer row, a task's
 * words. A door names what the window opens on; the shell's window reads it.
 * - A page about a record names that record (`useTaskSubject`), so a new
 *   task opened there starts about it. The deepest mounted page wins.
 * - A save, a move or a delete says so (`tasksChanged`): a list that reads
 *   its own tasks outside the router's loaders hears it and reloads.
 */

/** A record a task is about, as a chip and a picker row draw it. */
export type TaskRecord = {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly objectSlug?: string | null | undefined
}

/** A task as the window edits it. */
export type EditableTask = {
  readonly id: string
  readonly content: string
  readonly dueDate: string | null
  readonly assigneeId: string
  /** Shown until the member list loads; the list's name wins after. */
  readonly assigneeName?: string | undefined
  readonly entities: ReadonlyArray<TaskRecord>
  /** The write-up it was made from, when the reader may read it. */
  readonly writeUp?: TaskWriteUp | null | undefined
}

export type TaskWindowState =
  | { readonly mode: 'closed' }
  | {
      readonly mode: 'new'
      readonly records: ReadonlyArray<TaskRecord>
      /** Bumped by every open, so a reopened window starts clean. */
      readonly opened: number
    }
  | {
      readonly mode: 'edit'
      readonly task: EditableTask
      readonly opened: number
    }

/** What a change was: a task made (its id, for the list's wash), or any other write. */
export type TaskChange =
  | { readonly kind: 'created'; readonly id: string }
  | { readonly kind: 'changed'; readonly id: string }

const CLOSED: TaskWindowState = { mode: 'closed' }

let state: TaskWindowState = CLOSED
let opened = 0
const listeners = new Set<() => void>()

function set(next: TaskWindowState) {
  state = next
  for (const l of listeners) l()
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** The window's state; the shell's window is its only reader. */
export function useTaskWindow(): TaskWindowState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => CLOSED,
  )
}

/** Pages about a record, newest first: the deepest route leads. */
let subjects: Array<{ readonly current: TaskRecord | null }> = []

/** The record the page on screen is about; null on a page about none. */
export function pageTaskSubject(): TaskRecord | null {
  return subjects.find((s) => s.current !== null)?.current ?? null
}

/**
 * `New task`. With no records it starts about the page's own record, when
 * the page is about one; records passed replace that.
 */
export function openNewTask(records?: ReadonlyArray<TaskRecord>) {
  const page = pageTaskSubject()
  opened += 1
  set({
    mode: 'new',
    records: records ?? (page === null ? [] : [page]),
    opened,
  })
}

/** The same window on a task that exists: `Task`, filled, ending on Save. */
export function openTask(task: EditableTask) {
  opened += 1
  set({ mode: 'edit', task, opened })
}

export function closeTaskWindow() {
  set(CLOSED)
}

/**
 * Name the record this page is about while it is mounted, so `New task`
 * opened here starts with it as a chip. Null names none.
 */
export function useTaskSubject(record: TaskRecord | null) {
  const latest = useRef(record)
  latest.current = record
  useEffect(() => {
    const reg = latest
    subjects = [reg, ...subjects]
    return () => {
      subjects = subjects.filter((s) => s !== reg)
    }
  }, [])
}

const changeListeners = new Set<(change: TaskChange) => void>()

/** A task was written: every list that hears it reloads, or washes the new row. */
export function tasksChanged(change: TaskChange) {
  for (const l of [...changeListeners]) l(change)
}

/** Hear every task write while mounted; the handler is read live. */
export function useTasksChanged(handler: (change: TaskChange) => void) {
  const latest = useRef(handler)
  latest.current = handler
  useEffect(() => {
    const l = (change: TaskChange) => latest.current(change)
    changeListeners.add(l)
    return () => {
      changeListeners.delete(l)
    }
  }, [])
}
