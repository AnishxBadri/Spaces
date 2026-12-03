import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useFinishTask } from './finish-task'

/**
 * The toast's `Undo` after a task is finished: it reopens the task and
 * re-reads once the row, and the list that drew it, have gone, and a reopen
 * that fails says so until it is dismissed.
 */

await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/tasks' })
  for (const key of ['window', 'document', 'navigator', 'HTMLElement'])
    Reflect.set(globalThis, key, Reflect.get(win, key))
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
})

const fns = vi.hoisted(() => ({ setTaskDone: vi.fn() }))
vi.mock('#/lib/server-fns', () => fns)

const router = vi.hoisted(() => ({ invalidate: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({ useRouter: () => router }))

type ToastData = { action?: { label: string; onClick: () => void } }
const toasts = vi.hoisted(() => ({
  toast: Object.assign(vi.fn<(message: string, data?: ToastData) => void>(), {
    error: vi.fn(),
  }),
}))
vi.mock('sonner', () => toasts)

const ID = '00000000-0000-4000-8000-00000000000a'
const reload = vi.fn<() => Promise<unknown>>()

function Row() {
  const finisher = useFinishTask({ reload })
  return (
    <button type="button" onClick={() => finisher.finish({ id: ID })}>
      Chase the data room
    </button>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  fns.setTaskDone.mockResolvedValue({ ok: true })
  reload.mockResolvedValue(undefined)
  router.invalidate.mockResolvedValue(undefined)
})

const settle = (ms = 0) =>
  act(() => new Promise((done) => setTimeout(done, ms)))

/** Ticks the row, waits out the press, the fade and the write, then unmounts the list. */
async function finishThenLeave(): Promise<() => void> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(<Row />))
  act(() => host.querySelector('button')?.click())
  await settle(400)
  act(() => root.unmount())
  host.remove()
  const [message, data] = toasts.toast.mock.lastCall ?? []
  expect(message).toBe('Task done')
  const undo = data?.action?.onClick
  if (undo === undefined) throw new Error('no Undo on the toast')
  vi.clearAllMocks()
  return undo
}

describe('Undo on Task done', () => {
  it('reopens the task and re-reads once its row and list have gone', async () => {
    const undo = await finishThenLeave()
    undo()
    await settle()
    expect(fns.setTaskDone).toHaveBeenCalledWith({
      data: { id: ID, done: false },
    })
    expect(reload).toHaveBeenCalledOnce()
    expect(router.invalidate).toHaveBeenCalledOnce()
  })

  it('says a failed reopen until it is dismissed', async () => {
    const undo = await finishThenLeave()
    fns.setTaskDone.mockRejectedValue(new Error('offline'))
    undo()
    await settle()
    expect(toasts.toast.error).toHaveBeenCalledWith(
      'Could not reopen the task',
      { sticky: true },
    )
  })
})
