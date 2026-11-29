import { act } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClockProvider } from '#/components/clock'
import type { RecordDocument } from '#/components/files/types'
import { shownReadouts, splitReadouts } from '#/lib/records/overview'
import type { OverviewReadout } from '#/lib/records/overview'
import { latestThreads, threadPeople } from '#/lib/timeline/threads'
import { RecordOverview } from './record-overview'
import {
  PROPERTY_LABEL_LANE,
  PROPERTY_VALUE_INSET,
  PropertyCell,
  RailReadout,
} from './record-parts'
import { ThreadRow } from './thread-row'
import type { ThreadItem } from './thread-row'

/**
 * A record's Overview: only the readouts with a value, then the Tasks,
 * Latest and Files bands, each ending on a way to its tab — and on a first
 * run nothing but `Tasks +`, `Interactions +`, `Files +`. The thread row
 * never lists its viewer and reads `To <name>` on a row the viewer sent.
 */

await vi.hoisted(async () => {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/companies/x' })
  for (const key of [
    'window',
    'document',
    'navigator',
    'location',
    'Node',
    'NodeFilter',
    'Element',
    'SVGElement',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'Text',
    'DocumentFragment',
    'ShadowRoot',
    'Event',
    'CustomEvent',
    'UIEvent',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'FocusEvent',
    'MutationObserver',
    'ResizeObserver',
    'DOMRect',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ])
    Reflect.set(globalThis, key, Reflect.get(win, key))
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
})

type OpenTask = {
  id: string
  content: string
  dueDate: string | null
  assigneeId: string
  assigneeName: string
  doneAt: null
  createdAt: string
  entities: Array<{
    id: string
    name: string
    kind: string
    objectSlug: string | null
  }>
}

const tasks = vi.hoisted(() => {
  const current: Array<OpenTask> = []
  return { current }
})

vi.mock('#/lib/server-fns', () => ({
  listEntityTasks: vi.fn(() =>
    Promise.resolve({
      rows: tasks.current,
      total: tasks.current.length,
      readerId: 'u-reader',
    }),
  ),
  setTaskDone: vi.fn(() => Promise.resolve()),
}))
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}))
// The windows have their own suites; here only what Overview draws.
vi.mock('#/components/email-dialog', () => ({ EmailModal: () => null }))
vi.mock('#/components/document-preview', () => ({
  DocumentPreview: () => null,
}))
vi.mock('#/components/files/viewer-sidebar', () => ({
  FileViewerSidebar: () => null,
}))
let root: Root | null = null
let host: HTMLElement | null = null

afterEach(() => {
  tasks.current = []
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

const NOW = '2026-10-26T12:00:00.000Z'
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)))

async function mount(node: ReactNode) {
  host = document.createElement('div')
  document.body.appendChild(host)
  const r = createRoot(host)
  root = r
  act(() => r.render(<ClockProvider now={NOW}>{node}</ClockProvider>))
  await flush()
  return host
}

const cls = (el: Element | null | undefined) =>
  (el?.getAttribute('class') ?? '').split(/\s+/)

const thread = (
  id: string,
  at: string,
  extra: Partial<ThreadItem & { threadId: string | null }> = {},
): ThreadItem & { type: 'interaction'; threadId: string | null } => ({
  type: 'interaction',
  id,
  kind: 'email',
  subject: `Subject ${id}`,
  noteId: null,
  privateBody: false,
  at,
  attendees: [],
  sent: false,
  attachments: 0,
  attachmentNames: [],
  summary: null,
  threadId: null,
  ...extra,
})

function file(id: string, createdAt: string): RecordDocument {
  return {
    id,
    filename: `${id}.pdf`,
    mime: 'application/pdf',
    sizeBytes: 1000,
    kind: 'other',
    extractionStatus: 'done',
    extractionError: null,
    createdAt,
    uploadedBy: null,
    blobSha: 'a'.repeat(64),
    url: null,
    externalUrl: null,
    externalStatus: null,
    sourcePath: null,
    bindingId: null,
    externalId: null,
    follow: null,
    canFollow: false,
    snippet: null,
    uploadedByName: 'Priya Raman',
    lastRun: null,
    sourceClass: 'manual',
    sourceCapability: null,
    filedIn: [],
    replacedBy: null,
    email: null,
    remoteBytes: null,
    fromEmail: false,
  }
}

