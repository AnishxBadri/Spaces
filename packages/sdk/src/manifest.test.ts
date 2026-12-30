import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Effect, Schema } from 'effect'
import { DOMAIN_EVENTS, PORT_NAMES } from './contract.ts'
import {
  PLUGIN_ID_MAX_LENGTH,
  ROLES,
  STORAGE_SOURCE_WITHHELD,
  decodeManifest,
  keyedProviderOf,
  settingsJsonSchema,
  toManifestJson,
} from './manifest.ts'
import type { AuthoredManifest } from './manifest.ts'
import { satisfiesSdk } from './range.ts'

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../test-fixtures/${name}`, import.meta.url), 'utf8'),
  )

/** A minimal valid on-disk manifest to vary one field at a time. */
const base = () => {
  const jobs: Record<string, Record<string, unknown>> = {
    enrich: { trigger: 'action', uses: ['Identity', 'Facts'] },
  }
  return {
    manifestVersion: 1,
    id: 'apollo',
    version: '1.2.0',
    sdk: '^1.0',
    name: 'Apollo',
    description: 'Enriches companies and people.',
    settings: { type: 'object', properties: {} },
    jobs,
  }
}

/** Every issue as `path: message`, so a test can name the field it expects. */
const issues = (input: unknown): Array<string> => {
  const result = decodeManifest(input)
  return result.success
    ? []
    : result.error.issues.map(
        (i) => `${i.path.map(String).join('.')}: ${i.message}`,
      )
}

/** The manifest, or the refusal thrown. */
const parse = (input: unknown) => {
  const result = decodeManifest(input)
  if (!result.success) throw result.error
  return result.data
}

describe('manifestSchema', () => {
  it('accepts the minimal manifest', () => {
    expect(issues(base())).toEqual([])
  })

  it('takes a connection each member keys for themselves (SDK 1.5, D78)', () => {
    const keyed = {
      ...base(),
      requires: { connection: { provider: 'granola', key: true } },
    }
    expect(issues(keyed)).toEqual([])
    expect(keyedProviderOf(parse(keyed))).toBe('granola')
    const granted = {
      ...base(),
      requires: { connection: { provider: 'google', scopes: ['email'] } },
    }
    expect(keyedProviderOf(parse(granted))).toBeNull()
    expect(
      issues({
        ...base(),
        requires: { connection: { provider: 'granola', key: false } },
      }),
    ).not.toEqual([])
  })

  it('rejects a manifest that still says kind, naming the field (D51)', () => {
    const found = issues(fixture('legacy-kind.json'))
    expect(found).toHaveLength(1)
    expect(found[0]).toMatch(/^: kind is not a manifest field \(D51\)/)
    console.info(`[sdk] refused legacy-kind.json — ${found[0]}`)
  })

  it('still names any other unknown top-level key', () => {
    expect(issues({ ...base(), colour: 'red' })).toEqual([
      ': Unrecognized key: "colour"',
    ])
  })

  it('parses the too-new fixture, which then fails the sdk check with the loader reason', () => {
    const manifest = parse(fixture('too-new-sdk.json'))
    const check = satisfiesSdk(manifest.sdk, '1.0.0')
    expect(check).toEqual({
      ok: false,
      reason: 'requires sdk ^2.0, host provides 1.0.0',
    })
    if (!check.ok) console.info(`[sdk] ${manifest.id}: ${check.reason}`)
  })

  describe('roles', () => {
    it('is optional: a manifest without it loads', () => {
      expect(parse(base())).not.toHaveProperty('roles')
    })

    it('takes any of the six jobs the catalogue groups by (D81)', () => {
      expect(ROLES).toEqual([
        'enrichment',
        'research',
        'email-calendar',
        'files',
        'meeting-notes',
        'import',
      ])
      expect(issues({ ...base(), roles: ['research', 'enrichment'] })).toEqual(
        [],
      )
    })

    it('refuses an unknown role, naming it', () => {
      expect(issues({ ...base(), roles: ['crm'] })).toEqual([
        `roles.0: unknown role "crm" — roles name jobs from ROLES (${ROLES.join(', ')})`,
      ])
    })

    it('refuses an empty list and a repeated role', () => {
      expect(issues({ ...base(), roles: [] })).toHaveLength(1)
      expect(issues({ ...base(), roles: ['files', 'files'] })).toEqual([
        'roles: roles names each role once',
      ])
    })
  })

  describe('id', () => {
    it.each(['Apollo', 'apollo.io', 'core.mailbox', '-apollo', 'apollo-', ''])(
      'rejects %j naming id',
      (id) => {
        const found = issues({ ...base(), id })
        expect(found).toHaveLength(1)
        expect(found[0]).toMatch(/^id: id is lowercase/)
      },
    )

    it.each([
      'apollo',
      'google-drive',
      'rss2',
      'a'.repeat(PLUGIN_ID_MAX_LENGTH),
    ])('accepts %j', (id) => {
      expect(issues({ ...base(), id })).toEqual([])
    })

    it('refuses an id whose plugin_<id> schema name Postgres would truncate', () => {
      const id = 'a'.repeat(PLUGIN_ID_MAX_LENGTH + 1)
      expect(`plugin_${id}`.length).toBeGreaterThan(63)
      expect(issues({ ...base(), id })).toEqual([
        expect.stringMatching(/^id: id is at most 56 characters/),
      ])
    })
  })

  describe('jobs', () => {
    it('requires a trigger from the six', () => {
      const m = base()
      m.jobs.enrich = { trigger: 'enricher', uses: ['Facts'] }
      expect(issues(m)[0]).toMatch(/^jobs\.enrich\.trigger: /)
      m.jobs.enrich = { uses: ['Facts'] }
      expect(issues(m)[0]).toMatch(/^jobs\.enrich\.trigger: /)
    })

    it('requires a non-empty uses list', () => {
      const m = base()
      m.jobs.enrich = { trigger: 'action', uses: [] }
      expect(issues(m)[0]).toMatch(/^jobs\.enrich\.uses: /)
      m.jobs.enrich = { trigger: 'action' }
      expect(issues(m)[0]).toMatch(/^jobs\.enrich\.uses: /)
    })

    it('refuses a port that is not in PORT_NAMES, naming it', () => {
      const m = base()
      m.jobs.enrich = { trigger: 'action', uses: ['Identity', 'Clock'] }
      const found = issues(m)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatch(/^jobs\.enrich\.uses\.1: unknown port "Clock"/)
    })

    it('refuses an event that is not in DOMAIN_EVENTS, naming it', () => {
      const m = base()
      m.jobs.onUpdate = {
        trigger: 'event',
        uses: ['Facts'],
        on: ['entity.updated'],
      }
      expect(issues(m)[0]).toMatch(
        /^jobs\.onUpdate\.on\.0: unknown event "entity\.updated"/,
      )
    })

    it('takes filed and deal.linked beside entity.created (SDK 1.2)', () => {
      expect(DOMAIN_EVENTS).toEqual([
        'entity.created',
        'filed',
        'deal.linked',
        'identity.added',
        'interaction.logged',
        'value.changed',
      ])
      const m = base()
      m.jobs.onFiled = { trigger: 'event', uses: ['Facts'], on: ['filed'] }
      m.jobs.onLinked = {
        trigger: 'event',
        uses: ['Facts'],
        on: ['deal.linked', 'entity.created'],
      }
      expect(issues(m)).toEqual([])
    })

    it('takes identity.added as an event', () => {
      const m = base()
      m.jobs.onIdentity = {
        trigger: 'event',
        uses: ['Facts'],
        on: ['identity.added'],
      }
      expect(issues(m)).toEqual([])
    })

    it('takes interaction.logged as an event (SDK 1.5)', () => {
      const m = base()
      m.jobs.onMeeting = {
        trigger: 'event',
        uses: ['Facts'],
        on: ['interaction.logged'],
      }
      expect(issues(m)).toEqual([])
    })

    it('takes value.changed as an event', () => {
      const m = base()
      m.jobs.onChange = {
        trigger: 'event',
        uses: ['Facts'],
        on: ['value.changed'],
      }
      expect(issues(m)).toEqual([])
    })

    it('takes accepts on a file job only, as a pattern that compiles', () => {
      const m = base()
      m.jobs.read = {
        trigger: 'file',
        uses: ['Import'],
        accepts: { filename: '-[^/]* view\\.csv$' },
      }
      expect(issues(m)).toEqual([])
      m.jobs.read = {
        trigger: 'file',
        uses: ['Import'],
        accepts: { filename: '([' },
      }
      expect(issues(m)).toEqual([
        'jobs.read.accepts.filename: accepts.filename is a regular expression',
      ])
      m.jobs.read = {
        trigger: 'action',
        uses: ['Import'],
        accepts: { filename: 'x' },
      }
      expect(issues(m)).toEqual([
        'jobs.read.accepts: accepts is only for a file job, and read is action',
      ])
    })

    it('requires schedule iff the trigger is schedule', () => {
      const m = base()
      m.jobs.sync = { trigger: 'schedule', uses: ['Http'] }
      expect(issues(m)).toEqual([
        'jobs.sync.schedule: a schedule job needs schedule',
      ])
      m.jobs.sync = {
        trigger: 'schedule',
        uses: ['Http'],
        schedule: '0 * * * *',
      }
      expect(issues(m)).toEqual([])
      m.jobs.enrich = {
        trigger: 'action',
        uses: ['Facts'],
        schedule: '0 * * * *',
      }
      expect(issues(m)).toEqual([
        'jobs.enrich.schedule: schedule is only for a schedule job, and enrich is action',
      ])
    })

    const withSchedule = (schedule: string) => {
      const m = base()
      m.jobs.sync = { trigger: 'schedule', uses: ['Http'], schedule }
      return issues(m)
    }

    it.each([
      '*/15 * * * *',
      '0 9 * * mon-fri',
      '0 0 1,15 jan-jun/2 *',
      '30 4 * * 7',
      '0 0 L * *',
      '0 0 ? * 1#2',
      '0 12 * * 5L',
      '0 0 29 feb *',
      '0 0 31 jan,feb *',
      '0 0 30 feb mon',
      '0 0 31 apr 5L',
      '0 0 30 feb fri#2',
      '0 0 * * MON#2',
      '0 0 * * friL',
      '*/05 * * * *',
    ])('accepts the schedule %j', (schedule) => {
      expect(withSchedule(schedule)).toEqual([])
    })

    // Each of these, the worker's scheduler throws on at registration.
    it.each([
      ['a b c d e', /minute "a" is not 0–59/],
      ['61 * * * *', /minute "61" is not 0–59/],
      ['0 24 * * *', /hour "24" is not 0–23/],
      ['0 0 0 * *', /day of month "0" is not 1–31/],
      ['0 0 * 13 *', /month "13" is not 1–12 or a name/],
      ['* * * * 8', /day of week "8" is not 0–7 or a name/],
      ['*/0 * * * *', /minute "\*\/0" has a step/],
      ['5-1 * * * *', /minute "5-1" runs backwards/],
      ['1-5,3 * * * *', /minute "1-5,3" names 3 twice/],
      ['0 0 * * sat,6', /day of week "sat,6" names 6 twice/],
      ['0 0 ?,5 * *', /day of month "\?,5" puts \? in a list/],
      ['0 0 30 feb *', /day of month "30" never falls in month "feb"/],
      ['0 0 30 feb ?', /day of month "30" never falls in month "feb"/],
      ['0 0 l * *', /day of month "l" is not 1–31/],
      ['0 0 * * 5l', /day of week "5l" is not 0–7 or a name/],
    ])('refuses the schedule %j where it is declared', (schedule, why) => {
      const found = withSchedule(schedule)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatch(/^jobs\.sync\.schedule: schedule: /)
      expect(found[0]).toMatch(why)
    })

    it('requires on iff the trigger is event', () => {
      const m = base()
      m.jobs.onCreate = { trigger: 'event', uses: ['Facts'] }
      expect(issues(m)).toEqual(['jobs.onCreate.on: an event job needs on'])
      m.jobs.onCreate = {
        trigger: 'event',
        uses: ['Facts'],
        on: ['entity.created'],
      }
      expect(issues(m)).toEqual([])
      m.jobs.enrich = {
        trigger: 'action',
        uses: ['Facts'],
        on: ['entity.created'],
      }
      expect(issues(m)).toEqual([
        'jobs.enrich.on: on is only for an event job, and enrich is action',
      ])
    })

    it('requires settings iff the trigger is watch (SDK 1.5)', () => {
      const m = base()
      m.jobs.lens = {
        trigger: 'watch',
        uses: ['Spaces', 'Discover', 'Log'],
        settings: { type: 'object', properties: { cap: { type: 'integer' } } },
      }
      expect(issues(m)).toEqual([])
      m.jobs.lens = { trigger: 'watch', uses: ['Spaces'] }
      expect(issues(m)).toEqual([
        'jobs.lens.settings: a watch job needs settings — the schema of what one watch holds, rendered as its form',
      ])
      m.jobs.lens = {
        trigger: 'action',
        uses: ['Spaces'],
        settings: { type: 'object' },
      }
      expect(issues(m)).toEqual([
        'jobs.lens.settings: settings on a job is only for a watch job, and lens is action',
      ])
    })

    it('takes one watch job per plugin — a watch names its plugin, not a job', () => {
      const m = base()
      const watch = { trigger: 'watch', uses: ['Spaces'], settings: {} }
      m.jobs.lens = watch
      m.jobs.other = watch
      expect(issues(m)).toEqual([
        'jobs.other: a plugin declares at most one watch job — a watch names its plugin, not a job — and this one declares lens, other',
      ])
    })

    it('refuses a dotted job name — it is the last segment of plugin.<id>.<job>', () => {
      const m = base()
      m.jobs['enrich.people'] = { trigger: 'action', uses: ['Facts'] }
      expect(issues(m)[0]).toMatch(/^jobs\.enrich\.people: a job name is/)
    })
  })

  describe('ingress', () => {
    it('is required when some job is a webhook', () => {
      const m = base()
      m.jobs.push = { trigger: 'webhook', uses: ['Content'] }
      expect(issues(m)).toEqual([
        'ingress: a plugin with a webhook job needs ingress',
      ])
      expect(issues({ ...m, ingress: { signature: 'hmac-sha256' } })).toEqual(
        [],
      )
    })

    it('is refused when no job is a webhook', () => {
      expect(issues({ ...base(), ingress: { signature: 'none' } })).toEqual([
        'ingress: ingress is only for a plugin with a webhook job',
      ])
    })
  })

  describe('actions', () => {
    it('accepts an action naming an action job', () => {
      const m = {
        ...base(),
        actions: [
          { id: 'enrich', label: 'Enrich', on: 'company', job: 'enrich' },
        ],
      }
      expect(issues(m)).toEqual([])
    })

    it('refuses a second action under an id already taken', () => {
      const m = base()
      m.jobs.enrichPerson = { trigger: 'action', uses: ['Facts'] }
      expect(
        issues({
          ...m,
          actions: [
            { id: 'enrich', label: 'Enrich', on: 'company', job: 'enrich' },
            {
              id: 'enrich',
              label: 'Enrich',
              on: 'person',
              job: 'enrichPerson',
            },
          ],
        }),
      ).toEqual([
        'actions.1.id: action id enrich is already taken — each action needs its own',
      ])
    })

    it('refuses an action naming a job whose trigger is not action', () => {
      const m = base()
      m.jobs.sync = {
        trigger: 'schedule',
        uses: ['Http'],
        schedule: '0 * * * *',
      }
      const found = issues({
        ...m,
        actions: [
          { id: 'sync', label: 'Sync now', on: 'company', job: 'sync' },
        ],
      })
      expect(found).toEqual([
        'actions.0.job: action sync names job sync, whose trigger is schedule, not action',
      ])
    })

    it('takes a payload action, on an action job only and never as a record’s button (SDK 1.5)', () => {
      const m = base()
      m.jobs.send = {
        trigger: 'action',
        input: 'payload',
        interactive: true,
        uses: ['Http'],
      }
      expect(issues(m)).toEqual([])
      expect(
        issues({
          ...m,
          actions: [{ id: 'send', label: 'Send', on: 'person', job: 'send' }],
        }),
      ).toEqual([
        "actions.0.job: action send names job send, which takes the host's payload and runs on no record",
      ])
      m.jobs.send = {
        trigger: 'schedule',
        input: 'payload',
        schedule: '0 * * * *',
        uses: ['Http'],
      }
      expect(issues(m)).toEqual([
        'jobs.send.input: input is only for an action job, and send is schedule',
      ])
    })

    it('takes the vocabulary keys an enrich action answers (SDK 1.5)', () => {
      const m = {
        ...base(),
        actions: [
          {
            id: 'enrich',
            label: 'Enrich',
            on: 'company',
            job: 'enrich',
            answers: ['company.headcount', 'company.description'],
          },
        ],
      }
      expect(issues(m)).toEqual([])
    })

    it('refuses an answer outside the vocabulary or of another kind', () => {
      const found = issues({
        ...base(),
        actions: [
          {
            id: 'enrich',
            label: 'Enrich',
            on: 'company',
            job: 'enrich',
            answers: ['company.headcount', 'company.mood'],
          },
        ],
      })
      expect(found).toEqual([
        'actions.0.answers.1: "company.mood" is not in the enrichment vocabulary',
      ])
      expect(
        issues({
          ...base(),
          actions: [
            {
              id: 'enrich',
              label: 'Enrich',
              on: 'company',
              job: 'enrich',
              answers: ['company.headcount', 'person.title'],
            },
          ],
        }),
      ).toEqual([
        'actions.0.answers.1: action enrich is on company, and person.title describes a person',
      ])
    })

    it('refuses an action naming a job the manifest does not declare', () => {
      const found = issues({
        ...base(),
        actions: [
          { id: 'enrich', label: 'Enrich', on: 'person', job: 'enrichh' },
        ],
      })
      expect(found).toEqual([
        'actions.0.job: action enrich names job enrichh, which the manifest does not declare',
      ])
    })
  })

  describe('provides storage-source', () => {
    // The port-grant table: a storage-source
    // provider never fills facts and never calls Ai; every other port in
    // PORT_NAMES stays grantable.
    const storageSource = (uses: Array<string>) => {
      const m = { ...base(), provides: 'storage-source' }
      m.jobs = { sync: { trigger: 'schedule', schedule: '*/5 * * * *', uses } }
      return m
    }

    it('withholds exactly Facts and Ai', () => {
      expect([...STORAGE_SOURCE_WITHHELD].sort()).toEqual(['Ai', 'Facts'])
    })

    const granted = PORT_NAMES.filter(
      (p) => !STORAGE_SOURCE_WITHHELD.some((w) => w === p),
    )

    it.each(granted)('grants %s', (port) => {
      expect(issues(storageSource([port]))).toEqual([])
    })

    it.each([...STORAGE_SOURCE_WITHHELD])(
      'refuses a job that uses %s, naming the rule',
      (port) => {
        const found = issues(storageSource(['Http', port]))
        expect(found).toEqual([
          `jobs.sync.uses.1: a storage-source plugin is granted no Facts and no Ai port — it delivers bytes and never decides filing or calls Ai, and sync uses ${port}`,
        ])
      },
    )

    it('leaves Facts and Ai to a plugin that provides nothing', () => {
      const m = storageSource(['Facts', 'Ai'])
      expect(issues({ ...m, provides: undefined })).toEqual([])
    })
  })

  describe('mcp', () => {
    const withMcp = (mcp: unknown) => ({
      ...base(),
      requires: { credential: { kind: 'search', scope: 'workspace' } },
      mcp,
    })

    it('accepts an https server keyed through a header', () => {
      expect(
        issues(
          withMcp({
            url: 'https://mcp.exa.ai/mcp?tools=web_search_exa',
            auth: { header: 'x-api-key' },
          }),
        ),
      ).toEqual([])
      expect(
        issues(
          withMcp({
            url: 'https://example.com/mcp',
            auth: { header: 'Authorization', scheme: 'Bearer' },
          }),
        ),
      ).toEqual([])
    })

    it('refuses a plain-http url and a header that is not one', () => {
      expect(
        issues(
          withMcp({
            url: 'http://example.com/mcp',
            auth: { header: 'x-api-key' },
          }),
        ),
      ).toEqual(['mcp.url: mcp.url is an https URL'])
      expect(
        issues(
          withMcp({
            url: 'https://example.com/mcp',
            auth: { header: 'x api key' },
          }),
        ),
      ).toEqual(['mcp.auth.header: mcp.auth.header is an HTTP header name'])
    })

    it('needs a workspace credential for its key', () => {
      const m = withMcp({
        url: 'https://example.com/mcp',
        auth: { header: 'x-api-key' },
      })
      expect(issues({ ...m, requires: undefined })).toEqual([
        'mcp: an mcp server needs requires.credential — its key comes from the vault, never the manifest',
      ])
    })
  })

  it('carries the rest of the §3 shape', () => {
    const m = {
      ...base(),
      icon: 'apollo.svg',
      requires: {
        credential: { kind: 'enrichment', scope: 'workspace' },
        connection: { provider: 'google', scopes: ['drive.readonly'] },
      },
      http: { rateLimit: { rpm: 60 } },
      provides: 'storage-source',
      sensitivity: 'inherit',
    }
    m.jobs.enrich = {
      trigger: 'action',
      uses: ['Content'],
      concurrency: 2,
      timeout: '60s',
      retry: 3,
      interactive: true,
    }
    expect(issues(m)).toEqual([])
  })
})

describe('toManifestJson', () => {
  const authored: AuthoredManifest = {
    manifestVersion: 1,
    id: 'exa',
    version: '0.1.0',
    sdk: '^1.0',
    name: 'Exa',
    description: 'Web research.',
    settings: Schema.Struct({
      maxResults: Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: 25 }),
      ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
      lookbackDays: Schema.optionalKey(Schema.Int),
    }),
    jobs: { research: { trigger: 'action', uses: ['Http', 'Content'] } },
  }

  it('serialises settings to JSON Schema of the operator input', () => {
    const json = toManifestJson(authored)
    expect(json.settings).toEqual(settingsJsonSchema(authored.settings))
    // A field with a default is not required on the form.
    expect(json.settings).not.toHaveProperty('required')
    expect(JSON.parse(JSON.stringify(json))).toEqual(json)
  })

  it('names the settings in declaration order, which jsonb would sort away', () => {
    const json = toManifestJson({
      ...authored,
      settings: Schema.Struct({
        z: Schema.String,
        a: Schema.Int,
        m: Schema.Boolean,
      }),
    })
    expect(json.settings).toMatchObject({ propertyOrder: ['z', 'a', 'm'] })
    expect(settingsJsonSchema(Schema.Struct({}))).toMatchObject({
      propertyOrder: [],
    })
  })

  it("serialises a watch job's settings the same way", () => {
    const watchSettings = Schema.Struct({
      criteria: Schema.String,
      cap: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(25))),
    })
    const json = toManifestJson({
      ...authored,
      jobs: {
        lens: { trigger: 'watch', uses: ['Spaces'], settings: watchSettings },
      },
    })
    expect(json.jobs.lens.settings).toEqual(settingsJsonSchema(watchSettings))
    expect(json.jobs.lens.settings).toMatchObject({ required: ['criteria'] })
  })

  it('emits what the settings form reads: defaults, annotations, optional keys, enums', () => {
    expect(
      settingsJsonSchema(
        Schema.Struct({
          cap: Schema.Int.annotate({ description: 'At most' })
            .check(Schema.isBetween({ minimum: 1, maximum: 100 }))
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
          region: Schema.Literals(['us', 'eu']),
          tier: Schema.Literals(['a']),
          folderId: Schema.String.annotate({ title: 'Folder id' }).check(
            Schema.isPattern(/^\d+$/),
          ),
          note: Schema.optionalKey(Schema.String),
        }),
      ),
    ).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        cap: {
          default: 10,
          type: 'integer',
          description: 'At most',
          minimum: 1,
          maximum: 100,
        },
        region: { type: 'string', enum: ['us', 'eu'] },
        tier: { type: 'string', enum: ['a'] },
        folderId: { type: 'string', title: 'Folder id', pattern: '^\\d+$' },
        note: { type: 'string' },
      },
      required: ['region', 'tier', 'folderId'],
      propertyOrder: ['cap', 'region', 'tier', 'folderId', 'note'],
    })
  })

  it('refuses to emit a manifest the loader would refuse', () => {
    expect(() => toManifestJson({ ...authored, id: 'Exa' })).toThrow(
      /id is lowercase/,
    )
  })
})
