import { Window } from 'happy-dom'
import { act } from 'react'
import { ClockProvider } from '#/components/clock'
import type { Root, createRoot as CreateRoot } from 'react-dom/client'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { formValuesOf, settingsFormOf } from '#/lib/integrations/settings-form'
import { enrichmentSettings } from '#/test/plugin-settings'
import type * as RouterModule from '@tanstack/react-router'
import type { RouteComponent } from '@tanstack/react-router'
import type { MeetingNotesView } from '#/lib/server-fns'

/**
 * The settings pages' behaviour, walked route by route under a
 * memory router whose ids mirror the app's (`_app` → `settings` → page):
 * - no page draws more than one Save, and that one is the page's Save bar;
 * - a typed field shows the bar with its count, Discard restores it, and a
 *   switch saves alone;
 * - a member reads the admin pages with every control disabled under the
 *   head's "Only admins can change this" line;
 * - the four acts that break something outside the page ask first, Keep
 *   focused.
 * The loaders here hand each page fixture data; the server fns a page writes
 * through are spies.
 */

const writes = vi.hoisted(() => ({
  saveWorkspace: vi.fn(async () => ({ ok: true })),
  setBaseCurrency: vi.fn(async () => ({ ok: true })),
  removeDemoData: vi.fn(async () => ({ removed: 8, kept: 0 })),
  startWorkspaceExport: vi.fn(async () => ({ state: 'running' })),
  getWorkspaceExport: vi.fn(async () => ({ state: 'running' })),
  downloadWorkspaceExport: vi.fn(async () => ({
    url: 'http://localhost/api/blob/zip',
  })),
  saveMailbox: vi.fn(async () => ({ queued: true })),
  saveEmailSignature: vi.fn(async ({ data }: { data: { signature: string } }) =>
    data.signature.trim(),
  ),
  setSensitivityDefault: vi.fn(
    async ({ data }: { data: { sensitivity: string } }) => data.sensitivity,
  ),
  revokeApiToken: vi.fn(async () => ({ ok: true })),
  updateObject: vi.fn(async () => ({ ok: true })),
  updateAttribute: vi.fn(async () => ({ ok: true })),
  reorderAttributes: vi.fn(async () => ({ ok: true })),
  createRelationship: vi.fn(async () => ({
    a: { id: 'a', slug: 'portfolio' },
    b: { id: 'b', slug: 'funds' },
    owner: 'a',
  })),
  setMemberBanned: vi.fn(async () => ({ ok: true })),
  setMemberRole: vi.fn(async () => ({ ok: true })),
  createInvite: vi.fn(async () => ({
    url: 'http://localhost/join?token=once',
  })),
  revokeInvite: vi.fn(async () => ({ ok: true })),
  createResetLink: vi.fn(async () => ({
    url: 'http://localhost/reset?token=reset-once',
  })),
  updateTemplate: vi.fn(async () => ({ ok: true })),
  createApiToken: vi.fn(async () => ({
    id: 't9',
    name: 'Claude Desktop',
    token: 'spc_plaintext_once',
    prefix: 'spc_plai',
    scopes: ['records:read'],
  })),
  disconnectConnection: vi.fn(
    async ({ data }: { data: { connectionId: string } }) => ({
      connectionId: data.connectionId,
      revoke: 'kept',
    }),
  ),
  rebindFolder: vi.fn(async () => ({
    _tag: 'refused',
    reason:
      'Google said: notFound · the folder isn’t shared with anish@fund.example · nothing changed',
  })),
  rebindStatus: vi.fn(async () => ({})),
  setIntegrationEnabled: vi.fn(async () => undefined),
  setProviderChoice: vi.fn(async () => ({
    audience: 'workspace',
    consent: 'internal',
  })),
  saveEnrichmentOrder: vi.fn(async () => undefined),
  saveEnrichmentAuto: vi.fn(async () => undefined),
  saveEnrichmentReuse: vi.fn(async () => undefined),
  saveRecorderSettings: vi.fn(
    async ({ data }: { data: { folderIds: Array<string> } }) => ({
      folderIds: data.folderIds,
      typedNotes: false,
      transcript: false,
    }),
  ),
  connectRecorderKey: vi.fn(async () => ({
    connectionId: GRANOLA,
    email: 'anish@fund.example',
  })),
}))

vi.mock('#/lib/server-fns', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...writes,
}))

vi.mock('sonner', () => ({
  toast: Object.assign(() => undefined, {
    error: () => undefined,
    success: () => undefined,
    message: () => undefined,
  }),
}))

// Importing every settings route cold can pass the 10 s default on a busy runner.
vi.setConfig({ hookTimeout: 90_000 })

const win = new Window({ url: 'http://localhost/' })
let createRoot: typeof CreateRoot
let router: typeof RouterModule
const pages = new Map<string, RouteComponent>()