const RECORD = {
  id: '00000000-0000-4000-8000-0000000000c1',
  name: 'Flent',
  kind: 'company',
}

describe('the readouts', () => {
  it('keeps only the readouts that have a value: no dash, no 0, no null', () => {
    expect(
      shownReadouts([
        { label: 'Last contact', value: '4 Oct' },
        { label: 'Next meeting', value: '—' },
        { label: 'Moving, 30 days', value: 0 },
        { label: 'Ownership', value: null },
        { label: 'Round', value: '' },
        { label: 'Days in stage', value: 12, tone: 'bad' },
      ]),
    ).toEqual([
      { label: 'Last contact', value: '4 Oct' },
      { label: 'Days in stage', value: '12', tone: 'bad' },
    ])
  })

  it('draws a 76px row: a 220px first cell ruled on its right, then 180px cells', async () => {
    const el = await mount(
      <RecordOverview
        record={RECORD}
        readouts={
          splitReadouts([
            { label: 'Last contact', value: '4 Oct' },
            { label: 'Next meeting', value: '—' },
            { label: 'Close', value: '1 Oct', tone: 'bad' },
          ]).strip
        }
        timeline={[]}
        documents={[]}
        onTab={() => {}}
      />,
    )
    const row = el.querySelector('[data-overview-readouts]')
    expect(cls(row)).toEqual(
      expect.arrayContaining([
        'h-19',
        'px-(--inset)',
        'border-b',
        'border-rule',
      ]),
    )
    const cells = [...el.querySelectorAll('[data-readout]')]
    expect(cells.map((c) => c.textContent)).toEqual([
      '4 OctLast contact',
      '1 OctClose',
    ])
    expect(cls(cells[0])).toEqual(
      expect.arrayContaining(['w-55', 'border-r', 'border-rule']),
    )
    expect(cls(cells[1])).toEqual(expect.arrayContaining(['w-45', 'pl-4']))
    expect(cls(cells[1]?.firstElementChild)).toEqual(
      expect.arrayContaining(['mono', 'text-page', 'text-destructive']),
    )
    expect(cls(cells[1]?.lastElementChild)).toEqual(
      expect.arrayContaining(['text-label', 'text-graphite']),
    )
    expect(el.textContent).not.toContain('Next meeting')
  })
})

