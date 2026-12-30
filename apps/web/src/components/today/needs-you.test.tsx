import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Calendar, User } from '#/components/icons'
import { NeedsYou } from './needs-you'
import type { NeedsYouRow, ProposalActions } from './needs-you'
import type { NeedsFilter } from '#/lib/today/needs-you'
import { flattenInbox } from '#/lib/today/proposals'
import type { Proposal } from '#/lib/today/proposals'
import type {
  InboxRow,
  InboxSide,
  SuggestionItem,
  SuggestionRow,
} from '#/lib/server-fns'

/**
 * The Needs-you rows: one set of lanes for every kind — kind, mark, body,
 * action, who, figure, `···` — and Review as one row per proposal, whose
 * verbs take the who and figure lanes on hover.
 */

const task = (
  over: Partial<Extract<NeedsYouRow, { kind: 'task' }>> = {},
): NeedsYouRow => ({
  kind: 'task',
  key: 'task:t1',
  weight: 2,
  sensitive: null,
  task: {
    id: '00000000-0000-4000-8000-00000000000a',
    content: 'Chase the data room',
    dueDate: '2026-10-08',
    assigneeId: 'u1',
    assigneeName: 'Anish Badri',
    entities: [
      { id: 'e1', name: 'Flent', kind: 'company', objectSlug: 'company' },
    ],
  },
  due: '2d late',
  late: true,
  ...over,
})

const deal: NeedsYouRow = {
  kind: 'deal',
  key: 'deal:d1',
  weight: 10,
  sensitive: null,
  id: '00000000-0000-4000-8000-0000000000d1',
  name: 'Exponent Seed',
  stage: 'Diligence',
  days: 32,
  median: 14,
  who: 'Priya Raman',
}

const mark: NeedsYouRow = {
  kind: 'mark',
  key: 'mark:h1',
  weight: 214,
  sensitive: 'Northgate',
  holdingId: '00000000-0000-4000-8000-0000000000b1',
  company: 'Northgate',
  value: '$3.0M',
  age: 214,
}

const meeting: NeedsYouRow = {
  kind: 'meeting',
  key: 'meeting:m1',
  weight: 2,
  sensitive: null,
  id: 'm1',
  title: 'Flent intro',
  record: 'Flent',
  who: 'Priya Raman',
  figure: '2d',
}

const staged: NeedsYouRow = {
  kind: 'import',
  key: 'import:b1',
  weight: -1,
  sensitive: null,
  batchId: '00000000-0000-4000-8000-0000000000e1',
  filename: 'pipeline.csv',
  rows: '214 rows',
  figure: '13 Oct',
}

const ACTIONS: ProposalActions = {
  decide: () => {},
  acceptAll: () => {},
  canAddOption: true,
  isAdmin: true,
  since: () => '2d',
}

async function render(
  rows: ReadonlyArray<NeedsYouRow>,
  {
    filter = 'all',
    loading = false,
    actions = ACTIONS,
  }: {
    filter?: NeedsFilter
    loading?: boolean
    actions?: ProposalActions
  } = {},
) {
  const root = createRootRoute({
    component: () => (
      <NeedsYou
        rows={rows}
        filter={filter}
        onFilter={() => {}}
        readout={null}
        loading={loading}
        reload={() => Promise.resolve()}
        onOpen={() => {}}
        taskMenu={() => [
          { label: 'Due date…', icon: <Calendar />, onSelect: () => {} },
          { label: 'Assign…', icon: <User />, onSelect: () => {} },
        ]}
        onCreated={() => {}}
        washes={() => false}
        actions={actions}
      />
    ),
  })
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  return renderToStaticMarkup(<RouterProvider router={router} />)
}

/** The markup of the one row of `kind`. */
function rowOf(html: string, kind: string): string {
  const at = html.indexOf(`data-needs-row="${kind}"`)
  if (at === -1) throw new Error(`no ${kind} row`)
  const end = html.indexOf('</li>', at)
  return html.slice(at, end)
}