beforeAll(async () => {
  vi.stubGlobal('window', win)
  vi.stubGlobal('self', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', win.navigator)
  vi.stubGlobal('localStorage', win.localStorage)
  vi.stubGlobal('HTMLElement', win.HTMLElement)
  vi.stubGlobal('HTMLInputElement', win.HTMLInputElement)
  vi.stubGlobal('Element', win.Element)
  vi.stubGlobal('Node', win.Node)
  vi.stubGlobal('MouseEvent', win.MouseEvent)
  vi.stubGlobal('KeyboardEvent', win.KeyboardEvent)
  vi.stubGlobal('PointerEvent', win.PointerEvent)
  vi.stubGlobal('Event', win.Event)
  vi.stubGlobal('FocusEvent', win.FocusEvent)
  vi.stubGlobal('CustomEvent', win.CustomEvent)
  // What Radix's dialog, focus scope and menu reach for.
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  vi.stubGlobal('MutationObserver', win.MutationObserver)
  vi.stubGlobal('ResizeObserver', win.ResizeObserver)
  vi.stubGlobal('DOMRect', win.DOMRect)
  vi.stubGlobal('NodeFilter', win.NodeFilter)
  vi.stubGlobal('HTMLButtonElement', win.HTMLButtonElement)
  vi.stubGlobal('HTMLTextAreaElement', win.HTMLTextAreaElement)
  vi.stubGlobal('HTMLSelectElement', win.HTMLSelectElement)
  vi.stubGlobal('SVGElement', win.SVGElement)
  vi.stubGlobal('ShadowRoot', win.ShadowRoot)
  vi.stubGlobal('DocumentFragment', win.DocumentFragment)
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame.bind(win))
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame.bind(win))
  vi.stubGlobal('scrollTo', () => {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  ;({ createRoot } = await import('react-dom/client'))
  router = await import('@tanstack/react-router')
  const modules = {
    settings: await import('#/routes/_app/settings'),
    'email-calendar': await import('#/routes/_app/settings/email-calendar'),
    'email-calendar/$connectionId':
      await import('#/routes/_app/settings/email-calendar_.$connectionId'),
    files: await import('#/routes/_app/settings/files'),
    'files/$connectionId':
      await import('#/routes/_app/settings/files_.$connectionId'),
    'meeting-notes': await import('#/routes/_app/settings/meeting-notes'),
    tokens: await import('#/routes/_app/settings/tokens'),
    general: await import('#/routes/_app/settings/general'),
    members: await import('#/routes/_app/settings/members'),
    objects: await import('#/routes/_app/settings/objects'),
    'objects/$objectSlug':
      await import('#/routes/_app/settings/objects_.$objectSlug'),
    templates: await import('#/routes/_app/settings/templates'),
    currency: await import('#/routes/_app/settings/currency'),
    models: await import('#/routes/_app/settings/models'),
    search: await import('#/routes/_app/settings/search'),
    usage: await import('#/routes/_app/settings/usage'),
    plugins: await import('#/routes/_app/settings/plugins'),
    'plugins/$integrationId':
      await import('#/routes/_app/settings/plugins_.$integrationId'),
    enrichment: await import('#/routes/_app/settings/enrichment'),
    'email-forwarding': await import('#/routes/_app/settings/email-forwarding'),
    connections: await import('#/routes/_app/settings/connections'),
    'connections/$provider':
      await import('#/routes/_app/settings/connections_.$provider'),
  }
  for (const [path, mod] of Object.entries(modules)) {
    const component = mod.Route.options.component
    if (component === undefined) throw new Error(`${path} has no component`)
    pages.set(path, component)
  }
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

let root: Root

beforeEach(() => {
  for (const spy of Object.values(writes)) spy.mockClear()
  meetingNotesLoaded = meetingNotes
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  act(() => root.unmount())
  // A focus scope returns focus on a timer after it unmounts; let it run
  // while the window's event classes are still the globals.
  await new Promise((resolve) => setTimeout(resolve, 0))
  document.body.replaceChildren()
})

// ---------------------------------------------------------------------------
// Fixtures: what each loader hands its page.
// ---------------------------------------------------------------------------

const ISO = '2026-10-09T12:00:00.000Z'
const OBJECT_ID = '00000000-0000-4000-8000-0000000000f1'
const PLUGIN_ID = '00000000-0000-4000-8000-0000000000a1'
const MAIL = '00000000-0000-4000-8000-0000000000c1'
const CALENDAR = '00000000-0000-4000-8000-0000000000c2'
const DRIVE = '00000000-0000-4000-8000-0000000000c3'
const DEALS_MAIL = '00000000-0000-4000-8000-0000000000c4'
const GRANOLA = '00000000-0000-4000-8000-0000000000c5'
const FATHOM = '00000000-0000-4000-8000-0000000000c6'

/** One Granola key with Deals ticked; Granola installed. */
const meetingNotes = {
  accounts: [
    {
      connectionId: GRANOLA,
      provider: 'granola' as const,
      email: 'anish@fund.example',
      status: 'active' as const,
      errorReason: null,
      lastSyncAt: null,
      folders: [
        { id: 'fld_deals', name: 'Deals', ticked: true },
        { id: 'fld_portfolio', name: 'Portfolio', ticked: false },
        { id: 'fld_personal', name: 'Personal', ticked: false },
      ],
      foldersError: null,
      typedNotes: false,
      transcript: false,
    },
  ],
  providers: [
    {
      provider: 'granola' as const,
      label: 'Granola',
      keyHint: 'grn_…',
      plugin: 'granola',
      offer: 'connect' as const,
    },
  ],
}

/** What the Meeting notes loader hands its page; a test may swap it. */
let meetingNotesLoaded: MeetingNotesView = meetingNotes

const connection = (
  connectionId: string,
  product: string,
  externalEmail = 'anish@fund.example',
  connectedAt = '2026-10-01T09:00:00.000Z',
) => ({
  connectionId,
  provider: 'google' as const,
  product,
  externalEmail,
  scopes: [],
  status: 'active' as const,
  errorReason: null,
  lastSyncAt: null,
  connectedAt,
})

/** One Google address with Mail, Calendar and Drive; a later one with Mail. */
const accounts = {
  connections: [
    connection(MAIL, 'gmail'),
    connection(CALENDAR, 'calendar'),
    connection(DRIVE, 'drive'),
    connection(
      DEALS_MAIL,
      'gmail',
      'deals@fund.example',
      '2026-10-05T09:00:00.000Z',
    ),
  ],
  configured: ['google' as const],
  installed: ['gmail', 'google-calendar', 'google-drive', 'box'],
  enabled: ['gmail', 'google-calendar', 'google-drive', 'box'],
}

/** Google set up, Calendar switched off, one member's mail failing. */
const providerView = {
  app: {
    provider: 'google' as const,
    label: 'Google',
    configured: true,
    clientId: 'client-1',
    secretDisplay: 'set',
    secretSetAt: ISO,
    redirectUri: 'http://localhost/api/connections/google/callback',
    membersConnected: 2,
  },
  choices: { audience: 'personal' as const, consent: null },
  setup: [
    {
      product: 'drive',
      integrationId: '00000000-0000-4000-8000-0000000000b3',
      values: [
        { key: 'pickerApiKey', value: null, set: true, setAt: ISO },
        { key: 'pickerAppId', value: '123456789012', set: true, setAt: null },
      ],
    },
  ],
  uses: [
    {
      product: 'gmail',
      label: 'Gmail',
      plugin: 'gmail',
      integrationId: '00000000-0000-4000-8000-0000000000b1',
      enabled: true,
      people: 2,
      lastSyncAt: '2026-10-26T11:57:00.000Z',
      failed: 1,
      failedWho: 'Ines',
    },
    {
      product: 'calendar',
      label: 'Google Calendar',
      plugin: 'google-calendar',
      integrationId: '00000000-0000-4000-8000-0000000000b2',
      enabled: false,
      people: 0,
      lastSyncAt: null,
      failed: 0,
      failedWho: null,
    },
    {
      product: 'drive',
      label: 'Google Drive',
      plugin: 'google-drive',
      integrationId: '00000000-0000-4000-8000-0000000000b3',
      enabled: true,
      people: 1,
      lastSyncAt: '2026-10-26T09:00:00.000Z',
      failed: 0,
      failedWho: null,
    },
  ],
  connected: [
    {
      userId: 'u-admin',
      name: 'Anish',
      email: 'anish@fund.example',
      uses: 'Mail · Drive',
      state: 'ok' as const,
    },
    {
      userId: 'u-ines',
      name: 'Ines',
      email: 'ines@gmail.com',
      uses: 'Mail',
      state: 'expired' as const,
    },
  ],
  members: 6,
  mine: 'anish@fund.example',
}

/** The objects the shell lists; a test may set them. */
let shellObjects: Array<object> = []

/** The workspace row the shell hands every page; a test may give it a logo. */
const workspace: { name: string; logo: string | null } = {
  name: 'Fund One',
  logo: null,
}

const shellData = (isAdmin: boolean) => ({
  me: {
    id: isAdmin ? 'u-admin' : 'u-member',
    role: isAdmin ? 'admin' : 'member',
  },
  isAdmin,
  workspace: { ...workspace },
  members: [
    {
      id: 'u-admin',
      name: 'Anish',
      email: 'a@fund.example',
      role: 'admin',
      banned: false,
    },
    {
      id: 'u-member',
      name: 'Priya',
      email: 'p@fund.example',
      role: 'member',
      banned: false,
    },
  ],
  templates: [
    {
      id: '00000000-0000-4000-8000-0000000000e1',
      kind: 'note',
      objectKind: null,
      noteKind: null,
      name: 'Seed memo',
      body: {},
      suggestOn: ['company', 'deal'],
      archived: false,
    },
    {
      id: '00000000-0000-4000-8000-0000000000e2',
      kind: 'space',
      objectKind: null,
      noteKind: null,
      name: 'Market map',
      body: {},
      suggestOn: ['space'],
      archived: false,
    },
    {
      id: '00000000-0000-4000-8000-0000000000e3',
      kind: 'note',
      objectKind: null,
      noteKind: null,
      name: 'Old IC memo',
      body: {},
      suggestOn: [],
      archived: true,
    },
  ],
  invites: isAdmin
    ? [
        {
          id: '00000000-0000-4000-8000-0000000000e4',
          email: 'partner@fund.example',
          role: 'member',
          createdAt: ISO,
          expiresAt: new Date(Date.now() + 5 * 86_400_000 - 60_000),
        },
        {
          id: '00000000-0000-4000-8000-0000000000e5',
          email: null,
          role: 'member',
          createdAt: ISO,
          expiresAt: new Date(Date.now() + 2 * 86_400_000 - 60_000),
        },
      ]
    : [],
  integrations: 1,
  objects: shellObjects,
  fx: {
    baseCurrency: 'USD',
    rates: [
      { currency: 'EUR', date: '2026-10-01', rateToBase: 1.09 },
      { currency: 'GBP', date: '2026-09-15', rateToBase: 1.265 },
      { currency: 'EUR', date: '2026-07-01', rateToBase: 1.072 },
      { currency: 'EUR', date: '2026-04-01', rateToBase: 1.05 },
    ],
  },
})

const pluginForm = settingsFormOf(enrichmentSettings)

const pluginRow = {
  id: PLUGIN_ID,
  pluginId: 'apollo',
  name: 'Apollo',
  version: '1.0.0',
  roles: ['enrichment'],
  enabled: true,
  state: 'ok',
  reason: null,
  summary: null,
  lastRun: null,
  credits: { used: 0, cap: null },
  figure: '0 credits',
  autoEnrich: null,
  errorCount: 0,
  update: null,
  held: null,
  rollback: null,
}

const WEBSITE_ID = '00000000-0000-4000-8000-0000000000b1'
const EXA_ID = '00000000-0000-4000-8000-0000000000b2'
const ATTR_ID = '00000000-0000-4000-8000-0000000000d1'

/** The Enrichment page: Website, then Apollo on, Exa off; Employees unlinked. */
const enrichmentPage = {
  readouts: { fieldsWeek: 41, creditsToday: 3, review: 1 },
  sources: [
    {
      id: WEBSITE_ID,
      name: 'Website',
      builtIn: true,
      sends: 'nothing out · free',
      on: true,
      runnable: true,
      state: 'every new record',
      integrationId: null,
    },
    {
      id: PLUGIN_ID,
      name: 'Apollo',
      builtIn: false,
      sends: 'domain · email · LinkedIn URL',
      on: true,
      runnable: true,
      state: '3 / 100 credits today',
      integrationId: PLUGIN_ID,
    },
    {
      id: EXA_ID,
      name: 'Exa',
      builtIn: false,
      sends: 'domain',
      on: false,
      runnable: true,
      state: 'off',
      integrationId: EXA_ID,
    },
  ],
  auto: { scopes: ['deal'], spaces: [], options: [], paid: ['Apollo', 'Exa'] },
  reuse: { days: 90, stored: false },
  grids: [
    {
      kind: 'company',
      label: 'Companies',
      sources: [
        { id: WEBSITE_ID, name: 'Website' },
        { id: PLUGIN_ID, name: 'Apollo' },
        { id: EXA_ID, name: 'Exa' },
      ],
      rows: [
        {
          id: '00000000-0000-4000-8000-0000000000d0',
          slug: 'description',
          name: 'Description',
          description: null,
          type: 'text',
          options: { enrichmentKey: 'company.description' },
          filterable: false,
          isSystem: true,
          key: 'company.description',
          keyWord: 'description',
          cells: ['fills', 'next', 'none'],
          filledBy: 'Website',
        },
        {
          id: ATTR_ID,
          slug: 'employees',
          name: 'Employees',
          description: null,
          type: 'number',
          options: {},
          filterable: false,
          isSystem: false,
          key: null,
          keyWord: null,
          cells: ['none', 'none', 'none'],
          filledBy: null,
        },
      ],
    },
    { kind: 'person', label: 'People', sources: [], rows: [] },
  ],
  runs: [],
}

const loaders: Record<string, () => object> = {
  general: () => ({
    demo: { total: 8, byKind: { company: 3, person: 1, term: 3, note: 1 } },
    exported: {
      state: 'ready',
      sizeBytes: 4_404_019,
      expiresAt: '2026-11-19T12:00:00.000Z',
    },
    setUp: {
      model: true,
      team: false,
      enrichment: true,
      forwarding: false,
      google: true,
      granola: false,
      exa: false,
    },
  }),
  'email-calendar': () => ({
    view: accounts,
    address: 'deals@in.fund.example',
    signature: '',
  }),
  'email-calendar/$connectionId': () => ({ view: accounts }),
  'meeting-notes': () => meetingNotesLoaded,
  files: () => ({ view: accounts }),
  'files/$connectionId': () => ({ view: accounts }),
  tokens: () => ({
    tokens: [
      {
        id: 't1',
        name: 'laptop',
        prefix: 'sp_abc',
        scopes: [],
        readOnly: false,
        createdAt: ISO,
        lastUsedAt: null,
        revokedAt: null,
      },
    ],
  }),
  'objects/$objectSlug': () => ({
    object: {
      id: OBJECT_ID,
      slug: 'funds',
      singular: 'Fund',
      plural: 'Funds',
      icon: null,
      identityKeys: ['domain'],
      hasRecords: false,
      isSystem: false,
      archived: false,
    },
    registry: [],
    filledBy: {},
  }),
  models: () => ({
    providers: [
      {
        provider: 'anthropic',
        label: 'Anthropic',
        configured: true,
        status: 'active',
        display: 'set',
        baseUrl: null,
        headers: {},
        lastUsedAt: null,
        lastTestedAt: null,
        lastTestOk: null,
      },
    ],
    routes: [],
    sensitivityDefault: 'normal',
    embeddingPin: {
      provider: 'openai',
      model: 'text-embedding-3-small',
      dims: 768,
      pinnedAt: ISO,
    },
  }),
  search: () => ({
    settings: { pin: null, slot: null, keys: [] },
    backfill: { pin: null },
  }),
  usage: () => ({
    usage: {
      runs: [],
      loneCalls: [],
      today: { runs: 14, waiting: 6, cached: null },
    },
    run: null,
    asked: null,
    plugin: null,
    caps: {
      caps: { dailyTokens: 1000, perRunTokens: null },
      today: { used: 0, since: ISO, resetsAt: ISO },
    },
  }),
  plugins: () => ({
    rows: [pluginRow],
    registry: { available: [], error: null },
  }),
  'plugins/$integrationId': () => ({
    detail: {
      ...pluginRow,
      description: null,
      fix: null,
      form: pluginForm,
      values: pluginForm.ok
        ? formValuesOf(pluginForm.fields, { cacheDays: 30 })
        : {},
      secrets: [{ slot: 'credential', label: 'Apollo key', display: 'set' }],
      webhookUrl: null,
      autoEnrichForm: null,
      sends: ['domain', 'email', 'LinkedIn URL'],
      capabilities: [{ what: 'Fills company fields', owner: 'enrichment' }],
      runs: [],
    },
  }),
  enrichment: () => ({ page: enrichmentPage }),
  'email-forwarding': () => ({
    settings: {
      mailbox: {
        address: 'deals@fund.example',
        host: 'imap.fund.example',
        port: 993,
        useTls: true,
        folder: 'INBOX',
        cadenceMinutes: 5,
        status: 'ok',
        lastError: null,
        lastPolledAt: null,
        passwordDisplay: 'set',
      },
      lastRun: null,
      threadsToday: 3,
    },
  }),
  connections: () => ({
    rows: [
      {
        provider: 'google',
        label: 'Google',
        configured: true,
        membersConnected: 4,
        members: 6,
        testing: false,
        error: null,
      },
      {
        provider: 'box',
        label: 'Box',
        configured: false,
        membersConnected: 0,
        members: 6,
        testing: false,
        error: null,
      },
    ],
  }),
  'connections/$provider': () => ({ view: providerView }),
}

/** Every page under the shell, as its URL. */
const PATHS = [
  ...Object.keys({ ...loaders }),
  'members',
  'objects',
  'templates',
  'currency',
]
  .map(
    (p) =>
      `/settings/${p.replace('$objectSlug', 'funds').replace('$integrationId', PLUGIN_ID).replace('$connectionId', DRIVE).replace('$provider', 'google')}`,
  )
  .sort()

async function mount(path: string, isAdmin = true) {
  const {
    Outlet,
    RouterProvider,
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
  } = router
  const rootRoute = createRootRoute()
  const app = createRoute({
    getParentRoute: () => rootRoute,
    id: '_app',
    component: () => <Outlet />,
  })
  const shell = pages.get('settings')
  const settings = createRoute({
    getParentRoute: () => app,
    path: 'settings',
    loader: () => shellData(isAdmin),
    ...(shell ? { component: shell } : {}),
  })
  const children = [...pages.entries()]
    .filter(([p]) => p !== 'settings')
    .map(([p, component]) => {
      const route = createRoute({
        getParentRoute: () => settings,
        path: p,
        component,
        ...(Object.hasOwn(loaders, p) ? { loader: loaders[p] } : {}),
      })
      // A drill-in page's id carries the `_` that keeps it out of its list's
      // component, as the generated tree's `update({ id, path })` gives it;
      // `createRoute` refuses both at once, and the id is read at build.
      if (p.includes('/'))
        Object.assign(route.options, {
          id: p
            .replace('objects/', 'objects_/')
            .replace('plugins/', 'plugins_/')
            .replace('email-calendar/', 'email-calendar_/')
            .replace('files/', 'files_/')
            .replace('connections/', 'connections_/'),
        })
      return route
    })
  const r = createRouter({
    routeTree: rootRoute.addChildren([
      app.addChildren([settings.addChildren(children)]),
    ]),
    history: createMemoryHistory({
      initialEntries: [path],
    }),
  })
  await act(async () => {
    await r.load()
    root.render(
      <ClockProvider now={CLOCK_NOW}>
        <RouterProvider router={r} />
      </ClockProvider>,
    )
  })
  return r
}

const buttons = () => Array.from(document.querySelectorAll('button'))
const currency = () =>
  document.querySelector('button[aria-label="Base currency"]')
const saveControls = () =>
  buttons().filter((b) => /^sav(e|ing)/i.test(b.textContent.trim()))
const bar = () => document.querySelector('[data-save-bar]')

function input(label: string) {
  const el = document.querySelector(`input[aria-label="${label}"]`)
  if (!(el instanceof HTMLInputElement)) throw new Error(`no ${label}`)
  return el
}

/** Types into a controlled input the way React hears it. */
async function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set
  await act(async () => {
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function click(el: Element | null | undefined) {
  if (!(el instanceof HTMLElement)) throw new Error('nothing to click')
  await act(async () => {
    el.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** Opens a `···` (or any Radix menu) the way a keyboard does. */
async function openMenu(label: string) {
  const trigger = document.querySelector(`button[aria-label="${label}"]`)
  if (!(trigger instanceof HTMLElement)) throw new Error(`no ${label}`)
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const menuItem = (text: string) =>
  Array.from(
    document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]'),
  ).find((item) => item.textContent.trim() === text)

/** The head's actions, its boxed `···` aside. */
const headActions = () =>
  Array.from(document.querySelectorAll('[data-settings-head] button')).filter(
    (b) => !b.getAttribute('aria-label')?.startsWith('More for '),
  )

const byText = (text: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll('button')).find(
    (b) => b.textContent.trim() === text,
  )

// ---------------------------------------------------------------------------

/** The instant the pages' dates are printed against. */
const CLOCK_NOW = '2026-10-26T12:00:00.000Z'

describe('every settings page', () => {
  it.each(PATHS)(
    '%s draws at most one Save, and only the bar',
    async (path) => {
      await mount(path)
      expect(document.querySelector('h1')).not.toBeNull()
      const saves = saveControls()
      expect(saves.length).toBeLessThanOrEqual(1)
      for (const save of saves)
        expect(save.closest('[data-save-bar]')).not.toBeNull()
      expect(bar()?.getAttribute('data-shown')).toBe('false')
      // No footer strip: the "· admin only" caption lines are gone.
      expect(document.body.textContent).not.toMatch(/admin only/i)
    },
  )

  it.each(PATHS)(
    '%s carries one outline 32px action at most in its head, beside the ···',
    async (path) => {
      await mount(path)
      expect(headActions().length).toBeLessThanOrEqual(1)
      for (const action of headActions()) {
        expect(action.getAttribute('data-variant')).toBe('outline')
        expect(action.getAttribute('data-size')).toBe('default')
      }
    },
  )

  it.each(PATHS)(
    '%s draws the shared head, no eyebrow, and its groups as paper cards on the ground',
    async (path) => {
      await mount(path)
      const head = document.querySelector('[data-settings-head] header')
      // The shared PageHeader: the 104px paper head on the 24px edge, one ink line.
      expect(head?.className).toContain('min-h-26')
      expect(head?.className).toContain('px-6')
      expect(head?.className).toContain('border-hairline')
      expect(head?.className).not.toContain('double-rule')
      expect(head?.textContent).not.toMatch(/Settings · /)
      // Nothing under the title but the head's mono line, if any.
      const under = head?.querySelector('h1')?.nextElementSibling
      expect(
        under === null ||
          under === undefined ||
          under.className.includes('mono'),
      ).toBe(true)
      // The body is the bone ground; every group head sits on paper in a card.
      expect(document.querySelector('[data-page-body]')?.className).toContain(
        'bg-bone',
      )
      for (const group of document.querySelectorAll('[data-settings-group]')) {
        expect(group.className).not.toContain('bg-bone')
        expect(group.closest('.card')).not.toBeNull()
      }
      for (const card of document.querySelectorAll(
        '[data-settings-body] .card',
      ))
        expect(card.className).not.toMatch(/\bfolder\b|border-hairline/)
    },
  )
})

describe('group heads read as nouns', () => {
  /** The heads this slice renamed or removed; none may come back. */
  const OLD = [
    'What it switches on',
    'What it sends',
    "What's set up",
    'Who does what',
    'What fills what',
    'Sources, in order',
    'Calls outside a run',
    'Members may use',
    'Enrich automatically',
    'Waiting to join',
    'Disable or uninstall',
  ]

  it.each(PATHS)(
    '%s heads its groups with nouns, never a clause',
    async (path) => {
      await mount(path)
      const titles = Array.from(
        document.querySelectorAll('[data-settings-group] h3'),
      ).map((h) => h.textContent.trim())
      for (const title of titles) {
        expect(OLD).not.toContain(title)
        expect(title).not.toMatch(/^(What|Who)\b|,/)
      }
    },
  )
})

describe('a page of one group draws it headless', () => {
  const heads = () => document.querySelectorAll('[data-settings-group]')
  // Group cards only: a boxed readout strip is a card too.
  const cards = () =>
    Array.from(document.querySelectorAll('[data-settings-body] section.card'))

  it.each([
    '/settings/templates',
    '/settings/currency',
    '/settings/email-forwarding',
    '/settings/connections',
    '/settings/files',
    '/settings/meeting-notes',
  ])('%s draws one headless card', async (path) => {
    await mount(path)
    const headless = cards().filter(
      (c) => c.querySelector(':scope > [data-settings-group]') === null,
    )
    expect(headless).toHaveLength(1)
    expect(headless.at(0)?.getAttribute('aria-label')).toBeTruthy()
    // Templates keeps its Archived head; the others have none.
    expect(heads()).toHaveLength(path === '/settings/templates' ? 1 : 0)
  })

  it('Members draws no head without invites, and People and Invites with', async () => {
    await mount('/settings/members', false)
    expect(heads()).toHaveLength(0)
    expect(
      document.querySelector('section[aria-label="People"]'),
    ).not.toBeNull()
    act(() => root.unmount())
    document.body.replaceChildren()
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await mount('/settings/members')
    expect(
      Array.from(heads()).map((h) => h.querySelector('h3')?.textContent),
    ).toEqual(['People', 'Invites'])
  })

  it('Models keeps the column heads on Providers and Routing', async () => {
    await mount('/settings/models')
    const columns = Array.from(
      document.querySelectorAll('[data-settings-columns]'),
    ).map((c) => c.closest('.card')?.querySelector('h3')?.textContent)
    expect(columns).toEqual(['Providers', 'Routing'])
  })
})

describe('saving', () => {
  it('collects a typed field into the Save bar; Discard restores the stored value', async () => {
    await mount('/settings/general')
    const name = input('Workspace name')
    expect(name.value).toBe('Fund One')

    await type(name, 'Fund Two')
    expect(bar()?.getAttribute('data-shown')).toBe('true')
    expect(bar()?.textContent).toContain('1 change')

    await click(currency())
    await click(
      Array.from(document.querySelectorAll('[cmdk-item]')).find(
        (el) => el.textContent.trim() === 'EUR · Euro',
      ),
    )
    expect(currency()?.textContent).toContain('EUR · Euro')
    expect(bar()?.textContent).toContain('2 changes')

    await click(byText('Discard', bar() ?? document))
    expect(input('Workspace name').value).toBe('Fund One')
    expect(currency()?.textContent).toContain('USD · US dollar')
    expect(bar()?.getAttribute('data-shown')).toBe('false')
    expect(writes.saveWorkspace).not.toHaveBeenCalled()
  })

  it('writes every dirty draft from the bar', async () => {
    await mount('/settings/general')
    await type(input('Workspace name'), 'Fund Two')
    const save = saveControls().at(0)
    await click(save)
    expect(writes.saveWorkspace).toHaveBeenCalledWith({
      data: { name: 'Fund Two' },
    })
    expect(bar()?.getAttribute('data-shown')).toBe('false')
  })

  it('saves the email signature through the bar, with no account connected', async () => {
    const original = loaders['email-calendar']
    loaders['email-calendar'] = () => ({
      view: { ...accounts, connections: [] },
      address: null,
      signature: '',
    })
    try {
      await mount('/settings/email-calendar')
      expect(document.body.textContent).toContain('No accounts connected.')
      const card = Array.from(
        document.querySelectorAll('[data-settings-group]'),
      )
        .find((g) => g.querySelector('h3')?.textContent === 'Email')
        ?.closest('.card')
      const box = card?.querySelector('textarea[aria-label="Email signature"]')
      if (!(box instanceof HTMLTextAreaElement)) throw new Error('no signature')
      expect(box.className).toContain('font-serif')
      // The card comes after what the page already drew.
      const heads = Array.from(
        document.querySelectorAll('[data-settings-group] h3'),
      ).map((h) => h.textContent)
      expect(heads).toEqual(['Accounts', 'Bcc address', 'Email'])

      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set
      await act(async () => {
        setter?.call(box, 'Anish Badri\nPartner, Fund')
        box.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(bar()?.getAttribute('data-shown')).toBe('true')
      expect(bar()?.textContent).toContain('1 change')
      await click(saveControls().at(0))
      expect(writes.saveEmailSignature).toHaveBeenCalledWith({
        data: { signature: 'Anish Badri\nPartner, Fund' },
      })
      expect(bar()?.getAttribute('data-shown')).toBe('false')
    } finally {
      loaders['email-calendar'] = original
    }
  })

  it('saves a switch at once, without the bar', async () => {
    await mount('/settings/email-forwarding')
    const tls = document.querySelector('button[role="switch"]')
    await click(tls)
    expect(writes.saveMailbox).toHaveBeenCalledTimes(1)
    expect(writes.saveMailbox).toHaveBeenCalledWith({
      data: expect.objectContaining({
        useTls: false,
        host: 'imap.fund.example',
      }),
    })
    expect(bar()?.getAttribute('data-shown')).toBe('false')
  })
})

describe('a member on an admin page', () => {
  it.each([
    '/settings/models',
    '/settings/search',
    '/settings/plugins',
    `/settings/plugins/${PLUGIN_ID}`,
    '/settings/enrichment',
    '/settings/email-forwarding',
  ])(
    '%s reads with every control disabled and says whom to ask',
    async (path) => {
      await mount(path, false)
      const line = document.querySelector('[data-read-only]')
      expect(line?.textContent).toBe('Only admins can change this · ask Anish')
      const section = document.querySelector('section')
      const controls = Array.from(
        section?.querySelectorAll('button, input, textarea, select') ?? [],
      )
      expect(controls.length).toBeGreaterThan(0)
      for (const c of controls)
        expect(
          c.closest('fieldset[disabled]'),
          `${c.tagName} ${c.getAttribute('aria-label') ?? c.textContent}`,
        ).not.toBeNull()
    },
  )

  it('reads a page members may change without the line', async () => {
    await mount('/settings/tokens', false)
    expect(document.querySelector('[data-read-only]')).toBeNull()
  })

  it('reads Caps disabled on Usage & limits, the run log open', async () => {
    await mount('/settings/usage', false)
    const lines = document.querySelectorAll('[data-read-only]')
    expect(lines).toHaveLength(1)
    expect(
      input('Daily token cap').closest('fieldset[disabled]'),
    ).not.toBeNull()
  })
})

describe('the four acts that break something elsewhere ask first', () => {
  const dialog = () => document.querySelector('[role="dialog"]')
  const focused = () => document.activeElement?.textContent.trim()

  it('revoking an API token', async () => {
    await mount('/settings/tokens')
    // The token's one verb is its own button: a menu of one is that item.
    await click(byText('Revoke…'))
    expect(dialog()?.textContent).toContain('Revoke laptop?')
    expect(dialog()?.textContent).toContain('It cannot come back')
    expect(focused()).toBe('Cancel')
    expect(writes.revokeApiToken).not.toHaveBeenCalled()
    await click(byText('Cancel', dialog() ?? document))
    expect(writes.revokeApiToken).not.toHaveBeenCalled()
  })

  it('archiving an object', async () => {
    await mount('/settings/objects/funds')
    await openMenu('More for Funds')
    await click(menuItem('Archive…'))
    // The verb runs once the menu has handed focus back, then asks.
    await vi.waitFor(() =>
      expect(dialog()?.textContent).toContain('Archive Funds?'),
    )
    expect(dialog()?.textContent).toContain('pickers skip it')
    expect(focused()).toBe('Cancel')
    expect(writes.updateObject).not.toHaveBeenCalled()
  })

  it('unticking an identity key', async () => {
    await mount('/settings/objects/funds')
    const domain = document.querySelector(
      'button[role="checkbox"][aria-checked="true"]',
    )
    await click(domain)
    expect(dialog()?.textContent).toContain('Stop matching funds on')
    expect(dialog()?.textContent).toContain('attribute is deleted')
    expect(focused()).toBe('Cancel')
    expect(writes.updateObject).not.toHaveBeenCalled()
    await click(byText('Untick', dialog() ?? document))
    expect(writes.updateObject).toHaveBeenCalledWith({
      data: { id: OBJECT_ID, identityKeys: [] },
    })
  })

  it('suspending a member', async () => {
    await mount('/settings/members')
    await openMenu('More for Priya')
    await click(menuItem('Suspend access…'))
    // The verb runs once the menu has handed focus back, then asks.
    await vi.waitFor(() =>
      expect(dialog()?.textContent).toContain('Suspend Priya?'),
    )
    expect(dialog()?.textContent).toContain('cannot sign in until restored')
    expect(writes.setMemberBanned).not.toHaveBeenCalled()
  })
})

describe('General, by sheet 01', () => {
  const groups = () =>
    Array.from(document.querySelectorAll('[data-settings-group] h3')).map((h) =>
      h.textContent.trim(),
    )

  it('groups Identity and Defaults under caps labels', async () => {
    await mount('/settings/general')
    expect(groups().slice(0, 2)).toEqual(['Identity', 'Defaults'])
    for (const h3 of document.querySelectorAll('[data-settings-group] h3'))
      expect(h3.className).toContain('label-caps')
    const text = document.body.textContent
    expect(text.indexOf('Name')).toBeLessThan(text.indexOf('Base currency'))
  })

  const tile = () => document.querySelector('[data-logo-tile]')

  it('draws Identity as one row: a 64px tile that opens the file picker, the name beside it, no Remove without a logo', async () => {
    await mount('/settings/general')
    const card = tile()?.closest('.card')
    expect(card?.querySelectorAll('[data-settings-row]')).toHaveLength(1)
    const row = card?.querySelector('[data-settings-row]')
    expect(
      row?.querySelector('input[aria-label="Workspace name"]'),
    ).not.toBeNull()
    expect(tile()?.className).toContain('size-16')
    expect(
      tile()?.querySelector('[data-monogram]')?.getAttribute('style'),
    ).toContain('width: 64px')
    expect(tile()?.getAttribute('aria-label')).toBe('Upload logo')
    const picker = document.querySelector('input[type="file"]')
    if (!(picker instanceof HTMLInputElement)) throw new Error('no picker')
    const opened = vi.fn()
    picker.addEventListener('click', opened)
    await click(tile())
    expect(opened).toHaveBeenCalledTimes(1)
    expect(byText('Remove')).toBeUndefined()
    expect(byText('Upload')).toBeUndefined()
  })

  it('names the tile Replace and offers Remove in the end lane once a logo is saved', async () => {
    workspace.logo = '/api/blob/logo'
    try {
      await mount('/settings/general')
      expect(tile()?.getAttribute('aria-label')).toBe('Replace logo')
      expect(byText('Remove')?.closest('[data-settings-end]')).not.toBeNull()
    } finally {
      workspace.logo = null
    }
  })

  it('reads Base currency as a Select, USD · US dollar, with no hint, and saves the chosen code', async () => {
    await mount('/settings/general')
    expect(currency()?.textContent).toContain('USD · US dollar')
    const row = currency()?.closest('.border-b')
    expect(row?.textContent).not.toMatch(/re-prices|ledgers keep/)
    await click(currency())
    await click(
      Array.from(document.querySelectorAll('[cmdk-item]')).find(
        (el) => el.textContent.trim() === 'GBP · British pound',
      ),
    )
    await click(saveControls().at(0))
    expect(writes.setBaseCurrency).toHaveBeenCalledWith({
      data: { currency: 'GBP' },
    })
  })
})

describe('General · Data, the workspace export', () => {
  const row = () =>
    Array.from(document.querySelectorAll('[data-settings-row]')).find(
      (el) =>
        el.querySelector('.font-medium')?.textContent === 'Export workspace',
    )

  it('offers Download with the zip size beside Export again, under Data', async () => {
    await mount('/settings/general')
    const card = row()?.closest('.card')
    expect(card?.querySelector('[data-settings-group] h3')?.textContent).toBe(
      'Data',
    )
    expect(byText('Download · 4.2 MB', row())).toBeDefined()
    expect(byText('Export again', row())).toBeDefined()
    expect(
      row()?.querySelector('[data-state-tone="ok"]')?.textContent,
    ).toContain('Ready until')
  })

  it('starts an export and follows it to Exporting', async () => {
    const original = loaders.general
    loaders.general = () => ({ ...original(), exported: { state: 'none' } })
    try {
      await mount('/settings/general')
      expect(byText('Download · 4.2 MB', row())).toBeUndefined()
      await click(byText('Export', row()))
      expect(writes.startWorkspaceExport).toHaveBeenCalledTimes(1)
      expect(
        row()?.querySelector('[data-state-tone="wait"]')?.textContent,
      ).toBe('Exporting')
      expect(byText('Export', row())?.disabled).toBe(true)
    } finally {
      loaders.general = original
    }
  })

  it('is read-only for a member', async () => {
    await mount('/settings/general', false)
    const controls = Array.from(row()?.querySelectorAll('button') ?? [])
    expect(controls.map((b) => b.textContent.trim())).toEqual([
      'Download · 4.2 MB',
      'Export again',
    ])
    for (const c of controls)
      expect(c.closest('fieldset[disabled]')).not.toBeNull()
  })
})

describe('General, after the first run (D80)', () => {
  const dialog = () => document.querySelector('[role="dialog"]')

  it('removes the demo only after a confirm naming its counts', async () => {
    await mount('/settings/general')
    await click(byText('Remove demo data'))
    expect(dialog()?.textContent).toContain('Remove the demo data?')
    expect(dialog()?.textContent).toContain('3 companies')
    expect(dialog()?.textContent).toContain('1 person')
    expect(writes.removeDemoData).not.toHaveBeenCalled()
    await click(byText('Remove demo data', dialog() ?? document))
    expect(writes.removeDemoData).toHaveBeenCalledTimes(1)
  })

  it('lists the seven pieces in Setup, unfinished first, each end lane a tick or Set up ›', async () => {
    await mount('/settings/general')
    const card = Array.from(document.querySelectorAll('[data-settings-group]'))
      .find((g) => g.querySelector('h3')?.textContent === 'Setup')
      ?.closest('.card')
    expect(card?.querySelector('[data-settings-group]')?.textContent).toBe(
      'Setup3 of 7',
    )
    const rows = Array.from(card?.querySelectorAll('[data-settings-row]') ?? [])
    const labels = rows.map((r) => r.querySelector('.font-medium')?.textContent)
    // Not set up (in their order), then set up (in theirs).
    expect(labels).toEqual([
      'Team',
      'Email forwarding',
      'Granola',
      'Exa',
      'AI model',
      'Enrichment',
      'Google',
    ])
    for (const [i, row] of rows.entries()) {
      const end = row.querySelector('[data-settings-end]')
      const tick = end?.querySelector('[data-setup-done]')
      const link = end?.querySelector('a')
      // One thing in the end lane: a tick or Set up ›, never both.
      expect(end?.children).toHaveLength(1)
      if (i < 4) {
        expect(tick).toBeNull()
        expect(link?.textContent).toBe('Set up ›')
      } else {
        expect(tick).not.toBeNull()
        expect(link).toBeNull()
      }
      expect(end?.textContent).not.toMatch(/\bset\b|not set|Open/)
    }
    expect(card?.querySelector('[data-state-tone]')).toBeNull()
  })

  it('opens the piece from anywhere on its row', async () => {
    const r = await mount('/settings/general')
    const row = Array.from(
      document.querySelectorAll('[data-settings-row]'),
    ).find((el) => el.querySelector('.font-medium')?.textContent === 'AI model')
    await click(row?.querySelector('.font-medium'))
    expect(r.state.location.pathname).toBe('/settings/models')
  })

  it('draws no Setup card at 7 of 7', async () => {
    const original = loaders.general
    loaders.general = () => ({
      ...original(),
      setUp: {
        model: true,
        team: true,
        enrichment: true,
        forwarding: true,
        google: true,
        granola: true,
        exa: true,
      },
    })
    try {
      await mount('/settings/general')
      expect(
        Array.from(document.querySelectorAll('[data-settings-group] h3')).map(
          (h) => h.textContent,
        ),
      ).not.toContain('Setup')
      expect(document.body.textContent).not.toContain('AI model')
    } finally {
      loaders.general = original
    }
  })
})

describe('the accounts pages, by the job an account does', () => {
  const text = () => document.body.textContent
  const rowsNamed = (email: string) =>
    Array.from(document.querySelectorAll('a[aria-label]')).filter(
      (a) => a.getAttribute('aria-label') === `Options for ${email}`,
    )

  it('lists a Google address with Mail and Calendar once on Email & calendar, the earliest mail account as Default', async () => {
    await mount('/settings/email-calendar')
    expect(rowsNamed('anish@fund.example')).toHaveLength(1)
    expect(rowsNamed('deals@fund.example')).toHaveLength(1)
    expect(text()).toContain('Mail · Calendar')
    expect(
      document.querySelectorAll('[title="New email sends from this account"]'),
    ).toHaveLength(1)
    expect(text()).toContain('Connect Google')
    expect(text()).toContain('deals@in.fund.example')
    expect(
      document.querySelector('a[href="/settings/email-forwarding"]'),
    ).not.toBeNull()
  })

  it('lists the same address on Files for its Drive row', async () => {
    await mount('/settings/files')
    expect(rowsNamed('anish@fund.example')).toHaveLength(1)
    expect(rowsNamed('deals@fund.example')).toHaveLength(0)
    expect(rowsNamed('anish@fund.example')[0]?.getAttribute('href')).toBe(
      `/settings/files/${DRIVE}`,
    )
  })

  it('shows Set up Box › to an admin and "Ask an admin" to a member while Box is not set up', async () => {
    await mount('/settings/files')
    expect(
      document.querySelector('section a[href="/settings/connections/box"]')
        ?.textContent,
    ).toBe('Set up Box ›')
    expect(text()).not.toContain('Ask an admin')
    expect(text()).not.toContain('Install')
    await mount('/settings/files', false)
    expect(
      document.querySelector('section a[href^="/settings/connections"]'),
    ).toBeNull()
    expect(text()).toContain('Ask an admin')
  })

  it('reads Not available yet where the image shipped no plugin for the product', async () => {
    const original = loaders['email-calendar']
    loaders['email-calendar'] = () => ({
      view: { ...accounts, installed: [], enabled: [] },
      address: null,
      signature: '',
    })
    try {
      await mount('/settings/email-calendar')
      expect(text()).toContain('Not available yet')
      expect(
        document.querySelector('section a[href^="/settings/plugins"]'),
      ).toBeNull()
    } finally {
      loaders['email-calendar'] = original
    }
  })

  it('unticks Drive on the account page: a confirm naming what stays, then that row alone', async () => {
    const dialog = () => document.querySelector('[role="dialog"]')
    await mount(`/settings/files/${DRIVE}`)
    const ticks = Array.from(
      document.querySelectorAll('button[role="checkbox"]'),
    ).map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-checked')])
    expect(ticks).toEqual([
      ['Mail', 'true'],
      ['Calendar', 'true'],
      ['Drive', 'true'],
    ])
    await click(
      document.querySelector('button[role="checkbox"][aria-label="Drive"]'),
    )
    expect(dialog()?.textContent).toContain(
      'Stop using anish@fund.example for Drive?',
    )
    expect(dialog()?.textContent).toContain('Mail · Calendar stay connected')
    expect(writes.disconnectConnection).not.toHaveBeenCalled()
    const confirm = Array.from(dialog()?.querySelectorAll('button') ?? []).find(
      (b) => b.textContent.trim().startsWith('Disconnect'),
    )
    await click(confirm)
    expect(writes.disconnectConnection).toHaveBeenCalledTimes(1)
    expect(writes.disconnectConnection).toHaveBeenCalledWith({
      data: { connectionId: DRIVE },
    })
  })

  describe('a storage account’s bound folders', () => {
    const NOW = '2026-10-12T12:00:00.000Z'
    const binding = {
      provider: 'google',
      targetKind: 'deal',
      targetObjectSlug: null,
      error: null,
      files: 0,
    }
    const health = {
      bindings: [
        {
          ...binding,
          id: '00000000-0000-4000-8000-0000000000e1',
          folderPath: 'My Drive / Flent / Data room',
          targetId: '00000000-0000-4000-8000-0000000000f1',
          targetName: 'Flent',
          status: 'active',
          lastSyncedAt: '2026-10-12T11:57:00.000Z',
          connectionId: DRIVE,
          files: 128,
          onAccount: true,
        },
        {
          ...binding,
          id: '00000000-0000-4000-8000-0000000000e2',
          folderPath: 'My Drive / Vayu / Legal',
          targetId: '00000000-0000-4000-8000-0000000000f2',
          targetName: 'Vayu',
          status: 'error',
          error: 'Google said: File not found',
          lastSyncedAt: '2026-10-10T12:00:00.000Z',
          connectionId: DRIVE,
          onAccount: true,
        },
        {
          ...binding,
          id: '00000000-0000-4000-8000-0000000000e3',
          folderPath: 'My Drive / Ohmium',
          targetId: '00000000-0000-4000-8000-0000000000f3',
          targetName: 'Ohmium',
          status: 'paused',
          error: 'Priya disconnected 2026-10-09',
          lastSyncedAt: null,
          connectionId: null,
          onAccount: false,
        },
      ],
      exports: [
        {
          targetId: '00000000-0000-4000-8000-0000000000f4',
          targetName: 'Fund docs',
          count: 3,
          since: '2026-10-09T08:00:00.000Z',
        },
      ],
      choices: [
        {
          connectionId: DRIVE,
          email: 'anish@fund.example',
          label: 'Drive',
          status: 'active',
        },
      ],
      now: NOW,
    }
    const withHealth = async (run: () => Promise<void>) => {
      const original = loaders['files/$connectionId']
      loaders['files/$connectionId'] = () => ({
        view: accounts,
        bindings: health,
      })
      try {
        await run()
      } finally {
        loaders['files/$connectionId'] = original
      }
    }
    const dialog = () => document.querySelector('[role="dialog"]')

    it('lists each folder with its record, its status and the verb that fixes it, then the waiting exports', async () => {
      await withHealth(async () => {
        await mount(`/settings/files/${DRIVE}`)
        expect(text()).toContain('Bound folders')
        expect(text()).toContain('In sync · 3m · 128 files')
        expect(text()).toContain('Google said: File not found · 2d')
        expect(text()).toContain('Paused · Priya disconnected 9 Oct')
        expect(
          document
            .querySelector('a[aria-label="Open Flent"]')
            ?.getAttribute('href'),
        ).toBe('/deals/00000000-0000-4000-8000-0000000000f1?tab=files')
        expect(
          document.querySelector('button[aria-label="Re-bind Legal"]'),
        ).not.toBeNull()
        expect(
          document.querySelector('button[aria-label="Re-bind Ohmium"]'),
        ).not.toBeNull()
        expect(text()).toContain('3 files waiting for a Drive connection')
        expect(text()).toContain('since 9 Oct · Fund docs')
      })
    })

    it('draws no Exports ledger when nothing waits', async () => {
      const original = loaders['files/$connectionId']
      loaders['files/$connectionId'] = () => ({
        view: accounts,
        bindings: { ...health, exports: [] },
      })
      try {
        await mount(`/settings/files/${DRIVE}`)
        expect(text()).not.toContain('Exports')
      } finally {
        loaders['files/$connectionId'] = original
      }
    })

    it('Disconnect warns with the count of folders that pause, and deletes nothing', async () => {
      await withHealth(async () => {
        await mount(`/settings/files/${DRIVE}`)
        await click(
          document.querySelector('button[role="checkbox"][aria-label="Drive"]'),
        )
        expect(dialog()?.textContent).toContain(
          '2 bound folders pause until someone re-binds them with their own connection. Nothing already copied is deleted.',
        )
      })
    })

    it('Re-bind opens a window that checks the folder on the reader’s connection and says a refusal in the provider’s words', async () => {
      writes.rebindFolder.mockClear()
      await withHealth(async () => {
        await mount(`/settings/files/${DRIVE}`)
        await click(
          document.querySelector('button[aria-label="Re-bind Legal"]'),
        )
        expect(writes.rebindFolder).toHaveBeenCalledWith({
          data: {
            bindingId: '00000000-0000-4000-8000-0000000000e2',
            connectionId: DRIVE,
            commit: false,
          },
        })
        expect(dialog()?.textContent).toContain('My Drive / Vayu / Legal')
        expect(dialog()?.textContent).toContain('anish@fund.example · Drive')
        expect(dialog()?.textContent).toContain(
          'Google said: notFound · the folder isn’t shared with anish@fund.example · nothing changed',
        )
        expect(dialog()?.textContent).toContain('re-lists · no duplicates')
        expect(dialog()?.textContent).toContain('Try again')
      })
    })
  })

  it("ticks Calendar on an account without it: that product's own consent, for that address, back to the page", async () => {
    const assign = vi.spyOn(win.location, 'assign').mockImplementation(() => {})
    try {
      await mount(`/settings/email-calendar/${DEALS_MAIL}`)
      const calendar = document.querySelector(
        'button[role="checkbox"][aria-label="Calendar"]',
      )
      expect(calendar?.getAttribute('aria-checked')).toBe('false')
      await click(calendar)
      expect(assign).toHaveBeenCalledWith(
        `/api/connections/google/start?product=calendar&return=${encodeURIComponent(`/settings/email-calendar/${DEALS_MAIL}`)}&account=deals%40fund.example`,
      )
    } finally {
      assign.mockRestore()
    }
  })
})

describe('the AI pages, as D81 splits them', () => {
  it('Models opens on the sensitivity floor as a Segmented, and choosing Sensitive writes it at once', async () => {
    await mount('/settings/models')
    const heads = Array.from(document.querySelectorAll('h3')).map((h) =>
      h.textContent.trim(),
    )
    expect(heads.at(0)).toBe('Sensitivity')
    expect(document.body.textContent).toContain(
      'a record can be raised, never lowered',
    )
    const radios = Array.from(
      document.querySelectorAll('[role="radiogroup"] button[role="radio"]'),
    )
    expect(radios.map((r) => r.textContent)).toEqual(['Normal', 'Sensitive'])
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
    ])
    // The chosen floor's line, and only that one.
    expect(document.body.textContent).toContain('Any routed model may read it.')
    expect(document.body.textContent).not.toContain(
      'Only local models read it, and no plugin sees it.',
    )
    await click(radios.at(1))
    expect(writes.setSensitivityDefault).toHaveBeenCalledWith({
      data: { sensitivity: 'sensitive' },
    })
    expect(bar()?.getAttribute('data-shown')).toBe('false')
  })

  it('Models reads Set up on an unset provider and opens one provider at a time', async () => {
    const original = loaders.models
    const unset = (provider: string, label: string) => ({
      provider,
      label,
      configured: false,
      status: null,
      display: null,
      baseUrl: null,
      headers: {},
      lastUsedAt: null,
      lastTestedAt: null,
      lastTestOk: null,
    })
    loaders.models = () => ({
      ...original(),
      providers: [
        {
          provider: 'anthropic',
          label: 'Anthropic',
          configured: true,
          status: 'active',
          display: '••••7Hq2',
          baseUrl: null,
          headers: {},
          lastUsedAt: ISO,
          lastTestedAt: ISO,
          lastTestOk: true,
        },
        unset('openai', 'OpenAI'),
        unset('ollama', 'Ollama'),
      ],
    })
    try {
      await mount('/settings/models')
      const row = (p: string) =>
        document.querySelector(`[data-provider="${p}"]`)
      expect(row('anthropic')?.textContent).toContain('works')
      expect(byText('Edit', row('anthropic') ?? document)).toBeDefined()
      expect(byText('Set up', row('openai') ?? document)).toBeDefined()
      expect(row('openai')?.textContent).toContain('not set up')
      expect(row('ollama')?.textContent).toContain('local')
      // Closed, no provider's fields are drawn.
      expect(
        document.querySelectorAll('input[aria-label$="base URL"]'),
      ).toHaveLength(0)

      await click(byText('Set up', row('openai') ?? document))
      expect(
        document.querySelectorAll('input[aria-label$="base URL"]'),
      ).toHaveLength(1)
      expect(input('OpenAI API key').value).toBe('')

      await click(byText('Edit', row('anthropic') ?? document))
      const urls = Array.from(
        document.querySelectorAll('input[aria-label$="base URL"]'),
      ).map((i) => i.getAttribute('aria-label'))
      expect(urls).toEqual(['Anthropic base URL'])

      await type(input('Anthropic base URL'), 'https://gateway.example/v1')
      expect(bar()?.textContent).toContain('1 change')
      expect(
        saveControls().every((b) => b.closest('[data-save-bar]') !== null),
      ).toBe(true)
    } finally {
      loaders.models = original
    }
  })

  it('names the jobs as the sheet does, with no description lines', async () => {
    await mount('/settings/models')
    const heads = Array.from(document.querySelectorAll('h3')).map((h) =>
      h.textContent.trim(),
    )
    expect(heads).toContain('Routing')
    const text = document.body.textContent
    // The job in words; its lane id waits in the tooltip.
    const jobs = Array.from(document.querySelectorAll('[data-lane]')).map(
      (j) => [j.getAttribute('data-lane'), j.textContent],
    )
    expect(jobs).toEqual([
      ['extract', 'Read documents'],
      ['classify', 'Sort'],
      ['synthesize', 'Write'],
      ['vision', 'Read images'],
      ['research', 'Web research'],
    ])
    // The job's lane holds the words alone.
    for (const job of document.querySelectorAll('[data-lane]'))
      expect(job.parentElement?.textContent).toBe(job.textContent)
    expect(text).not.toContain('A lane with no model routed')
    expect(text).toContain('Everyday records')
    expect(text).toContain('Sensitive records')
  })

  it('collapses the routing grid to one row with no provider set up', async () => {
    const original = loaders.models
    loaders.models = () => ({
      ...original(),
      providers: [
        {
          provider: 'openai',
          label: 'OpenAI',
          configured: false,
          status: null,
          display: null,
          baseUrl: null,
          headers: {},
          lastUsedAt: null,
          lastTestedAt: null,
          lastTestOk: null,
        },
      ],
    })
    try {
      await mount('/settings/models')
      const collapsed = document.querySelector('[data-routing-collapsed]')
      expect(collapsed?.textContent).toBe('RoutingSet up a provider ›')
      expect(collapsed?.querySelector('a')?.getAttribute('href')).toBe(
        '#providers',
      )
      expect(document.querySelector('#providers')).not.toBeNull()
      // No grid: no head, no lane heads, no cells, no Embeddings line.
      const heads = Array.from(document.querySelectorAll('h3')).map((h) =>
        h.textContent.trim(),
      )
      expect(heads).not.toContain('Routing')
      expect(document.querySelectorAll('[data-lane]')).toHaveLength(0)
      expect(
        document.querySelectorAll('button[aria-label$=", normal"]'),
      ).toHaveLength(0)
      expect(document.body.textContent).not.toContain('Everyday records')
      expect(document.body.textContent).not.toContain('set in Search ›')
    } finally {
      loaders.models = original
    }
  })

  it('the routing grid has no Embed row, and one line pointing to Search', async () => {
    await mount('/settings/models')
    const lanes = Array.from(
      document.querySelectorAll('button[aria-label$=", normal"]'),
    ).map((b) => b.getAttribute('aria-label'))
    expect(lanes).toEqual([
      'extract lane, normal',
      'classify lane, normal',
      'synthesize lane, normal',
      'vision lane, normal',
      'research lane, normal',
    ])
    const link = document.querySelector('section a[href="/settings/search"]')
    expect(link?.textContent).toBe('set in Search ›')
    expect(link?.closest('li')?.textContent).toBe(
      'Embeddings · text-embedding-3-small · set in Search ›',
    )
  })

  it('Search names the Models key it reuses, and "Use a different key" asks for its own', async () => {
    const original = loaders.search
    loaders.search = () => ({
      settings: {
        pin: null,
        slot: null,
        keys: [
          {
            provider: 'openai',
            label: 'OpenAI',
            configured: true,
            source: 'models',
            display: 'sk-…0000',
            baseUrl: null,
            lastTestedAt: null,
            lastTestOk: null,
            testedModel: null,
          },
        ],
      },
      backfill: { pin: null },
    })
    try {
      await mount('/settings/search')
      const reuse = document.querySelector('#embed-openai-reuse')
      expect(reuse?.getAttribute('aria-checked')).toBe('true')
      expect(document.body.textContent).toContain(
        'Use the OpenAI key from Models',
      )
      expect(
        document.querySelector('input[aria-label="OpenAI embedding API key"]'),
      ).toBeNull()
      await click(byText('Use a different key'))
      expect(reuse?.getAttribute('aria-checked')).toBe('false')
      expect(input('OpenAI embedding API key').value).toBe('')
    } finally {
      loaders.search = original
    }
  })
})

describe('Integrations → Enrichment (D76)', () => {
  const rows = () =>
    Array.from(document.querySelectorAll('[data-block="sources"] li'))

  it('lists the sources in the stored order with what each sends', async () => {
    await mount('/settings/enrichment')
    expect(rows().map((r) => r.getAttribute('data-source'))).toEqual([
      'website',
      'Apollo',
      'Exa',
    ])
    const text = rows().map((r) => r.textContent)
    expect(text[0]).toContain('built in')
    expect(text[0]).toContain('sends nothing out · free')
    expect(text[1]).toContain('sends domain · email · LinkedIn URL')
    expect(text[2]).toContain('off')
  })

  it('writes the order at once: Apollo moved above the Website, Exa switched on', async () => {
    await mount('/settings/enrichment')
    await click(document.querySelector('button[aria-label="Move Apollo up"]'))
    expect(writes.saveEnrichmentOrder).toHaveBeenLastCalledWith({
      data: { ids: [PLUGIN_ID, WEBSITE_ID] },
    })
    await click(document.querySelector('button[aria-label="Ask Exa"]'))
    expect(writes.saveEnrichmentOrder).toHaveBeenLastCalledWith({
      data: { ids: [PLUGIN_ID, WEBSITE_ID, EXA_ID] },
    })
    expect(bar()?.getAttribute('data-shown')).toBe('false')
  })

  it('ticks a trigger at once, and collects the reuse days into the Save bar', async () => {
    await mount('/settings/enrichment')
    await click(document.querySelector('#auto-space'))
    expect(writes.saveEnrichmentAuto).toHaveBeenCalledWith({
      data: { scopes: ['deal', 'space'], spaces: [] },
    })
    await type(input('Re-use days'), '30')
    expect(bar()?.textContent).toContain('1 change')
    await click(saveControls().at(0))
    expect(writes.saveEnrichmentReuse).toHaveBeenCalledWith({
      data: { days: 30 },
    })
  })

  it('shows which source fills each linked attribute, and an unlinked one as not linked with Fill from…', async () => {
    await mount('/settings/enrichment')
    const grid = document.querySelector('#fields')
    const description = grid?.querySelector('[data-attribute="description"]')
    expect(description?.querySelectorAll('[data-cell="fills"]')).toHaveLength(1)
    const employees = grid?.querySelector('[data-attribute="employees"]')
    expect(employees?.textContent).toContain('yours')
    expect(employees?.textContent).toContain('not linked')
    expect(byText('Fill from…', employees ?? document)).toBeDefined()
  })
})

describe('the workspace and integration forms, by sheets 02, 05, 07 and 08', () => {
  const dialog = () => document.querySelector('[role="dialog"]')
  const groups = () =>
    Array.from(document.querySelectorAll('[data-settings-group]')).map((g) =>
      g.textContent.trim(),
    )

  it('Members: a People ledger with a role Select per row, Invite in the head, and the waiting invites', async () => {
    await mount('/settings/members')
    expect(groups()).toEqual(['People2', 'Invites2'])
    // Two named lanes tell themselves apart: no column-head row.
    expect(document.querySelector('[data-settings-columns]')).toBeNull()
    const rows = Array.from(document.querySelectorAll('[data-member-row]'))
    expect(rows).toHaveLength(2)
    // You read your own role; another member's is a Select and a ···.
    expect(rows.at(0)?.querySelector('[role="combobox"]')).toBeNull()
    expect(rows.at(0)?.textContent).toContain('Admin')
    expect(
      rows.at(1)?.querySelector('button[aria-label="Role of Priya"]')
        ?.textContent,
    ).toContain('Member')
    expect(
      rows.at(1)?.querySelector('button[aria-label="More for Priya"]'),
    ).not.toBeNull()
    // No inline form row and no hint sentence.
    expect(document.querySelector('section input')).toBeNull()
    expect(document.body.textContent).not.toContain('within 7 days')

    const invites = Array.from(document.querySelectorAll('[data-invite-row]'))
    expect(invites.at(0)?.textContent).toContain('partner@fund.example')
    expect(invites.at(0)?.textContent).toContain('Member · expires in 5 days')
    expect(invites.at(1)?.textContent).toContain('Anyone with the link')
    expect(invites.at(1)?.textContent).toContain('one use · expires in 2 days')
    // Mail against link leads each row; a menu of one is its button.
    expect(
      invites.map((r) =>
        r.querySelector('[data-invite-mark]')?.getAttribute('data-invite-mark'),
      ),
    ).toEqual(['mail', 'link'])
    expect(invites.at(0)?.querySelector('[aria-label^="More for"]')).toBeNull()
    await click(invites.at(0)?.querySelector('button'))
    expect(dialog()?.textContent).toContain(
      'Revoke the invite for partner@fund.example?',
    )
    expect(writes.revokeInvite).not.toHaveBeenCalled()
    await click(byText('Revoke', dialog() ?? document))
    expect(writes.revokeInvite).toHaveBeenCalledWith({
      data: { id: '00000000-0000-4000-8000-0000000000e4' },
    })
  })

  it('Members: Invite opens a window of email and role, and shows the link once', async () => {
    await mount('/settings/members')
    const head = document.querySelector('[data-settings-head]')
    await click(byText('Invite', head ?? document))
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Invite')
    expect(dialog()?.textContent).not.toMatch(/\besc\b/)
    const email = document.querySelector('#invite-email')
    if (!(email instanceof HTMLInputElement)) throw new Error('no email')
    await type(email, 'maya@fund.example')
    await click(byText('Create invite', dialog() ?? document))
    expect(writes.createInvite).toHaveBeenCalledWith({
      data: { role: 'member', email: 'maya@fund.example' },
    })
    expect(dialog()?.textContent).toContain('http://localhost/join?token=once')
  })

  it('Members: Send a reset link… shows the link once, one use for 24 hours', async () => {
    await mount('/settings/members')
    await openMenu('More for Priya')
    await click(menuItem('Send a reset link…'))
    await vi.waitFor(() =>
      expect(writes.createResetLink).toHaveBeenCalledWith({
        data: { userId: 'u-member' },
      }),
    )
    expect(dialog()?.querySelector('h2')?.textContent).toBe(
      'Reset link for Priya',
    )
    expect(dialog()?.textContent).toContain(
      'http://localhost/reset?token=reset-once',
    )
    expect(dialog()?.textContent).toContain('Copy link')
    expect(dialog()?.textContent).toContain('One use · 24 hours')
    expect(byText('Done', dialog() ?? document)).toBeDefined()
  })

  it('Members: a role change applies at once, without a confirm', async () => {
    await mount('/settings/members')
    await openMenu('More for Priya')
    await click(menuItem('Make admin'))
    expect(dialog()).toBeNull()
    expect(writes.setMemberRole).toHaveBeenCalledWith({
      data: { userId: 'u-member', role: 'admin' },
    })
  })

  it('Templates: Template, Kind and Offered first on lanes, then Archived with Restore', async () => {
    await mount('/settings/templates')
    // The live ledger repeats the title, so only Archived carries a head.
    expect(groups()).toEqual(['Archived1'])
    expect(
      document.querySelector(
        '[data-settings-body] section[aria-label="Templates"]',
      ),
    ).not.toBeNull()
    const rows = Array.from(document.querySelectorAll('[data-template-row]'))
    expect(rows.map((r) => r.textContent)).toEqual([
      'Seed memoNoteCompaniesDeals+',
      'Market mapSpace breakdownSpaces+',
    ])
    await openMenu('Where Market map is offered first')
    await click(menuItem('People'))
    expect(writes.updateTemplate).toHaveBeenCalledWith({
      data: {
        id: '00000000-0000-4000-8000-0000000000e2',
        suggestOn: ['space', 'person'],
      },
    })
    // Choosing where it is offered is the badge's, not the row's Edit.
    expect(dialog()).toBeNull()
    await click(byText('Restore'))
    expect(writes.updateTemplate).toHaveBeenLastCalledWith({
      data: { id: '00000000-0000-4000-8000-0000000000e3', archived: false },
    })
  })

  it('Templates: a row click opens Edit, which renames it', async () => {
    await mount('/settings/templates')
    const row = document.querySelector('[data-template-row]')
    await click(row?.querySelector('span'))
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Edit template')
    expect(dialog()?.textContent).toContain('Note')
    const name = document.querySelector('#template-name')
    if (!(name instanceof HTMLInputElement)) throw new Error('no name')
    expect(name.value).toBe('Seed memo')
    const foot = dialog()?.querySelector('[data-slot="dialog-footer"]')
    expect(
      Array.from(foot?.querySelectorAll('button') ?? []).map((b) =>
        b.textContent.trim(),
      ),
    ).toEqual(['Cancel', 'Save'])
    await type(name, 'Seed memo v2')
    await click(byText('Save', dialog() ?? document))
    expect(writes.updateTemplate).toHaveBeenCalledWith({
      data: {
        id: '00000000-0000-4000-8000-0000000000e1',
        name: 'Seed memo v2',
      },
    })
    await vi.waitFor(() => expect(dialog()).toBeNull())
    // The row's ··· holds Edit… beside Archive.
    await openMenu('More for Seed memo')
    expect(
      Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) =>
        i.textContent.trim(),
      ),
    ).toEqual(['Edit…', 'Archive'])
  })

  it('API tokens: New token in the head opens a window of Name and It may, and the window shows the plaintext once', async () => {
    await mount('/settings/tokens')
    // The ledger alone on the page: no inline form, no scopes at rest.
    expect(groups()).toEqual(['Your tokens1 live · 0 revoked'])
    expect(document.querySelector('section input')).toBeNull()
    const lanes =
      document.querySelector('[data-token-row]')?.previousElementSibling
    expect(Array.from(lanes?.children ?? []).map((c) => c.textContent)).toEqual(
      ['Name', 'It may', 'Created', 'Last used', ''],
    )

    const head = document.querySelector('[data-settings-head]')
    const action = byText('New token', head ?? document)
    expect(action?.getAttribute('data-variant')).toBe('outline')
    expect(action?.getAttribute('data-size')).toBe('default')
    await click(action)
    expect(dialog()?.querySelector('h2')?.textContent).toBe('New token')
    expect(dialog()?.textContent).toContain('It may')
    expect(dialog()?.textContent).toContain('It acts as you, never more.')
    const scopes = Array.from(
      dialog()?.querySelectorAll('label span.mono') ?? [],
    ).map((s) => s.textContent)
    expect(scopes).toEqual([
      'records:read',
      'suggestions:write',
      'capture:write',
    ])
    const foot = dialog()?.querySelector('[data-slot="dialog-footer"]')
    expect(
      Array.from(foot?.querySelectorAll('button') ?? []).map((b) =>
        b.textContent.trim(),
      ),
    ).toEqual(['Cancel', 'Create token'])

    // Unnamed, it asks for a name and writes nothing.
    await click(byText('Create token', dialog() ?? document))
    expect(writes.createApiToken).not.toHaveBeenCalled()
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      'Name the token',
    )

    await type(input('Token name'), 'Claude Desktop')
    await click(
      dialog()?.querySelector('button[aria-label="Read records you can see"]'),
    )
    // Read only is the one box under the scopes, with its hint.
    expect(dialog()?.textContent).toContain(
      'An assistant on this token reads, and never writes or proposes',
    )
    await click(dialog()?.querySelector('button[aria-label="Read only"]'))
    await click(byText('Create token', dialog() ?? document))
    expect(writes.createApiToken).toHaveBeenCalledWith({
      data: {
        name: 'Claude Desktop',
        scopes: ['records:read'],
        readOnly: true,
      },
    })
    const panel = dialog()?.querySelector('[data-created-token]')
    expect(panel?.textContent).toContain('Copy it now. Spaces shows it once.')
    expect(panel?.textContent).toContain('spc_plaintext_once')
    expect(byText('Copy', panel ?? document)).toBeDefined()
    expect(byText('Copy command', panel ?? document)).toBeDefined()

    // Done closes the window, and the plaintext goes with it.
    await click(byText('Done', dialog() ?? document))
    expect(dialog()).toBeNull()
    expect(document.body.textContent).not.toContain('spc_plaintext_once')
    await click(byText('New token', head ?? document))
    expect(input('Token name').value).toBe('')
    expect(dialog()?.querySelector('[data-created-token]')).toBeNull()
  })

  it('API tokens: none is the Tokens + row, which opens the window', async () => {
    const original = loaders.tokens
    loaders.tokens = () => ({ tokens: [] })
    try {
      await mount('/settings/tokens')
      expect(groups()).toEqual([])
      const empty = document.querySelector('[data-empty-row]')
      expect(empty?.textContent).toBe('Tokens+')
      expect(document.body.textContent).not.toContain('No tokens')
      await click(empty)
      expect(dialog()?.querySelector('h2')?.textContent).toBe('New token')
    } finally {
      loaders.tokens = original
    }
  })

  it('API tokens: a read-only token’s row lists Read only among what it may do', async () => {
    const original = loaders.tokens
    loaders.tokens = () => ({
      tokens: [
        {
          id: 't3',
          name: 'reader',
          prefix: 'sp_def',
          scopes: ['records:read'],
          readOnly: true,
          createdAt: ISO,
          lastUsedAt: null,
          revokedAt: null,
        },
      ],
    })
    try {
      await mount('/settings/tokens')
      const row = document.querySelector('[data-token-row]')
      expect(row?.textContent).toContain('Read, Read only')
    } finally {
      loaders.tokens = original
    }
  })

  it('API tokens: a revoked row is struck through and reads Revoked with its day', async () => {
    const original = loaders.tokens
    loaders.tokens = () => ({
      tokens: [
        {
          id: 't2',
          name: 'old laptop',
          prefix: 'sp_old',
          scopes: ['records:read'],
          readOnly: false,
          createdAt: '2026-09-01T09:00:00.000Z',
          lastUsedAt: '2026-09-18T09:00:00.000Z',
          revokedAt: '2026-09-20T09:00:00.000Z',
        },
      ],
    })
    try {
      await mount('/settings/tokens')
      expect(groups()).toEqual(['Your tokens0 live · 1 revoked'])
      const row = document.querySelector('[data-token-row]')
      expect(row?.hasAttribute('data-revoked')).toBe(true)
      expect(row?.className).toContain('line-through')
      expect(row?.textContent).toContain('Revoked 20 Sep')
      expect(row?.querySelector('button[aria-label^="More for"]')).toBeNull()
      expect(byText('Revoke…')).toBeUndefined()
    } finally {
      loaders.tokens = original
    }
  })

  it('Connections: one headless card, 1 of 2 set up in the head, a row each, Microsoft not available yet', async () => {
    await mount('/settings/connections')
    expect(groups()).toEqual([])
    expect(
      document.querySelector('[data-settings-head] header')?.textContent,
    ).toContain('1 of 2 set up')
    const row = (id: string) =>
      document.querySelector(`[data-provider="${id}"]`)?.textContent
    expect(row('google')).toBe('GoogleSet up · 4 of 6 members connectedOpen ›')
    expect(row('box')).toBe('BoxNot set upSet up ›')
    expect(row('microsoft')).toBe('MicrosoftNot available yet')
    expect(
      document
        .querySelector('[data-provider="google"] a')
        ?.getAttribute('href'),
    ).toBe('/settings/connections/google?tab=in-use')
    expect(
      document.querySelector('[data-provider="box"] a')?.getAttribute('href'),
    ).toBe('/settings/connections/box?tab=setup')
  })

  it('a provider opens on In use once set up: who may use what, and who is connected', async () => {
    await mount('/settings/connections/google')
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
    expect(tabs.map((t) => t.textContent)).toEqual(['Set up', 'In use'])
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')
    expect(groups()).toEqual(['Access2 of 3 on', 'Connected2 of 6'])
    expect(document.body.textContent).toContain('Health · 7 days')
    // Each use is a switch, led by its product's mark.
    expect(
      document.querySelector('[data-use="gmail"] button')?.getAttribute('role'),
    ).toBe('switch')
    expect(
      document.querySelector('[data-use="gmail"] [data-provider-mark]'),
    ).not.toBeNull()
    const use = (plugin: string) =>
      document.querySelector(`[data-use="${plugin}"]`)?.textContent
    expect(use('gmail')).toBe(
      'Gmail2 people · last sync 3 min1 failed · InesRuns ›',
    )
    expect(use('google-calendar')).toBe(
      'Google CalendarOff for this workspaceRuns ›',
    )
    expect(use('google-drive')).toContain('0 failed · 7 days')
    expect(
      document.querySelector('[data-use="gmail"] a')?.getAttribute('href'),
    ).toBe('/settings/usage?integration=00000000-0000-4000-8000-0000000000b1')
    const body = document.body.textContent
    expect(body).toContain('anish@fund.example')
    expect(body).toContain('In sync')
    expect(body).toContain('Token expired')
  })

  it('unticking a use switches its plugin off', async () => {
    await mount('/settings/connections/google')
    const box = document.querySelector(
      'button[aria-label="Members may use Gmail"]',
    )
    await click(box)
    expect(writes.setIntegrationEnabled).toHaveBeenCalledWith({
      data: { id: '00000000-0000-4000-8000-0000000000b1', enabled: false },
    })
  })

  it('Set up: the audience question, the numbered steps, the client through the Save bar, Test', async () => {
    await mount('/settings/connections/google')
    await click(
      Array.from(document.querySelectorAll('[role="tab"]')).find(
        (t) => t.textContent === 'Set up',
      ),
    )
    const body = document.body.textContent
    expect(body).toContain('Your accounts are on')
    expect(body).toContain(
      'Google keeps an unverified app in Testing: each member reconnects every 7 days, forever.',
    )
    expect(body).toContain('Email only? Forwarding needs no Google app.')
    for (const step of [
      '1Cloud projectCreate a Google Cloud project',
      '2APIsTurn on the Gmail, Calendar and Drive APIs',
      '3Consent screen',
      '4Redirect address',
      '5Client ID',
      '6Test',
      '7Drive file picker',
    ])
      expect(body).toContain(step)
    // The outbound act is a small button that opens the console in a new tab.
    const open = Array.from(
      document.querySelectorAll('a[target="_blank"]'),
    ).find((a) => a.textContent === 'Open Google Cloud')
    expect(open?.getAttribute('data-slot')).toBe('button')
    // Personal Gmail preselects an External consent screen.
    const consent = document.querySelector(
      '[role="radiogroup"][aria-label="Consent screen"] [aria-checked="true"]',
    )
    expect(consent?.textContent).toBe('External')
    expect(body).toContain('/api/connections/google/callback')
    expect(body).toContain('Works · anish@fund.example')
    await click(
      Array.from(
        document.querySelectorAll(
          '[role="radiogroup"][aria-label="Your accounts are on"] [role="radio"]',
        ),
      ).find((r) => r.textContent === 'Google Workspace'),
    )
    expect(writes.setProviderChoice).toHaveBeenCalledWith({
      data: { provider: 'google', audience: 'workspace', consent: 'internal' },
    })
    await click(byText('Replace'))
    await type(input('Google client secret'), 'GOCSPX-new')
    expect(bar()?.textContent).toContain('1 change')
  })

  async function openSetUp() {
    await mount('/settings/connections/google')
    await click(
      Array.from(document.querySelectorAll('[role="tab"]')).find(
        (t) => t.textContent === 'Set up',
      ),
    )
  }

  it('Set up with nothing saved preselects neither audience nor consent screen', async () => {
    const original = loaders['connections/$provider']
    loaders['connections/$provider'] = () => ({
      view: { ...providerView, choices: { audience: null, consent: null } },
    })
    try {
      await openSetUp()
      for (const label of ['Your accounts are on', 'Consent screen']) {
        const radios = document.querySelectorAll(
          `[role="radiogroup"][aria-label="${label}"] [role="radio"]`,
        )
        expect(radios).toHaveLength(2)
        for (const r of radios)
          expect(r.getAttribute('aria-checked')).toBe('false')
      }
      const body = document.body.textContent
      expect(body).not.toContain('Members connect once and stay connected.')
      expect(body).not.toContain('Only accounts on your Workspace domain')
      expect(body).not.toContain('Email only?')
    } finally {
      loaders['connections/$provider'] = original
    }
  })

  it('Test drops its hint once it works, even with no use on', async () => {
    const original = loaders['connections/$provider']
    const off = providerView.uses.map((u) => ({ ...u, enabled: false }))
    loaders['connections/$provider'] = () => ({
      view: { ...providerView, uses: off },
    })
    try {
      await openSetUp()
      const body = document.body.textContent
      expect(body).toContain('Works · anish@fund.example')
      expect(body).not.toContain('Once a use is on in In use')
    } finally {
      loaders['connections/$provider'] = original
    }
    loaders['connections/$provider'] = () => ({
      view: { ...providerView, uses: off, mine: null },
    })
    try {
      await openSetUp()
      expect(document.body.textContent).toContain('Once a use is on in In use')
    } finally {
      loaders['connections/$provider'] = original
    }
  })

  it('a member reads a provider with the tabs live and every control disabled', async () => {
    await mount('/settings/connections/google', false)
    expect(document.querySelector('[data-read-only]')?.textContent).toBe(
      'Only admins can change this · ask Anish',
    )
    for (const t of document.querySelectorAll('[role="tab"]'))
      expect(t.closest('fieldset[disabled]')).toBeNull()
    const box = document.querySelector(
      'button[aria-label="Members may use Gmail"]',
    )
    expect(box?.closest('fieldset[disabled]')).not.toBeNull()
  })

  it('Email forwarding: Address · Since last check · Threads today, then Mail server, Check every, Secure', async () => {
    await mount('/settings/email-forwarding')
    const cells = Array.from(
      document.querySelectorAll('[data-readouts] > div'),
    ).map((c) => c.textContent)
    expect(cells).toEqual([
      'deals@fund.exampleAddress',
      '—Since last check',
      '3Threads today',
    ])
    const text = document.body.textContent
    for (const label of ['Mail server', 'Check every', 'Secure', 'Folder'])
      expect(text).toContain(label)
    for (const gone of ['IMAP server', 'Poll every', 'TLS'])
      expect(text).not.toContain(gone)
    // Test connection sits in the foot row, not a row of its own.
    const foot = document.querySelector('[data-mailbox-foot]')
    expect(byText('Test connection', foot ?? document)).toBeDefined()
    // Hints only where privacy is at stake.
    const hints = Array.from(
      document.querySelectorAll('section span.text-label.text-graphite'),
    )
      .filter((h) => h.closest('[data-readouts]') === null)
      .map((h) => h.textContent)
    expect(hints).toEqual([
      'What is forwarded here is shared with every member.',
      'Not your account password.',
    ])
  })

  it('Currency & FX: the title, and a range on each superseded rate, no two rows alike', async () => {
    await mount('/settings/currency')
    expect(document.querySelector('h1')?.textContent).toBe('Currency & FX')
    expect(groups()).toEqual([])
    const rows = Array.from(document.querySelectorAll('[data-fx-row]'))
    const clauses = rows.map((r) => r.lastElementChild?.textContent)
    expect(clauses).toEqual([
      'events from 1 Oct',
      'events from 15 Sep',
      'events 1 Jul to 30 Sep',
      'events 1 Apr to 30 Jun',
    ])
    expect(new Set(rows.map((r) => r.textContent)).size).toBe(rows.length)
    expect(document.body.textContent).not.toContain('superseded')
    expect(document.body.textContent).not.toContain('newest wins')
  })
})

/** One shell object row, as `listObjects` hands it. */
const objectRow = (
  n: number,
  plural: string,
  over: { isSystem?: boolean; archived?: boolean; attributeCount?: number },
) => ({
  id: `00000000-0000-4000-8000-00000000010${n}`,
  slug: plural.toLowerCase(),
  singular: plural.slice(0, -1),
  plural,
  icon: null,
  identityKeys: [],
  isSystem: over.isSystem ?? false,
  archived: over.archived ?? false,
  attributeCount: over.attributeCount ?? 3,
})

describe('Objects, by sheet 06', () => {
  afterEach(() => {
    shellObjects = []
  })

  it('splits the index into Built in, Yours and Archived, and restores an archived object', async () => {
    const advisors = objectRow(4, 'Advisors', { archived: true })
    shellObjects = [
      objectRow(1, 'Companies', { isSystem: true, attributeCount: 9 }),
      objectRow(2, 'People', { isSystem: true }),
      objectRow(3, 'Funds', {}),
      advisors,
    ]
    await mount('/settings/objects')
    const groups = Array.from(
      document.querySelectorAll('[data-settings-group]'),
    ).map((g) => g.textContent)
    expect(groups).toEqual(['Built in2', 'Yours1', 'Archived1'])
    expect(document.body.textContent).toContain('9 attributes')
    await click(byText('Restore'))
    expect(writes.updateObject).toHaveBeenCalledWith({
      data: { id: advisors.id, archived: false },
    })
  })

  it('New attribute is the head’s one outline beside its ···, which holds New relationship…, and that window commits both sides once', async () => {
    const companies = objectRow(1, 'Companies', { isSystem: true })
    shellObjects = [{ ...objectRow(3, 'Funds', {}), id: OBJECT_ID }, companies]
    await mount('/settings/objects/funds')
    expect(headActions().map((b) => b.textContent.trim())).toEqual([
      'New attribute',
    ])
    expect(byText('New relationship')).toBeUndefined()
    await openMenu('More for Funds')
    expect(
      Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) =>
        i.textContent.trim(),
      ),
    ).toEqual(['New relationship…', 'Edit…', 'Copy link', 'Archive…'])

    await click(menuItem('New relationship…'))
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Funds ↔ Companies',
      ),
    )
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('New relationship')
    expect(dialog?.textContent).toContain('Funds ↔ Companies')
    const foot = dialog?.querySelector('[data-slot="dialog-footer"]')
    expect(
      Array.from(foot?.querySelectorAll('button') ?? []).map((b) =>
        b.textContent.trim(),
      ),
    ).toEqual(['Cancel', 'Create relationship'])

    const field = (id: string) => {
      const el = dialog?.querySelector(`#${id}`)
      if (!(el instanceof HTMLInputElement)) throw new Error(`no ${id}`)
      return el
    }
    await type(field('rel-name-a'), 'Portfolio')
    await type(field('rel-name-b'), 'Funds')
    await click(byText('Create relationship', dialog ?? document))
    expect(writes.createRelationship).toHaveBeenCalledWith({
      data: {
        objectId: OBJECT_ID,
        name: 'Portfolio',
        targetObjectId: companies.id,
        inverseName: 'Funds',
        cardinality: 'N:N',
      },
    })
  })

  it('keeps a built-in object’s head to New attribute and its ···', async () => {
    const original = loaders['objects/$objectSlug']
    loaders['objects/$objectSlug'] = () => {
      const page = original()
      return 'object' in page && typeof page.object === 'object'
        ? { ...page, object: { ...page.object, isSystem: true } }
        : page
    }
    try {
      await mount('/settings/objects/funds')
      expect(headActions().map((b) => b.textContent.trim())).toEqual([
        'New attribute',
      ])
      await openMenu('More for Funds')
      expect(
        Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) =>
          i.textContent.trim(),
        ),
      ).toEqual(['New relationship…', 'Copy link'])
    } finally {
      loaders['objects/$objectSlug'] = original
    }
  })

  it('resets a built-in object to the registry’s order, custom attributes after, once asked', async () => {
    const original = loaders['objects/$objectSlug']
    const attr = (n: number, slug: string, isSystem: boolean) => ({
      id: `00000000-0000-4000-8000-0000000000d${n}`,
      slug,
      name: slug,
      description: null,
      type: 'text',
      options: {},
      isSystem,
      archived: false,
      sortOrder: n * 10,
      filterable: false,
      sortable: false,
      pair: null,
    })
    // An install seeded before identity and contact led: domains last.
    const registry = [
      attr(1, 'thesis', false),
      attr(2, 'location', true),
      attr(3, 'linkedin', true),
      attr(4, 'fund_size', false),
      attr(5, 'domains', true),
    ]
    loaders['objects/$objectSlug'] = () => {
      const page = original()
      return 'object' in page && typeof page.object === 'object'
        ? {
            ...page,
            object: {
              ...page.object,
              slug: 'companies',
              singular: 'Company',
              plural: 'Companies',
              isSystem: true,
            },
            registry,
          }
        : page
    }
    const dialog = () => document.querySelector('[role="dialog"]')
    try {
      await mount('/settings/objects/funds')
      await openMenu('More for Companies')
      await click(menuItem('Reset to default order'))
      await vi.waitFor(() =>
        expect(dialog()?.textContent).toContain(
          'Reset Companies to the default order?',
        ),
      )
      expect(writes.reorderAttributes).not.toHaveBeenCalled()
      await click(byText('Reset order', dialog() ?? document))
      expect(writes.reorderAttributes).toHaveBeenCalledWith({
        data: {
          objectId: OBJECT_ID,
          ids: [5, 3, 2, 1, 4].map(
            (n) => `00000000-0000-4000-8000-0000000000d${n}`,
          ),
        },
      })
    } finally {
      loaders['objects/$objectSlug'] = original
    }
  })

  it('offers no reset on a custom object: it has no registry order', async () => {
    await mount('/settings/objects/funds')
    await openMenu('More for Funds')
    expect(menuItem('Archive…')).toBeDefined()
    expect(menuItem('Reset to default order')).toBeUndefined()
  })

  it('disables the reset on a built-in object already in the default order', async () => {
    const original = loaders['objects/$objectSlug']
    loaders['objects/$objectSlug'] = () => {
      const page = original()
      return 'object' in page && typeof page.object === 'object'
        ? {
            ...page,
            object: {
              ...page.object,
              slug: 'deals',
              plural: 'Deals',
              isSystem: true,
            },
          }
        : page
    }
    try {
      await mount('/settings/objects/funds')
      await openMenu('More for Deals')
      expect(
        menuItem('Reset to default order')?.hasAttribute('data-disabled'),
      ).toBe(true)
    } finally {
      loaders['objects/$objectSlug'] = original
    }
  })

  it('prints types in words, a Rules lane and ··· per row, the count in the head, no foot caption, and AI answers only where set', async () => {
    const original = loaders['objects/$objectSlug']
    const attr = (
      n: number,
      slug: string,
      name: string,
      kind: string,
      options: object,
      archived = false,
      pair: {
        id: string
        name: string
        objectPlural: string
        archived: boolean
      } | null = null,
    ) => ({
      id: `00000000-0000-4000-8000-0000000000e${n}`,
      slug,
      name,
      description: null,
      type: kind,
      options,
      isSystem: false,
      archived,
      sortOrder: 0,
      filterable: false,
      sortable: false,
      pair,
    })
    const option = (i: number) => ({ id: `o${i}`, label: `Option ${i}` })
    loaders['objects/$objectSlug'] = () => ({
      ...original(),
      registry: [
        attr(1, 'name', 'Name', 'text', { required: true }),
        attr(2, 'domain', 'Domain', 'domain', { identityKey: 'domain' }),
        attr(3, 'model', 'Model', 'multi_select', {
          options: [1, 2, 3, 4, 5, 6].map(option),
          ai: { mode: 'classify', prompt: '', lane: 'classify' },
        }),
        attr(
          4,
          'founders',
          'Founders',
          'record_reference',
          { targetKind: 'person', multi: true, cardinality: 'N:N' },
          false,
          {
            id: '00000000-0000-4000-8000-0000000000f4',
            name: 'Backed',
            objectPlural: 'People',
            archived: true,
          },
        ),
        attr(5, 'old', 'Old', 'text', {}, true),
      ],
    })
    try {
      await mount('/settings/objects/funds')
      const text = document.body.textContent
      for (const slug of ['multi_select', 'record_reference'])
        expect(text).not.toContain(slug)
      const typeOf = (slug: string) =>
        document.querySelector(`[data-attribute="${slug}"] [data-type]`)
          ?.textContent
      expect(typeOf('model')).toBe('Multi-select · 6')
      expect(typeOf('founders')).toBe('Record · People')
      const rulesOf = (slug: string) =>
        document.querySelector(`[data-attribute="${slug}"] [data-rules]`)
          ?.textContent
      expect(rulesOf('domain')).toBe('identity · unique')
      expect(rulesOf('name')).toBe('required')
      expect(rulesOf('model')).toBe('AI answers')
      // A relationship half names its pair as data.
      expect(rulesOf('founders')).toBe('↔ Backed · N:N · pair archived')
      expect(
        document.querySelector('button[aria-label="More for Name"]'),
      ).not.toBeNull()
      expect(text).toContain('4 · drag to reorder')
      expect(text).not.toMatch(/live · drag/)
      expect(
        document.querySelectorAll('[aria-label="Funds AI answers"] li'),
      ).toHaveLength(1)
      expect(
        document.querySelector('[aria-label="Funds AI answers"]')?.textContent,
      ).toContain('Model')
    } finally {
      loaders['objects/$objectSlug'] = original
    }
  })

  it('AI answers with none set is its head alone: 0 set, and no sentence under it', async () => {
    const original = loaders['objects/$objectSlug']
    loaders['objects/$objectSlug'] = () => ({
      ...original(),
      registry: [
        {
          id: '00000000-0000-4000-8000-0000000000e1',
          slug: 'thesis',
          name: 'Thesis',
          description: null,
          type: 'text',
          options: {},
          isSystem: false,
          archived: false,
          sortOrder: 0,
          filterable: false,
          sortable: false,
          pair: null,
        },
      ],
    })
    try {
      await mount('/settings/objects/funds')
      const head = Array.from(
        document.querySelectorAll('[data-settings-group]'),
      ).find((g) => g.textContent.startsWith('AI answers'))
      expect(head?.textContent).toContain('0 set')
      expect(document.body.textContent).not.toContain(
        'No attribute answers with AI',
      )
      expect(
        document.querySelector('[aria-label="Funds AI answers"]'),
      ).toBeNull()
    } finally {
      loaders['objects/$objectSlug'] = original
    }
  })
})

