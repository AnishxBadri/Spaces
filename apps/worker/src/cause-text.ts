const CAUSE_TEXT_MAX = 300

/** How deep the `cause` chain is followed; a cycle stops here too. */
const CAUSE_DEPTH = 6

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && key in value
    ? Reflect.get(value, key)
    : undefined

/** A value's own words: its message, else its tag, else itself as text. */
function ownText(value: unknown): string {
  const message = field(value, 'message')
  if (typeof message === 'string' && message.trim() !== '') return message
  const tag = field(value, '_tag')
  if (typeof tag === 'string') return tag
  if (value instanceof Error) return value.name
  if (typeof value !== 'object' || value === null) return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * The text of a failure's cause, for a job's recorded reason: read by whoever
 * debugs the job, never shown in the app. Drizzle wraps the driver's error in
 * one whose message is the SQL, so the innermost message in the `cause` chain
 * wins; one line, cut short, since it is stored on the run.
 */
export function causeText(cause: unknown): string {
  let innermost = cause
  let current = field(cause, 'cause')
  for (
    let depth = 1;
    depth < CAUSE_DEPTH && current !== undefined && current !== null;
    depth++
  ) {
    const message = field(current, 'message')
    if (typeof message === 'string' && message.trim() !== '')
      innermost = current
    current = field(current, 'cause')
  }
  const line = (
    ownText(innermost)
      .split('\n')
      .find((l) => l.trim() !== '') ?? ''
  ).trim()
  return line.length > CAUSE_TEXT_MAX
    ? `${line.slice(0, CAUSE_TEXT_MAX - 1)}…`
    : line
}