describe('a strip needs two', () => {
  const day = (label: string, value: OverviewReadout['value']) => ({
    label,
    value,
  })

  it('splits none into nothing in either place', () => {
    expect(splitReadouts([])).toEqual({ strip: [], rail: null })
  })

  it('sends one alone to the rail', () => {
    expect(splitReadouts([day('Last contact', '4 Oct')])).toEqual({
      strip: [],
      rail: { label: 'Last contact', value: '4 Oct' },
    })
  })

  it('keeps two in the strip and none in the rail', () => {
    expect(
      splitReadouts([day('Last contact', '4 Oct'), day('Ownership', '8%')]),
    ).toEqual({
      strip: [
        { label: 'Last contact', value: '4 Oct' },
        { label: 'Ownership', value: '8%' },
      ],
      rail: null,
    })
  })

  it('keeps four in the strip', () => {
    const four = [
      day('Last contact', '4 Oct'),
      day('Next meeting', 'Today'),
      day('Moving, 30 days', 3),
      day('Ownership', '8%'),
    ]
    const split = splitReadouts(four)
    expect(split.strip.map((r) => r.label)).toEqual(four.map((r) => r.label))
    expect(split.rail).toBeNull()
  })

  it('counts only shown readouts: a dash, a 0 and a null are not one', () => {
    const empties = [
      day('Next meeting', '—'),
      day('Moving, 30 days', 0),
      day('Ownership', null),
    ]
    expect(splitReadouts(empties)).toEqual({ strip: [], rail: null })
    expect(
      splitReadouts([
        ...empties,
        { label: 'Close', value: '1 Oct', tone: 'bad' },
      ]),
    ).toEqual({
      strip: [],
      rail: { label: 'Close', value: '1 Oct', tone: 'bad' },
    })
    expect(
      splitReadouts([
        day('Last contact', '4 Oct'),
        ...empties,
        day('First contact', '2 Mar 2024'),
      ]).strip.map((r) => r.label),
    ).toEqual(['Last contact', 'First contact'])
  })

  /** What a record route draws: the rail's half, then the strip's. */
  async function record(readouts: ReadonlyArray<OverviewReadout>) {
    const split = splitReadouts(readouts)
    return mount(
      <>
        <div data-test-rail>
          <PropertyCell label="Domain">flent.io</PropertyCell>
          <RailReadout readout={split.rail} />
        </div>
        <RecordOverview
          record={RECORD}
          readouts={split.strip}
          timeline={[]}
          documents={[]}
          onTab={() => {}}
        />
      </>,
    )
  }

  it('draws one readout as a read-only rail row and no strip', async () => {
    const el = await record([
      day('Last contact', '4 Oct'),
      day('Next meeting', '—'),
      day('Ownership', null),
    ])
    expect(el.querySelector('[data-overview-readouts]')).toBeNull()
    const rows = [...el.querySelectorAll('[data-rail-readout]')]
    expect(rows).toHaveLength(1)
    const row = rows.at(0)
    expect(row?.textContent).toBe('Last contact4 Oct')
    expect(row?.querySelector('[data-property-label]')?.textContent).toBe(
      'Last contact',
    )
    const value = row?.querySelector('[data-property-value]')
    expect(value?.textContent).toBe('4 Oct')
    expect(cls(value)).toEqual(
      expect.arrayContaining(['mono', 'text-foreground']),
    )
    expect(row?.querySelector('button, input, textarea, a')).toBeNull()
    expect(cls(row).some((c) => c.startsWith('hover:'))).toBe(false)
    expect(cls(row)).not.toContain('cursor-pointer')
  })

  it('keeps a bad tone crimson in the rail', async () => {
    const el = await record([{ label: 'Close', value: '1 Oct', tone: 'bad' }])
    expect(
      cls(el.querySelector('[data-rail-readout] [data-property-value]')),
    ).toContain('text-destructive')
  })

  it('draws two as the strip and no rail row', async () => {
    const el = await record([
      day('Last contact', '4 Oct'),
      day('Ownership', '8%'),
    ])
    expect(el.querySelector('[data-overview-readouts]')).not.toBeNull()
    expect(el.querySelectorAll('[data-readout]')).toHaveLength(2)
    expect(el.querySelector('[data-rail-readout]')).toBeNull()
  })

  it("starts the rail row on the attribute row's label and value lanes", async () => {
    const el = await record([day('Last contact', '4 Oct')])
    const rows = [...el.querySelectorAll('[data-test-rail] > div')]
    const readout = rows.at(1)
    const lane = PROPERTY_LABEL_LANE.split(' ')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(cls(row)).toEqual(
        expect.arrayContaining(['flex', 'gap-x-2', 'border-b', 'border-rule']),
      )
      expect(cls(row.querySelector('[data-property-label]'))).toEqual(
        expect.arrayContaining(lane),
      )
    }
    expect(cls(readout?.querySelector('[data-property-value]'))).toContain(
      PROPERTY_VALUE_INSET,
    )
  })
})