describe('Search, Usage and Plugins, by sheets 04 and 07', () => {
  it('Search opens on three readouts, number above label', async () => {
    const original = loaders.search
    const pin = {
      provider: 'openai',
      model: 'text-embedding-3-small',
      dims: 768,
      pinnedAt: '2026-09-20T10:00:00.000Z',
    }
    loaders.search = () => ({
      settings: { pin, slot: null, keys: [] },
      backfill: {
        pin,
        total: 200,
        embedded: 184,
        estimate: { chunks: 16, tokens: 4000, cost: 'under $0.01' },
        sensitive: null,
        run: { state: 'idle' },
      },
    })
    try {
      await mount('/settings/search')
      const cells = Array.from(
        document.querySelectorAll('[data-readouts] > *'),
      ).map((c) => Array.from(c.children).map((x) => x.textContent))
      expect(cells).toEqual([
        ['92%', 'Passages searchable by meaning'],
        ['16', 'Waiting'],
        ['Left out', 'Sensitive records'],
      ])
      const heads = Array.from(document.querySelectorAll('h3')).map((h) =>
        h.textContent.trim(),
      )
      expect(heads).toEqual(['Model', 'Sensitive records', 'Coverage'])
      expect(byText('Embed 16')).toBeDefined()
      const radios = document.querySelectorAll(
        '[role="radiogroup"] [role="radio"]',
      )
      expect(radios.length).toBeGreaterThan(0)
    } finally {
      loaders.search = original
    }
  })

  it('Usage & limits is one page: one head, three readouts, Limits and Runs', async () => {
    await mount('/settings/usage')
    expect(document.querySelectorAll('[data-settings-head]')).toHaveLength(1)
    const cells = Array.from(
      document.querySelectorAll('[data-readouts] > *'),
    ).map((c) => Array.from(c.children).map((x) => x.textContent))
    expect(cells).toEqual([
      ['0of 1,000', 'Tokens today · resets 00:00 UTC'],
      ['14', 'Runs today'],
      ['6', 'Waiting in Review'],
    ])
    const heads = Array.from(document.querySelectorAll('h3')).map((h) =>
      h.textContent.trim(),
    )
    expect(heads).toEqual(['Limits', 'Runs'])
    expect(document.body.textContent).toContain('No runs yet.')
    expect(document.body.textContent).not.toContain('Read a deck')
  })

  describe('Usage & limits: cached tokens', () => {
    const original = loaders.usage
    afterEach(() => {
      loaders.usage = original
    })
    const runItem = (
      id: string,
      tokensIn: number | null,
      tokensCached: number | null,
    ) => ({
      id,
      task: 'Summarize',
      record: null,
      who: 'system',
      status: 'done',
      error: null,
      startedAt: ISO,
      finishedAt: ISO,
      tokensIn,
      tokensOut: 312,
      tokensCached,
      steps: 1,
      suggestions: { open: 0, accepted: 0, rejected: 0 },
    })
    const withUsage = (
      runs: Array<ReturnType<typeof runItem>>,
      cached: { tokensIn: number; tokensCached: number } | null,
    ) => {
      loaders.usage = () => ({
        ...original(),
        usage: {
          runs,
          loneCalls: [],
          today: { runs: runs.length, waiting: 0, cached },
        },
      })
    }
    const tokensCells = () =>
      Array.from(document.querySelectorAll('a[href*="run="]')).map(
        (row) => row.lastElementChild?.textContent,
      )

    it('prints the cached share in the Tokens readout and each run’s cached count', async () => {
      withUsage([runItem('00000000-0000-4000-8000-0000000000d1', 1204, 800)], {
        tokensIn: 2000,
        tokensCached: 820,
      })
      await mount('/settings/usage')
      const tokensToday = document.querySelector('[data-readouts] > *')
      expect(tokensToday?.firstElementChild?.textContent).toBe(
        '0of 1,000Cached · 41%',
      )
      expect(tokensCells()).toEqual(['1204 (800) / 312'])
    })

    it('leaves the share and the brackets out where no call reported a cached count', async () => {
      withUsage(
        [
          runItem('00000000-0000-4000-8000-0000000000d2', 900, null),
          runItem('00000000-0000-4000-8000-0000000000d3', null, null),
        ],
        null,
      )
      await mount('/settings/usage')
      expect(document.body.textContent).not.toContain('Cached ·')
      expect(tokensCells()).toEqual(['900 / 312', '— / 312'])
    })
  })

  describe('a plugin page head', () => {
    const original = loaders['plugins/$integrationId']
    const withDetail = (over: object) => () => {
      const page = original()
      return 'detail' in page && typeof page.detail === 'object'
        ? { ...page, detail: { ...page.detail, ...over } }
        : page
    }
    afterEach(() => {
      loaders['plugins/$integrationId'] = original
    })

    const items = () =>
      Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) =>
        i.textContent.trim(),
      )

    it('holds Disable and Uninstall… in its ···, and no card of their own', async () => {
      await mount(`/settings/plugins/${PLUGIN_ID}`)
      expect(headActions()).toEqual([])
      expect(document.querySelector('[data-block="remove"]')).toBeNull()
      await openMenu('More for Apollo')
      expect(items()).toEqual(['Disable', 'Uninstall…'])
      await click(menuItem('Disable'))
      expect(writes.setIntegrationEnabled).toHaveBeenCalledWith({
        data: { id: PLUGIN_ID, enabled: false },
      })
    })

    it('reads Enable for a plugin that is off', async () => {
      loaders['plugins/$integrationId'] = withDetail({
        enabled: false,
        state: 'off',
      })
      await mount(`/settings/plugins/${PLUGIN_ID}`)
      await openMenu('More for Apollo')
      expect(items()).toEqual(['Enable', 'Uninstall…'])
    })

    it('a degraded plugin with no manifest draws its Status card and no empty card', async () => {
      loaders['plugins/$integrationId'] = withDetail({
        state: 'degraded',
        reason: 'The worker could not load it',
        form: {
          ok: false,
          reason:
            'the worker has not read this plugin’s manifest yet, so its settings cannot be drawn',
        },
        values: {},
        secrets: [],
        sends: [],
        capabilities: [],
        runs: [],
      })
      await mount(`/settings/plugins/${PLUGIN_ID}`)
      const cards = Array.from(
        document.querySelectorAll('[data-settings-body] .card'),
      )
      expect(cards.map((c) => c.getAttribute('data-block'))).toEqual(['status'])
      expect(document.body.textContent).toContain(
        'The worker could not load it',
      )
      expect(document.body.textContent).not.toMatch(
        /No runs yet|No workspace key|Not read yet|Nothing elsewhere|No settings/,
      )
      await openMenu('More for Apollo')
      expect(items()).toEqual(['Disable', 'Uninstall…'])
    })

    it('folds Reset and Update into the ··· beside Disable and Uninstall…', async () => {
      loaders['plugins/$integrationId'] = withDetail({
        update: '1.1.0',
        state: 'tripped',
      })
      await mount(`/settings/plugins/${PLUGIN_ID}`)
      expect(headActions()).toEqual([])
      await openMenu('More for Apollo')
      expect(
        Array.from(document.querySelectorAll('[role="menuitem"]')).map((i) =>
          i.textContent.trim(),
        ),
      ).toEqual(['Reset', 'Update to 1.1.0', 'Disable', 'Uninstall…'])
    })
  })

  it('Plugins draws Available as the card under Installed, both caps labels', async () => {
    await mount('/settings/plugins')
    const heads = Array.from(
      document.querySelectorAll('[data-settings-group] h3'),
    ).map((h) => h.textContent.trim())
    expect(heads).toEqual(['Installed', 'Available'])
    const cards = Array.from(
      document.querySelectorAll('[data-settings-body] .card'),
    )
    expect(cards.map((c) => c.querySelector('h3')?.textContent)).toEqual([
      'Installed',
      'Available',
    ])
    // Available is outside the member's disabled fieldset: its filter stays live.
    expect(cards.at(1)?.closest('fieldset')).toBeNull()
  })
})