describe('the Needs-you lanes', () => {
  it('draws a task as the small row: caps kind, the 14px box, the words, the late lane, the ···', async () => {
    const html = rowOf(await render([task()]), 'task')
    expect(html).toContain('data-task-row="small"')
    expect(html).toMatch(/label-caps[^"]*text-graphite[^>]*>task</)
    expect(html).toContain('data-size="14"')
    expect(html).toMatch(/text-body text-foreground[^>]*>Chase the data room</)
    expect(html).toMatch(/text-destructive[^>]*>2d late</)
    // The words open the window over Today, so nothing links away.
    expect(html).not.toContain('href="/tasks')
    // Every row is the reader's, and the place says what it is about.
    expect(html).not.toContain('Anish Badri')
    expect(html).not.toContain('Flent')
    // The row `···` is the task menu.
    expect(html).toContain('aria-label="More for Chase the data room"')
  })

  it('leaves the end lane empty for a task due today', async () => {
    const html = rowOf(await render([task({ due: '', late: false })]), 'task')
    expect(html).not.toContain('text-destructive')
    expect(html).not.toMatch(/d late</)
  })

  it('gives the text the width of an empty action and who lane', async () => {
    // A task has no action, and the reader's own has no person; a mark
    // has neither. Neither row draws a blank 120px lane.
    for (const [row, kind] of [
      [task(), 'task'],
      [mark, 'mark'],
    ] as const) {
      const html = rowOf(await render([row]), kind)
      expect(html).not.toContain('w-30')
    }
  })

  it('draws a deal: its stage, days against the median, the owner, days in stage', async () => {
    const html = rowOf(await render([deal]), 'deal')
    expect(html).toContain('href="/deals/00000000-0000-4000-8000-0000000000d1"')
    expect(html).toMatch(/>Exponent Seed</)
    expect(html).toMatch(/>Diligence</)
    expect(html).toContain('title="Median 14d in Diligence"')
    expect(html).toMatch(/<svg width="120" height="8"/)
    expect(html).toMatch(/w-30[^>]*>Priya Raman</)
    expect(html).toMatch(/text-destructive[^>]*>32d</)
  })

  it('draws a mark: the value in mono, no who, the age, and a lock when sensitive', async () => {
    const html = rowOf(await render([mark]), 'mark')
    expect(html).toMatch(/>Northgate</)
    expect(html).toMatch(/mono text-micro[^>]*>\$3\.0M</)
    expect(html).not.toContain('last mark')
    expect(html).not.toContain('record mark')
    expect(html).toMatch(/text-destructive[^>]*>214d</)
    expect(html).toContain('aria-label="Sensitive · AI never reads Northgate"')
  })

  it('draws an import: the file, the rows waiting, the day, and opens the batch', async () => {
    const html = rowOf(await render([staged]), 'import')
    expect(html).toMatch(/w-16[^"]*label-caps[^>]*>import</)
    expect(html).not.toContain('data-icon="document--import"')
    expect(html).toContain(
      'href="/import/00000000-0000-4000-8000-0000000000e1"',
    )
    expect(html).toMatch(/text-body text-foreground[^>]*>pipeline\.csv</)
    expect(html).toMatch(/w-30[^>]*>214 rows</)
    expect(html).toMatch(/w-12[^"]*text-graphite[^>]*>13 Oct</)
  })

  it('gives imports their own tab, and says so when none wait', async () => {
    const html = await render([staged])
    expect(html).toMatch(/>Imports<span data-tab-count[^>]*>1</)
    const empty = await render([], { filter: 'import' })
    expect(empty).toContain('No imports waiting.')
  })

  it('draws a meeting: Write in the action lane, the first external participant', async () => {
    const html = rowOf(await render([meeting]), 'meeting')
    expect(html).toMatch(/>Flent intro</)
    expect(html).toMatch(/<button[^>]*>Write it up<\/button>/)
    expect(html).toMatch(/w-30[^>]*>Priya Raman</)
    expect(html).toMatch(/>2d</)
  })
})

const SPACE = '00000000-0000-4000-8000-0000000000a1'
const PERSON = '00000000-0000-4000-8000-0000000000c1'

const suggestion = (over: Partial<SuggestionItem>): SuggestionItem => ({
  id: 's1',
  kind: 'attribute_patch',
  payload: {},
  rationale: null,
  citations: [],
  fields: null,
  origin: { via: 'app' },
  source: null,
  createdAt: '2026-10-20T10:00:00.000Z',
  runId: null,
  ...over,
})

const card = (
  item: SuggestionItem,
  page: SuggestionRow['page'] = null,
): SuggestionRow => ({
  kind: 'suggestion',
  id: 'r1',
  record: {
    id: 'r1',
    name: 'Exponent',
    kind: 'company',
    objectSlug: null,
    objectSingular: null,
  },
  page,
  suggestions: [item],
  latestAt: item.createdAt,
})

const discovery = (item: SuggestionItem): InboxRow => ({
  kind: 'discovery',
  id: SPACE,
  space: { id: SPACE, name: 'Property ops', path: 'Proptech / Property ops' },
  via: ['Exa'],
  suggestions: [item],
  latestAt: item.createdAt,
})

/** The queue's rows as Today's Review rows. */
const reviewRows = (rows: ReadonlyArray<InboxRow>): NeedsYouRow[] =>
  flattenInbox(rows, { today: '2026-10-28', filedIn: {} }).map(
    (p: Proposal): NeedsYouRow => ({
      kind: 'review',
      key: `review:${p.key}`,
      weight: 0,
      sensitive: null,
      proposal: p,
      figure: '2d',
    }),
  )

/** The verbs a row shows on hover, in order. */
function verbsOf(html: string): string[] {
  const at = html.indexOf('data-verbs')
  if (at === -1) throw new Error('no verbs')
  const end = html.indexOf('</li>', at)
  return [...html.slice(at, end).matchAll(/>([^<>]+)<\/(?:button|a)>/g)].map(
    (m) => m[1],
  )
}

describe('a proposal row', () => {
  it('reads subject, line and who, and opens Review on its record', async () => {
    const html = rowOf(
      await render(
        reviewRows([
          card(
            suggestion({
              source: 'Apollo',
              fields: [
                {
                  slug: 'funding_stage',
                  name: 'Funding stage',
                  type: 'select',
                  options: { options: [{ id: 'a', label: 'Series A' }] },
                  isSystem: false,
                  value: 'a',
                  current: null,
                  confidence: null,
                },
              ],
            }),
          ),
        ]),
      ),
      'review',
    )
    expect(html).toMatch(/w-16[^>]*>review</)
    expect(html).toMatch(/text-body text-foreground[^>]*>Exponent</)
    expect(html).toMatch(/text-label[^>]*>Funding stage → Series A</)
    expect(html).toMatch(/w-30[^>]*>Via Apollo</)
    expect(html).toContain('href="/review?record=r1"')
    // The verbs take the who and figure lanes on hover, on bone.
    expect(html).toMatch(/data-verbs[^>]*group-hover:flex/)
    expect(html).toMatch(/w-30[^"]*group-hover:invisible/)
    expect(html).not.toContain('<svg')
  })

  it.each<[string, SuggestionItem, SuggestionRow['page'], string]>([
    ['attribute_patch', suggestion({}), null, 'Accept'],
    ['document_kind', suggestion({ kind: 'document_kind' }), null, 'Accept'],
    [
      'supersedes',
      suggestion({ kind: 'supersedes' }),
      null,
      'Mark as newer version',
    ],
    ['space_tag', suggestion({ kind: 'space_tag' }), null, 'Add to space'],
    ['note', suggestion({ kind: 'note' }), null, 'Add note'],
    ['ledger_event', suggestion({ kind: 'ledger_event' }), null, 'Record mark'],
    [
      'captured identity',
      suggestion({ kind: 'identity', payload: { name: 'Priya Raman' } }),
      { title: 'Priya Raman — LinkedIn', url: null },
      'File under Priya Raman',
    ],
    ['task', suggestion({ kind: 'task' }), null, 'Add task'],
    [
      'option proposal',
      suggestion({
        fields: [],
        rationale: 'Proposed new option "Climate" for Sector (sector).',
      }),
      null,
      'Add option',
    ],
  ])(
    'offers Dismiss and its primary: %s',
    async (_kind, item, page, primary) => {
      const html = await render(reviewRows([card(item, page)]))
      expect(verbsOf(html)).toEqual(['Dismiss', primary])
    },
  )

  it("offers a member no Add option: the registry is an admin's", async () => {
    const html = await render(
      reviewRows([
        card(
          suggestion({
            fields: [],
            rationale: 'Proposed new option "Climate" for Sector (sector).',
          }),
        ),
      ]),
      { actions: { ...ACTIONS, canAddOption: false } },
    )
    expect(verbsOf(html)).toEqual(['Dismiss'])
  })

  it('offers a member no verb on a proposed space, and an admin both', async () => {
    const proposed = card(
      suggestion({
        kind: 'space_propose',
        payload: {
          name: 'Tidal power',
          criteria: 'Tides into electricity.',
          parent: null,
          companies: [
            {
              entityId: '00000000-0000-4000-8000-0000000000c1',
              name: 'Tidewright',
            },
          ],
        },
      }),
    )
    const member = await render(reviewRows([proposed]), {
      actions: { ...ACTIONS, isAdmin: false },
    })
    expect(verbsOf(member)).toEqual([])
    expect(member).toContain('An admin accepts a new space')
    const admin = await render(reviewRows([proposed]))
    expect(verbsOf(admin)).toEqual(['Dismiss', 'Add space'])
  })

  it('offers a member no verb on a proposed split, and an admin both', async () => {
    const split = card(
      suggestion({
        kind: 'space_split',
        payload: {
          name: 'Tidal power',
          criteria: 'Tides into electricity.',
          parent: {
            spaceId: '00000000-0000-4000-8000-0000000000a1',
            label: 'Energy',
          },
          companies: [
            {
              entityId: '00000000-0000-4000-8000-0000000000c1',
              name: 'Tidewright',
            },
          ],
        },
      }),
    )
    const member = await render(reviewRows([split]), {
      actions: { ...ACTIONS, isAdmin: false },
    })
    expect(verbsOf(member)).toEqual([])
    expect(member).toContain('An admin accepts a new space')
    const admin = await render(reviewRows([split]))
    expect(verbsOf(admin)).toEqual(['Dismiss', 'Split space'])
  })

  it('offers a duplicate Not the same, and Compare into Review', async () => {
    const side = (id: string, name: string): InboxSide => ({
      id,
      name,
      kind: 'company',
      createdAt: '2026-10-01T00:00:00.000Z',
      objectSlug: 'company',
      objectSingular: 'Company',
      sourceClass: 'manual',
      sourceCapability: null,
      label: 'manual',
      domains: [],
      identityDomain: null,
      otherNames: [],
      mentionCount: 0,
      valueCount: 0,
      spaces: [],
    })
    const html = await render(
      reviewRows([
        {
          kind: 'duplicate_candidate',
          id: 'p1',
          score: 0.9,
          reason: { shared: 'domain' },
          latestAt: '2026-10-19T00:00:00.000Z',
          a: side('a1', 'Acme'),
          b: side('b1', 'Acme Inc'),
        },
      ]),
    )
    expect(html).toContain('Acme ⇄ Acme Inc')
    expect(html).toContain('Possibly the same · domain on both')
    expect(verbsOf(html)).toEqual(['Not the same', 'Compare'])
    expect(html).toContain('href="/review?record=a1&amp;lane=duplicates"')
  })

  it("draws a watch's space as a group: ▸, its counts, Open in Review", async () => {
    const add = suggestion({
      kind: 'add_record',
      source: 'Exa',
      payload: {
        spaceId: SPACE,
        domain: 'rentwise.com',
        name: 'Rentwise',
        evidence: [],
        aliases: [],
        subspaceHint: null,
      },
    })
    const html = rowOf(await render(reviewRows([discovery(add)])), 'review')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('▸')
    expect(html).toMatch(/>Proptech \/ Property ops</)
    expect(html).toMatch(/>1 to add</)
    expect(html).toMatch(/w-30[^>]*>Via Exa</)
    expect(verbsOf(html)).toEqual(['Open in Review ›'])
    expect(html).toContain(`href="/review?space=${SPACE}"`)
  })

  it('draws a column run with Accept all and an Ask thread with Open thread', async () => {
    const patch = suggestion({
      id: 'c1',
      runId: 'run1',
      fields: [
        {
          slug: 'hq',
          name: 'HQ',
          type: 'text',
          options: null,
          isSystem: false,
          value: 'Pune',
          current: null,
          confidence: null,
        },
      ],
    })
    const run = await render(
      reviewRows([
        {
          kind: 'column_run',
          id: 'run1',
          run: {
            id: 'run1',
            task: 'Column run · HQ',
            status: 'done',
            error: null,
            rowsRun: 1,
            startedAt: '2026-10-20T10:00:00.000Z',
            author: 'Anika Rao',
          },
          attributeSlug: 'hq',
          cards: [card(patch)],
          latestAt: '2026-10-20T10:00:00.000Z',
        },
      ]),
    )
    expect(run).toMatch(/w-30[^>]*>Anika Rao</)
    expect(verbsOf(run)).toEqual(['Open in Review ›', 'Accept all 1'])

    const ask = await render(
      reviewRows([
        {
          kind: 'ask_cards',
          id: 'th1',
          title: 'Who leads Exponent?',
          cards: [card(suggestion({ id: 'k1' }))],
          latestAt: '2026-10-20T10:00:00.000Z',
        },
      ]),
    )
    expect(ask).toMatch(/w-30[^>]*>Via Ask</)
    expect(verbsOf(ask)).toEqual(['Open thread ›'])
    expect(ask).toContain('href="/ask?thread=th1"')
  })

  it('counts top-level rows in the Review tab, not their children', async () => {
    const two = (id: string) =>
      suggestion({
        id,
        kind: 'file_record',
        payload: {
          spaceId: SPACE,
          domain: `${id}.com`,
          name: id,
          evidence: [],
          entityId: PERSON,
        },
      })
    const group: InboxRow = {
      kind: 'discovery',
      id: SPACE,
      space: { id: SPACE, name: 'Property ops', path: 'Property ops' },
      via: [],
      suggestions: [two('x'), two('y')],
      latestAt: '2026-10-20T10:00:00.000Z',
    }
    const html = await render(
      reviewRows([group, card(suggestion({ id: 'z' }))]),
    )
    expect(html).toMatch(/>Review<span data-tab-count[^>]*>2</)
  })
})

describe('the Needs-you folder', () => {
  it('opens on Needs you with every row counted, then a tab per kind that has rows', async () => {
    const html = await render([task(), deal, mark])
    expect(html).not.toContain('data-section-count')
    expect(html).toContain('aria-label="Needs you by kind"')
    expect(html).toMatch(
      /aria-selected="true"[^>]*><span[^>]*>Needs you<span data-tab-count[^>]*>3</,
    )
    for (const label of ['Tasks', 'Deals', 'Marks'])
      expect(html).toMatch(new RegExp(`>${label}<span data-tab-count[^>]*>1<`))
    // The ledger is the folder's body: the open tab runs into it.
    expect(html).toMatch(/role="tabpanel"[^>]*class="[^"]*\bfolder\b/)
    expect(html).toContain('tab-open')
    expect(html).not.toMatch(/>Review</)
    expect(html).not.toMatch(/>Meetings</)
  })

  it('shows the loading row while the attention read is out', async () => {
    const html = await render([task()], { loading: true })
    expect(html).toContain('data-twinkle')
    expect(html).toContain('Loading what needs you')
  })
})

describe('the Needs-you fold', () => {
  const tasks = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      task({ key: `task:${i}`, task: { ...taskOf(i) } }),
    )
  const taskOf = (i: number) => ({
    id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
    content: `Task ${i}`,
    dueDate: '2026-10-08',
    assigneeId: 'u1',
    assigneeName: 'Anish Badri',
    entities: [],
  })

  it('folds eleven rows at eight and names what it hides', async () => {
    const html = await render(tasks(11))
    expect(html.match(/data-needs-row="task"/g)).toHaveLength(8)
    expect(html).toContain('3 more · 3 tasks')
    expect(html).toContain('Show all ›')
  })

  it('shows ten rows whole rather than fold two away', async () => {
    const html = await render(tasks(10))
    expect(html.match(/data-needs-row="task"/g)).toHaveLength(10)
    expect(html).not.toContain('Show all ›')
  })
})
