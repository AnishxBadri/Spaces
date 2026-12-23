import { recordPath } from '#/lib/record-path'
import { describeExternalOrigin } from '#/lib/server/external-origin'

/**
 * Where a record a tool returns lives in the app, so an assistant can hand
 * the person a link to what it found.
 * - Entity kinds route as the app's own links do (`recordPath`); a file has
 *   its own page, a holding its tear sheet, a task lands on Tasks with
 *   its row in focus, as Cmd-K sends it, and a meeting opens in its window
 *   over Meetings, as its `Copy link` does.
 * - Null only where there is no page: a custom record whose object is not
 *   known.
 */

export type RecordTarget =
  | { kind: string; id: string; objectSlug?: string | null }
  | { kind: 'holding'; id: string }
  | { kind: 'task'; id: string }
  | { kind: 'meeting'; id: string }

/** The app path of one record, by kind. */
export function recordPathOf(target: RecordTarget): string | null {
  switch (target.kind) {
    case 'document':
      return `/files/${target.id}`
    case 'holding':
      return `/portfolio/${target.id}`
    case 'task':
      return `/tasks?task=${encodeURIComponent(target.id)}`
    case 'meeting':
      return `/meetings?modal=meeting&id=${encodeURIComponent(target.id)}`
    default:
      return recordPath(target)
  }
}

/**
 * The app's configured origin, never a request's: an answer that leaves the
 * box must not carry whatever host a caller reached it on.
 */
export function appOrigin(): string {
  return describeExternalOrigin(process.env.APP_URL).origin
}

/** The absolute address of a record's page, on `origin`. */
export function recordUrl(
  target: RecordTarget,
  origin: string = appOrigin(),
): string | null {
  const path = recordPathOf(target)
  return path === null ? null : `${origin}${path}`
}