describe('Enrichment, by p-L-0 01', () => {
  it('reads each readout as a number above a sentence-case label', async () => {
    await mount('/settings/enrichment')
    const cells = Array.from(
      document.querySelectorAll('[data-readouts] > *'),
    ).map((c) => Array.from(c.children).map((x) => x.textContent))
    expect(cells).toEqual([
      ['41', 'Fields filled · 7 days'],
      ['3', 'Credits spent today'],
      ['1', 'Waiting in Review'],
    ])
  })

  it('draws a membership switch on every source row, the Website on and fixed', async () => {
    await mount('/settings/enrichment')
    const switches = Array.from(
      document.querySelectorAll('[data-block="sources"] li'),
    ).map((li) => li.querySelector('button[role="switch"]'))
    expect(switches.every((s) => s !== null)).toBe(true)
    const website = switches.at(0)
    expect(website?.getAttribute('aria-checked')).toBe('true')
    expect(website?.hasAttribute('disabled')).toBe(true)
  })

  it('draws the triggers with no source to write them for, and no sentence in their place', async () => {
    const original = loaders.enrichment
    loaders.enrichment = () => ({
      page: {
        ...enrichmentPage,
        sources: enrichmentPage.sources.slice(0, 1),
        auto: { ...enrichmentPage.auto, paid: [] },
      },
    })
    try {
      await mount('/settings/enrichment')
      const auto = document.querySelector('[data-block="auto"]')
      expect(auto?.textContent).not.toContain('The Website enriches every')
      const ticks = auto?.querySelectorAll('button[role="checkbox"]') ?? []
      expect(ticks).toHaveLength(3)
      for (const t of ticks) expect(t.hasAttribute('disabled')).toBe(true)
      expect(auto?.textContent).toContain('gets a domain or email')
    } finally {
      loaders.enrichment = original
    }
  })

  it('heads What fills what with a caps label and the object as a picker', async () => {
    await mount('/settings/enrichment')
    const picker = document.querySelector('button[aria-label="Object"]')
    expect(picker?.getAttribute('role')).toBe('combobox')
    expect(picker?.textContent).toContain('Companies')
  })
})