describe('the three bands', () => {
  it('lists the open tasks, the latest three threads and the latest three files, each with its way out', async () => {
    tasks.current = [
      {
        id: 't1',
        content: 'Send the term sheet',
        dueDate: '2026-10-20',
        assigneeId: 'u-reader',
        assigneeName: 'Anish',
        doneAt: null,
        createdAt: '2026-10-01T10:00:00.000Z',
        entities: [{ ...RECORD, objectSlug: null }],
      },
    ]
    const tabs: Array<string> = []
    const el = await mount(
      <RecordOverview
        record={RECORD}
        readouts={[]}
        timeline={[
          thread('a', '2026-10-20T10:00:00.000Z', { threadId: 'T1' }),
          thread('b', '2026-10-21T10:00:00.000Z', { threadId: 'T1' }),
          thread('c', '2026-10-19T10:00:00.000Z'),
          thread('d', '2026-10-18T10:00:00.000Z'),
          thread('e', '2026-10-01T10:00:00.000Z'),
          { type: 'macro' },
        ]}
        documents={[
          file('old', '2026-09-01T10:00:00.000Z'),
          file('new', '2026-10-12T10:00:00.000Z'),
          file('mid', '2026-10-02T10:00:00.000Z'),
          file('older', '2026-08-01T10:00:00.000Z'),
        ]}
        onTab={(t) => tabs.push(t)}
      />,
    )
    const bands = [...el.querySelectorAll('[data-band]')].map(
      (b) => b.textContent,
    )
    expect(bands).toEqual([
      'TasksAll tasks ›',
      'LatestAll interactions ›',
      'FilesAll files ›',
    ])
    expect(el.querySelector('a[href^="/tasks"]')?.getAttribute('href')).toBe(
      `/tasks?about=${RECORD.id}`,
    )

    const task = el.querySelector('[data-task="t1"]')
    expect(task?.getAttribute('data-task-row')).toBe('small')
    expect(task?.textContent).toContain('Send the term sheet')
    // The reader's own task names no one, and the record is not printed on its own row.
    expect(task?.textContent).not.toContain('Anish')
    expect(task?.textContent).not.toContain('Flent')
    expect(task?.textContent).toContain('6d late')
    expect(el.textContent).toContain('New task')

    // Thread T1 is its newest message with a count of two.
    const threads = [...el.querySelectorAll('[data-thread]')]
    expect(threads.map((t) => t.getAttribute('data-thread'))).toEqual([
      'b',
      'c',
      'd',
    ])
    expect(threads[0]?.querySelector('[data-messages]')?.textContent).toBe('2')
    expect(threads[1]?.querySelector('[data-messages]')).toBeNull()

    const files = [...el.querySelectorAll('[data-file]')]
    expect(files.map((f) => f.getAttribute('data-file'))).toEqual([
      'new',
      'mid',
      'old',
    ])
    expect(files[0]?.textContent).toBe('PDFnew.pdfPriya Raman12 Oct')
    expect(cls(files[0]?.querySelector('[data-filed-by]'))).toContain('w-63')

    const all = [...el.querySelectorAll('button')].filter((b) =>
      /^All (interactions|files) ›$/.test(b.textContent),
    )
    for (const b of all)
      act(() => {
        b.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
    expect(tabs).toEqual(['interactions', 'files'])
    expect(el.querySelector('[data-empty-row]')).toBeNull()
  })

  it('reads on a first run as Tasks +, Interactions +, Files + and nothing else', async () => {
    const el = await mount(
      <RecordOverview
        record={RECORD}
        readouts={splitReadouts([{ label: 'Moving, 30 days', value: 0 }]).strip}
        timeline={[{ type: 'attrs' }]}
        documents={[]}
        onTab={() => {}}
      />,
    )
    expect(el.querySelector('[data-overview-readouts]')).toBeNull()
    expect(el.querySelector('[data-band]')).toBeNull()
    expect(
      [...el.querySelectorAll('[data-empty-row]')].map((r) => r.textContent),
    ).toEqual(['Tasks+', 'Interactions+', 'Files+'])
    expect(el.textContent).toBe('Tasks+Interactions+Files+')
  })
})

describe('a thread row', () => {
  const ada = { name: 'Ada Lovelace', self: false }
  const me = { name: 'Anish Badri', self: true }

  it('never lists the viewer, and reads To <name> on a row the viewer sent', async () => {
    expect(threadPeople({ attendees: [me, ada], sent: false })).toBe(
      'Ada Lovelace',
    )
    expect(threadPeople({ attendees: [me, ada], sent: true })).toBe(
      'To Ada Lovelace',
    )
    expect(threadPeople({ attendees: [me], sent: true })).toBe('')

    const el = await mount(
      <ul>
        <ThreadRow
          item={{
            ...thread('s', '2026-10-21T10:00:00.000Z'),
            attendees: [me, ada],
            sent: true,
            attachments: 2,
            summary: 'Sends the Q3 deck.',
          }}
          messages={3}
        />
      </ul>,
    )
    const row = el.querySelector('[data-thread="s"]')
    expect(cls(row)).toEqual(
      expect.arrayContaining(['px-(--inset)', 'py-2.25']),
    )
    expect(row?.querySelector('[data-people]')?.textContent).toBe(
      'To Ada Lovelace',
    )
    expect(cls(row?.querySelector('[data-people]'))).toEqual(
      expect.arrayContaining(['w-60', 'text-label', 'text-graphite']),
    )
    expect(row?.textContent).not.toContain('Anish')
    expect(row?.querySelector('[data-messages]')?.textContent).toBe('3')
    expect(row?.querySelector('time')?.textContent).toBe('21 Oct')
    // Line one holds no clip: it sits on line two, at its right end.
    const one = row?.firstElementChild
    const two = row?.querySelector('[data-line-two]')
    expect(one?.querySelector('[data-clip]')).toBeNull()
    const clip = two?.querySelector('[data-clip]')
    expect(clip?.textContent).toBe('2')
    expect(two?.lastElementChild).toBe(clip)
    // Under the day: the day's 88px lane, ending where it ends.
    expect(cls(clip)).toEqual(expect.arrayContaining(['w-22', 'justify-end']))
    expect(cls(one?.querySelector('time'))).toContain('w-22')
    const summary = row?.querySelector('[data-summary]')
    expect(summary?.textContent).toBe('Sends the Q3 deck.')
    expect(cls(summary)).toEqual(
      expect.arrayContaining([
        'flex-1',
        'min-w-0',
        'truncate',
        'text-label',
        'text-graphite',
      ]),
    )
    expect(cls(two)).toEqual(expect.arrayContaining(['pl-7', 'gap-6']))
  })

  it('prints two names and +N past them', () => {
    const p = (name: string) => ({ name, self: false })
    const four = [
      p('Priya Raman'),
      p('Dev Shah'),
      p('Ada Lovelace'),
      p('Bo Li'),
    ]
    expect(threadPeople({ attendees: four, sent: false })).toBe(
      'Priya Raman, Dev Shah +2',
    )
    expect(threadPeople({ attendees: [me, ...four], sent: true })).toBe(
      'To Priya Raman, Dev Shah +2',
    )
    expect(
      threadPeople({
        attendees: [p('Priya Raman'), p('Dev Shah')],
        sent: false,
      }),
    ).toBe('Priya Raman, Dev Shah')
  })

  it('names the files on line two when there is no summary, the clip in its place', async () => {
    const el = await mount(
      <ul>
        <ThreadRow
          item={{
            ...thread('f', '2026-10-21T10:00:00.000Z'),
            attachments: 2,
            attachmentNames: ['acme-q3.pdf', 'cap-table.xlsx'],
          }}
        />
      </ul>,
    )
    const row = el.querySelector('[data-thread="f"]')
    expect(row?.querySelector('[data-summary]')).toBeNull()
    const files = row?.querySelector('[data-files]')
    expect(files?.textContent).toBe('acme-q3.pdf, cap-table.xlsx')
    expect(cls(files)).toEqual(
      expect.arrayContaining(['text-graphite', 'truncate']),
    )
    expect(files?.nextElementSibling?.hasAttribute('data-clip')).toBe(true)
  })

  it('keeps Latest to one line: the summary truncates', async () => {
    const el = await mount(
      <RecordOverview
        record={RECORD}
        readouts={[]}
        timeline={[
          thread('a', '2026-10-20T10:00:00.000Z', {
            summary: 'A long summary that would run past one line.',
          }),
        ]}
        documents={[]}
        onTab={() => {}}
      />,
    )
    const summary = el.querySelector('[data-thread="a"] [data-summary]')
    expect(cls(summary)).toContain('truncate')
    expect(cls(summary)).not.toContain('line-clamp-2')
  })

  it('hides the summary with a body private to someone else', async () => {
    const el = await mount(
      <ul>
        <ThreadRow
          item={{
            ...thread('p', '2026-10-21T10:00:00.000Z'),
            privateBody: true,
            summary: 'Not for you.',
          }}
        />
      </ul>,
    )
    expect(el.querySelector('[data-line-two]')).toBeNull()
  })

  it('draws no second line without a summary', async () => {
    const el = await mount(
      <ul>
        <ThreadRow item={thread('n', '2026-10-21T10:00:00.000Z')} />
      </ul>,
    )
    expect(el.querySelector('[data-summary]')).toBeNull()
    expect(el.querySelector('[data-messages]')).toBeNull()
  })

  it('picks the newest threads, a row with no thread id its own', () => {
    const rows = [
      { id: 'a', threadId: 'T', at: '2026-10-01' },
      { id: 'b', threadId: null, at: '2026-10-03' },
      { id: 'c', threadId: 'T', at: '2026-10-04' },
      { id: 'd', threadId: null, at: '2026-09-01' },
    ]
    expect(latestThreads(rows, 2).map((t) => [t.row.id, t.messages])).toEqual([
      ['c', 2],
      ['b', 1],
    ])
  })
})