describe('Meeting notes, by p-M-0 05', () => {
  it("lists the member's folders with a tick each, and a tick writes the folder ids", async () => {
    await mount('/settings/meeting-notes')
    const ticks = Array.from(
      document.querySelectorAll('button[role="checkbox"]'),
    ).map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-checked')])
    expect(ticks).toEqual([
      ['Deals', 'true'],
      ['Portfolio', 'false'],
      ['Personal', 'false'],
      ['Granola typed notes', 'false'],
      ['Granola transcript', 'false'],
    ])
    const portfolio = document.querySelector<HTMLElement>(
      'button[aria-label="Portfolio"]',
    )
    await act(async () => {
      portfolio?.click()
      await Promise.resolve()
    })
    expect(writes.saveRecorderSettings).toHaveBeenCalledWith({
      data: {
        connectionId: GRANOLA,
        folderIds: ['fld_deals', 'fld_portfolio'],
        typedNotes: false,
        transcript: false,
      },
    })
  })

  it('names each recorder’s own controls by the recorder, so two connected recorders stay apart', async () => {
    meetingNotesLoaded = {
      ...meetingNotes,
      accounts: [
        ...meetingNotes.accounts,
        {
          ...meetingNotes.accounts[0],
          connectionId: FATHOM,
          provider: 'fathom',
          folders: null,
        },
      ],
    }
    await mount('/settings/meeting-notes')
    const names = (selector: string) =>
      Array.from(document.querySelectorAll(selector)).map((b) =>
        b.getAttribute('aria-label'),
      )
    expect(names('button[role="checkbox"]')).toEqual([
      'Deals',
      'Portfolio',
      'Personal',
      'Granola typed notes',
      'Granola transcript',
      'Fathom transcript',
    ])
    expect(names('button[aria-label^="Disconnect"]')).toEqual([
      'Disconnect Granola',
      'Disconnect Fathom',
    ])
    // The visible text stays the bare word.
    const transcript = document.querySelector(
      'button[aria-label="Fathom transcript"]',
    )
    expect(transcript?.closest('label')?.textContent).toBe('Transcript')
  })

  it('two changes made before the first save returns both reach the server', async () => {
    await mount('/settings/meeting-notes')
    const tick = (name: string) =>
      document.querySelector<HTMLElement>(`button[aria-label="${name}"]`)
    await act(async () => {
      tick('Granola typed notes')?.click()
      tick('Portfolio')?.click()
      // Both saves, queued one after the other, and the reload after each.
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    const saved = writes.saveRecorderSettings.mock.calls.map(
      ([arg]) => arg.data,
    )
    expect(saved.at(-1)).toEqual({
      connectionId: GRANOLA,
      folderIds: ['fld_deals', 'fld_portfolio'],
      typedNotes: true,
      transcript: false,
    })
  })

  it('takes the key write-only, in a password field', async () => {
    await mount('/settings/meeting-notes')
    const field = document.querySelector('input[aria-label="Granola API key"]')
    expect(field?.getAttribute('type')).toBe('password')
    expect(document.body.textContent).toContain(
      'Notes in a ticked folder are shared with the workspace.',
    )
  })
})

describe('the sheet differences, page by page', () => {
  const groupHead = (title: string) =>
    Array.from(document.querySelectorAll('[data-settings-group]')).find(
      (g) => g.querySelector('h3')?.textContent === title,
    )

  it('Email & calendar: the accounts card opens on its column heads', async () => {
    await mount('/settings/email-calendar')
    const card = groupHead('Accounts')?.closest('.card')
    expect(card?.querySelector('[data-settings-columns]')?.textContent).toBe(
      'AccountUsed forStatus',
    )
  })

  it('Meeting notes: the recorder leads with its mark, a square before its sync, and Add Granola', async () => {
    await mount('/settings/meeting-notes')
    const card = document.querySelector('section[aria-label="Recorders"]')
    expect(card?.querySelector('[data-provider-mark="granola"]')).not.toBeNull()
    expect(card?.querySelector('[data-state-tone]')?.textContent).toMatch(
      /Synced|Connected|Needs|Revoked/,
    )
    expect(document.body.textContent).toContain('Add Granola')
  })

  it('Usage & limits: the Runs count sits in the count slot', async () => {
    await mount('/settings/usage')
    const runs = groupHead('Runs')
    // The label and its count, and no action slot at the right.
    expect(runs?.children).toHaveLength(1)
    const count = runs?.querySelector('h3 + span')?.textContent ?? ''
    expect(count === '' || / listed · /.test(count)).toBe(true)
  })

  it('Connections: a status square before each status line', async () => {
    await mount('/settings/connections')
    for (const row of document.querySelectorAll('[data-provider]'))
      expect(row.querySelector('[data-state-tone]')).not.toBeNull()
  })

  it('a connection and a plugin: the way back above the title, the mark beside it', async () => {
    await mount('/settings/connections/google')
    const head = () => document.querySelector('[data-settings-head] header')
    expect(head()?.querySelector('[data-settings-back]')?.textContent).toBe(
      '‹ Connections',
    )
    expect(head()?.querySelector('h1 [data-provider-mark]')).not.toBeNull()
    // The tabs are the plain bar inside a rule card: no folder in settings.
    const tablist = document.querySelector('[role="tablist"]')
    expect(tablist?.className).toContain('before:bg-rule')
    expect(tablist?.closest('.card')).not.toBeNull()
    expect(document.querySelector('.folder')).toBeNull()

    act(() => root.unmount())
    root = createRoot(document.body.appendChild(document.createElement('div')))
    await mount(`/settings/plugins/${PLUGIN_ID}`)
    expect(head()?.querySelector('[data-settings-back]')?.textContent).toBe(
      '‹ Plugins',
    )
    expect(head()?.querySelector('h1 [aria-hidden]')).not.toBeNull()
    expect(document.body.textContent).toContain('Usage today')
  })

  it('Templates: each row leads with its kind, archived ones included', async () => {
    await mount('/settings/templates')
    const rows = Array.from(
      document.querySelectorAll(
        '[data-template-row], [data-template-archived]',
      ),
    )
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows)
      expect(
        row.querySelector('[data-template-kind], [data-note-kind]'),
      ).not.toBeNull()
  })

  it('Models: each job leads with its icon', async () => {
    await mount('/settings/models')
    const lanes = Array.from(document.querySelectorAll('[data-lane]'))
    for (const lane of lanes)
      expect(lane.closest('li')?.querySelector('svg')).not.toBeNull()
  })

  it('API tokens and invites: a lone Revoke… is a visible button, never a hover ···', async () => {
    await mount('/settings/tokens')
    const revoke = byText('Revoke…')
    expect(revoke).toBeDefined()
    expect(revoke?.className).not.toContain('row-reveal')
    expect(document.querySelector('[data-token-row][data-row]')).toBeNull()
  })

  it('Enrichment: the group is Auto-enrich, its row When a record', async () => {
    await mount('/settings/enrichment')
    const card = groupHead('Auto-enrich')?.closest('.card')
    expect(card?.textContent).toContain('When a record')
  })
})

describe('a line that reads the same on every page is a tooltip', () => {
  /** Focuses a control the way Tab does, which opens its tooltip. */
  async function focus(el: Element | null) {
    if (!(el instanceof HTMLElement)) throw new Error('nothing to focus')
    await act(async () => {
      el.focus()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  const text = () => document.body.textContent

  it('Enrichment: the sources’ order is explained on the move buttons, not in the head', async () => {
    await mount('/settings/enrichment')
    const head = document.querySelector(
      '[data-block="sources"] [data-settings-group]',
    )
    expect(head?.textContent).toBe('Sources')
    expect(text()).not.toContain('first answer wins')
    await focus(document.querySelector('button[aria-label="Move Apollo up"]'))
    expect(text()).toContain('the first answer wins')
  })

  it('Models: the sensitive column’s local-only list is explained on its cells, not in the head', async () => {
    await mount('/settings/models')
    expect(text()).not.toContain('local models only')
    const cell = document.querySelector('[data-route-tip] button')
    expect(cell?.getAttribute('aria-label')).toBe('extract lane, sensitive')
    // Everyday cells list every provider, so they carry no such tooltip.
    expect(
      document
        .querySelector('button[aria-label="extract lane, normal"]')
        ?.closest('[data-route-tip]'),
    ).toBeNull()
    await focus(cell)
    expect(text()).toContain('Sensitive records list local models only.')
  })

  it('Search: the embedding card is named for the state it reports, its verb on the button', async () => {
    const original = loaders.search
    const pin = {
      provider: 'openai',
      model: 'text-embedding-3-small',
      dims: 768,
      pinnedAt: '2026-09-20T10:00:00.000Z',
    }
    loaders.search = () => ({
      settings: { pin, slot: null, keys: [] },
      backfill: {
        pin,
        total: 200,
        embedded: 184,
        estimate: { chunks: 16, tokens: 4000, cost: 'under $0.01' },
        sensitive: null,
        run: { state: 'idle' },
      },
    })
    try {
      await mount('/settings/search')
      expect(text()).not.toMatch(/catch up/i)
      const coverage = Array.from(
        document.querySelectorAll('[data-settings-group]'),
      ).find((g) => g.querySelector('h3')?.textContent === 'Coverage')
      expect(coverage?.textContent).toContain('embedded 184 of 200')
      expect(byText('Embed 16')).toBeDefined()
    } finally {
      loaders.search = original
    }
  })
})
