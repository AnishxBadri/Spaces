import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { BatchOutcome, SuggestionItem } from '#/lib/server-fns'
import { InboxItem, PayloadFallback, rendererFor } from './review.tsx'

/**
 * The review inbox is a queue over typed rows, and the renderer map
 * is the whole contract: a later lane adds a member to `InboxRow` and a
 * renderer keyed by its `kind`, never a second page. What has to hold for
 * that to be safe is the miss — a row whose kind this build has no renderer
 * for must print its payload and leave the rest of the list standing.
 *
 * Asserted over the dispatch rather than the page: `PairCard` wants a router
 * (`useRouter`, `Link`) and the suite runs on `environment: 'node'` with no
 * DOM, while the fallback is plain markup. `renderToStaticMarkup` is the
 * same server render the app ships through.
 */

/** Rows from a build that knows lanes this one does not. */
const ledgerRow = {
  kind: 'ledger_event',
  id: 'f1f0b6f2-7c1e-4f0a-9d2a-000000000001',
  payload: { amount: 250000, currency: 'USD' },
}
const kpiRow = {
  kind: 'kpi_observation',
  id: 'f1f0b6f2-7c1e-4f0a-9d2a-000000000002',
  payload: { metric: 'arr', value: 42 },
}
/** A kind the map *does* know, arriving without the pair the card needs. */
const pairlessRow = { kind: 'duplicate_candidate', id: 'x' }
/** The suggestion lane's kind, arriving without the record or its members. */
const memberlessRow = { kind: 'suggestion', id: 'y' }

describe('the inbox renderer map', () => {
  it('routes a known kind to its own renderer, not the fallback', () => {
    expect(rendererFor('duplicate_candidate')).not.toBe(PayloadFallback)
  })

  it('falls back for a kind no renderer is registered for', () => {
    expect(rendererFor('ledger_event')).toBe(PayloadFallback)
    expect(rendererFor('')).toBe(PayloadFallback)
  })

  it('prints the unknown row rather than throwing', () => {
    const html = renderToStaticMarkup(
      <ul>
        <InboxItem row={ledgerRow} index={0} total={1} />
      </ul>,
    )
    expect(html).toContain('ledger_event')
    expect(html).toContain('250000')
    expect(html).toContain('Unrecognized item')
  })

  it('leaves the rest of the list standing — two misses, two cards', () => {
    const rows = [ledgerRow, kpiRow]
    const html = renderToStaticMarkup(
      <ul>
        {rows.map((row, i) => (
          <InboxItem key={row.id} row={row} index={i} total={rows.length} />
        ))}
      </ul>,
    )
    expect(html).toContain('ledger_event')
    expect(html).toContain('kpi_observation')
    expect(html.match(/Unrecognized item/g)).toHaveLength(2)
  })

  it('degrades a duplicate_candidate row that carries no pair', () => {
    // The renderer is registered, so the map hits — and the row still has
    // no `a`/`b`. It prints rather than crashing the list.
    const html = renderToStaticMarkup(
      <ul>
        <InboxItem row={pairlessRow} index={0} total={1} />
      </ul>,
    )
    expect(html).toContain('Unrecognized item')
  })
})

/**
 * The suggestion lane's card is generic over `suggestion.kind`: a kind with
 * no sub-renderer prints its payload in the same row shape, so the
 * later lanes add a body, not a page. Driven over every value of the
 * database enum, so a kind added there is covered here without an edit.
 */
describe('the suggestion card', () => {
  it('routes the suggestion kind to its own renderer', () => {
    expect(rendererFor('suggestion')).not.toBe(PayloadFallback)
  })

  it('renders every suggestion_kind without throwing', async () => {
    const { suggestionKind } = await import('@spaces/db/schema')
    const { SuggestionEntry, SUGGESTION_KIND_WORD } =
      await import('#/components/inbox/suggestion-card')
    const { decisionWords } = await import('#/lib/inbox/decision-words')
    for (const kind of suggestionKind.enumValues) {
      const html = renderToStaticMarkup(
        <ul>
          <SuggestionEntry
            item={{
              id: `s-${kind}`,
              kind,
              payload: { marker: `payload-of-${kind}` },
              rationale: `because ${kind}`,
              citations: [
                {
                  ref: 'doc:x#1',
                  entityId: 'x',
                  label: 'deck.pdf · chunk 1',
                  missing: false,
                },
              ],
              fields: null,
              origin: { via: 'app' },
              source: null,
              createdAt: '2026-09-23T00:00:00.000Z',
              runId: null,
            }}
            pending={false}
            onAccept={() => {}}
            onReject={() => {}}
            admin
          />
        </ul>,
      )
      expect(html).toContain(`because ${kind}`)
      expect(html).toContain('deck.pdf · chunk 1')
      // A discovery card's verbs are its own: "File here", "Dismiss".
      const words = decisionWords({ kind, payload: {} })
      expect(html).toContain(words.accept)
      expect(html).toContain(words.reject)
      // No sub-renderer, or a patch whose fields could not be read: the
      // payload is what the row shows, under the kind's word.
      expect(html).toContain(`payload-of-${kind}`)
      expect(html).toContain(SUGGESTION_KIND_WORD[kind])
      expect(html).not.toContain('Produced by this run')
    }
  })

  it('draws a proposed space for a member with the admin’s verbs replaced, and for an admin with its name and criteria to reword', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const companyId = '00000000-0000-4000-8000-0000000000c1'
    const item: SuggestionItem = {
      id: 's-space-propose',
      kind: 'space_propose',
      payload: {
        name: 'Tidal power',
        criteria: 'Companies that turn tides into electricity.',
        parent: {
          spaceId: '00000000-0000-4000-8000-0000000000a1',
          label: 'Energy',
        },
        companies: [{ entityId: companyId, name: 'Tidewright' }],
      },
      rationale: '1 company was read and fit no space',
      citations: [],
      fields: null,
      origin: { via: 'app' },
      source: null,
      createdAt: '2026-12-30T00:00:00.000Z',
      runId: null,
    }
    const draw = (admin: boolean) =>
      renderToStaticMarkup(
        <ul>
          <SuggestionEntry
            item={item}
            pending={false}
            onAccept={() => {}}
            onReject={() => {}}
            admin={admin}
          />
        </ul>,
      )
    const member = draw(false)
    expect(member).toContain('Tidal power')
    expect(member).toContain('>Energy<')
    expect(member).toContain('Companies that turn tides into electricity.')
    expect(member).toContain(`href="/companies/${companyId}"`)
    expect(member).toContain('data-kind-icon="company"')
    expect(member).toContain('An admin accepts a new space')
    expect(member).not.toContain('<button')

    const admin = draw(true)
    expect(admin).toContain('aria-label="Name"')
    expect(admin).toContain('value="Tidal power"')
    expect(admin).toContain('maxLength="280"')
    expect(admin).toContain('>Add space</button>')
    expect(admin).toContain('>Dismiss</button>')
    expect(admin).not.toContain('An admin accepts a new space')
  })

  it('draws a proposed split: the parent, the child, its criteria and the companies that move', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const companyId = '00000000-0000-4000-8000-0000000000c2'
    const item: SuggestionItem = {
      id: 's-space-split',
      kind: 'space_split',
      payload: {
        name: 'Tidal power',
        criteria: 'Companies that turn tides into electricity.',
        parent: {
          spaceId: '00000000-0000-4000-8000-0000000000a2',
          label: 'Energy / Renewables',
        },
        companies: [{ entityId: companyId, name: 'Tidewright' }],
      },
      rationale: '3 companies stand apart from the rest of Energy / Renewables',
      citations: [],
      fields: null,
      origin: { via: 'app' },
      source: null,
      createdAt: '2026-12-30T00:00:00.000Z',
      runId: null,
    }
    const draw = (admin: boolean) =>
      renderToStaticMarkup(
        <ul>
          <SuggestionEntry
            item={item}
            pending={false}
            onAccept={() => {}}
            onReject={() => {}}
            admin={admin}
          />
        </ul>,
      )
    const member = draw(false)
    expect(member).toContain('>Split from<')
    expect(member).toContain('>Energy / Renewables<')
    expect(member).toContain('Tidal power')
    expect(member).toContain('Companies that turn tides into electricity.')
    expect(member).toContain('aria-label="Companies that move"')
    expect(member).toContain(`href="/companies/${companyId}"`)
    expect(member).toContain('An admin accepts a new space')
    expect(member).not.toContain('<button')

    const admin = draw(true)
    expect(admin).toContain('aria-label="Name"')
    expect(admin).toContain('value="Tidal power"')
    expect(admin).toContain('aria-label="Criteria"')
    expect(admin).toContain('>Split space</button>')
    expect(admin).toContain('>Dismiss</button>')
    expect(admin).not.toContain('An admin accepts a new space')
  })

  it('draws a newer version as its two documents and the one verb (D59)', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const v2 = '00000000-0000-4000-8000-000000000002'
    const v3 = '00000000-0000-4000-8000-000000000003'
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={{
            id: 's-supersedes',
            kind: 'supersedes',
            payload: {
              newerId: v3,
              olderId: v2,
              newerName: 'Seed deck v3.pdf',
              olderName: 'Seed deck v2.pdf',
              documentKind: 'deck',
            },
            rationale:
              'Deck filed 13 Oct 2026, after the one this record already holds.',
            citations: [
              {
                ref: `doc:${v3}#0`,
                entityId: v3,
                label: 'Seed deck v3.pdf · chunk 0',
                missing: false,
              },
              {
                ref: `doc:${v2}#0`,
                entityId: v2,
                label: 'Seed deck v2.pdf · chunk 0',
                missing: false,
              },
            ],
            fields: null,
            origin: { via: 'app' },
            source: null,
            createdAt: '2026-10-13T00:00:00.000Z',
            runId: null,
          }}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    expect(html.split('Seed deck v3.pdf')).toHaveLength(2)
    expect(html.split('Seed deck v2.pdf')).toHaveLength(2)
    expect(html).toContain('is a newer version of')
    expect(html).toContain('13 Oct 2026')
    expect(html).toContain('>Mark as newer version</button>')
    expect(html).toContain('>Dismiss</button>')
    expect(html).not.toContain('<svg')
  })

  it('draws a re-file as one line naming the document and both records', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={{
            id: 's-refile',
            kind: 'refile_document',
            payload: {
              documentId: '00000000-0000-4000-8000-000000000001',
              fromEntityId: '00000000-0000-4000-8000-000000000002',
              toEntityId: '00000000-0000-4000-8000-000000000003',
              sourcePath: 'My Drive / Research / Hydrogen / Ohium',
              documentName: 'deck.pdf',
              fromName: 'Ohmium',
              toName: 'Ohium',
            },
            rationale: 'Moved in the source',
            citations: [],
            fields: null,
            origin: { via: 'integration' },
            source: null,
            createdAt: '2026-10-16T00:00:00.000Z',
            runId: null,
          }}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    expect(html).toMatch(
      /Re-file <\/span><span[^>]*>deck\.pdf<\/span><span[^>]*> from <\/span><span[^>]*>Ohmium<\/span><span[^>]*> to <\/span><span[^>]*>Ohium<\/span>/,
    )
    expect(html).toContain('Re-file</button>')
    expect(html).toContain('Dismiss</button>')
  })

  it('draws a ledger event as the diff against the holding and what it would append', async () => {
    const { SuggestionEntry, ledgerEventParts } =
      await import('#/components/inbox/suggestion-card')
    const common = {
      companyId: '00000000-0000-4000-8000-000000000001',
      companyName: 'Acme',
      documentId: '00000000-0000-4000-8000-000000000002',
      documentName: 'Cap table.xlsx',
      revisionId: 'rev-2',
      before: {
        ownershipPct: 0.124,
        fairValue: 1_200_000,
        currency: 'USD',
        roundKind: 'Series A',
        roundDate: '2025-01-10',
      },
      after: { ownershipPct: 0.098 },
    }
    const markPayload = {
      ...common,
      event: 'mark' as const,
      proposed: {
        holdingId: '00000000-0000-4000-8000-000000000003',
        date: '2026-03-01',
        fairValue: 1_500_000,
        currency: 'USD',
        basis: 'round_price' as const,
      },
    }
    expect(ledgerEventParts(markPayload, '2026-10-26')).toEqual({
      moved: 'ownership moved 12.4% → 9.8%',
      proposed: 'fair value $1.2M → $1.5M · 1 Mar',
      verb: 'propose a mark',
    })
    expect(
      ledgerEventParts(
        {
          ...common,
          event: 'round',
          proposed: {
            date: '2026-03-01',
            kind: 'Series B',
            raised: 4_000_000,
            currency: 'USD',
          },
        },
        '2026-10-26',
      ),
    ).toEqual({
      moved: 'ownership moved 12.4% → 9.8%',
      proposed: 'Series B · $4M · 1 Mar',
      verb: 'propose a round',
    })
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={{
            id: 's-ledger',
            kind: 'ledger_event',
            payload: markPayload,
            rationale: 'Read from a new revision of Cap table.xlsx.',
            citations: [],
            fields: null,
            origin: { via: 'app' },
            source: null,
            createdAt: '2026-10-16T00:00:00.000Z',
            runId: null,
          }}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    expect(html).toContain('ownership moved 12.4% → 9.8%')
    expect(html).toContain('fair value $1.2M → $1.5M')
    expect(html).toContain(', propose a mark')
    expect(html).not.toContain('<pre')
    expect(html).toContain('Record mark</button>')
    expect(html).toContain('Dismiss</button>')
  })

  it('links a suggestion a run produced to that run (SPA-100)', async () => {
    const { SuggestionEntry, usageRunHref } =
      await import('#/components/inbox/suggestion-card')
    const runId = '00000000-0000-4000-8000-000000000100'
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={{
            id: 's-run',
            kind: 'note',
            payload: { title: 'Summary', markdown: 'Body', sourceId: runId },
            rationale: 'from a run',
            citations: [],
            fields: null,
            origin: { via: 'app' },
            source: null,
            createdAt: '2026-09-27T00:00:00.000Z',
            runId,
          }}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    expect(html).toContain('Produced by this run')
    expect(html).toContain(`href="${usageRunHref(runId)}"`)
  })

  it('draws an attribute_patch through its fields, not its payload', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={{
            id: 's-patch',
            kind: 'attribute_patch',
            payload: { founded_year: { value: 2019, refs: [], confidence: 1 } },
            rationale: null,
            citations: [],
            fields: [
              {
                slug: 'founded_year',
                name: 'Founded',
                type: 'number',
                options: null,
                isSystem: true,
                value: 2019,
                current: null,
                confidence: null,
              },
            ],
            origin: { via: 'app' },
            source: null,
            createdAt: '2026-09-23T00:00:00.000Z',
            runId: null,
          }}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    expect(html).toContain('Founded')
    expect(html).toContain('2019')
    expect(html).not.toContain('confidence')
  })

  it('labels an MCP proposal with its token, and an in-app one not at all', async () => {
    // A proposal from an outside assistant is distinguishable.
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const draw = (origin: SuggestionItem['origin']) =>
      renderToStaticMarkup(
        <ul>
          <SuggestionEntry
            item={{
              id: 's-origin',
              kind: 'attribute_patch',
              payload: {},
              rationale: 'Read on their site',
              citations: [],
              fields: null,
              origin,
              source: null,
              runId: null,
              createdAt: '2026-09-23T00:00:00.000Z',
            }}
            pending={false}
            onAccept={() => {}}
            onReject={() => {}}
          />
        </ul>,
      )
    const outside = draw({ via: 'mcp', token: 'Claude Desktop' })
    expect(outside).toContain('Proposed over MCP by token')
    expect(outside).toContain('Claude Desktop')
    const inApp = draw({ via: 'app' })
    expect(inApp).not.toContain('Proposed over MCP')
    expect(inApp).not.toContain('Proposed by an integration')
  })

  it('draws an identity as the person the deck named, not its payload', async () => {
    // The claim's rows in the patch body's label/value shape.
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={{
            id: 's-identity',
            kind: 'identity',
            payload: {
              name: 'Ada Founder',
              role: 'CEO',
              email: 'ada@deckco.example',
              linkedin: 'https://linkedin.com/in/ada',
            },
            rationale: 'Named in deck.pdf as CEO',
            citations: [],
            fields: null,
            origin: { via: 'app' },
            source: null,
            createdAt: '2026-09-23T00:00:00.000Z',
            runId: null,
          }}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    for (const text of [
      'Person',
      'Ada Founder',
      'Role',
      'CEO',
      'ada@deckco.example',
      'LinkedIn',
      'https://linkedin.com/in/ada',
    ])
      expect(html).toContain(text)
    // Drawn, not dumped: no JSON key quoting.
    expect(html).not.toContain('&quot;name&quot;')
  })

  it('degrades a suggestion row that carries no suggestions', () => {
    const html = renderToStaticMarkup(
      <ul>
        <InboxItem row={memberlessRow} index={0} total={1} />
      </ul>,
    )
    expect(html).toContain('Unrecognized item')
  })
})

/**
 * The two bulk verbs: "Accept all" on the card header, "Accept
 * column" on each field row, and a failed field's message inline under it.
 */
describe('bulk accept on the suggestion card', () => {
  const patch: SuggestionItem = {
    id: 's-bulk',
    kind: 'attribute_patch',
    payload: {},
    rationale: null,
    citations: [],
    fields: [
      {
        slug: 'location',
        name: 'Location',
        type: 'text',
        options: null,
        isSystem: true,
        value: 'Oslo',
        current: null,
        confidence: null,
      },
      {
        slug: 'founded_year',
        name: 'Founded',
        type: 'number',
        options: null,
        isSystem: true,
        value: 2021,
        current: null,
        confidence: null,
      },
    ],
    origin: { via: 'app' },
    source: null,
    createdAt: '2026-09-23T00:00:00.000Z',
    runId: null,
  }

  it('draws Accept all on the card header', async () => {
    const { AcceptAllButton } =
      await import('#/components/inbox/suggestion-card')
    const html = renderToStaticMarkup(
      <AcceptAllButton pending={false} onClick={() => {}} />,
    )
    expect(html).toContain('Accept all')
    expect(html).not.toContain('disabled=""')
  })

  it('draws Accept column per field and the failed field message inline', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={patch}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
          actions={{
            pending: false,
            failureOf: (id, slug) =>
              id === 's-bulk' && slug === 'founded_year'
                ? 'founded_year: Expected number'
                : null,
            onAcceptColumn: () => {},
          }}
        />
      </ul>,
    )
    expect(html.match(/Accept column/g)).toHaveLength(2)
    expect(html).toContain('founded_year: Expected number')
    expect(html.match(/role="alert"/g)).toHaveLength(1)
  })

  it('draws no column affordance without actions', async () => {
    const { SuggestionEntry } =
      await import('#/components/inbox/suggestion-card')
    const html = renderToStaticMarkup(
      <ul>
        <SuggestionEntry
          item={patch}
          pending={false}
          onAccept={() => {}}
          onReject={() => {}}
        />
      </ul>,
    )
    expect(html).not.toContain('Accept column')
  })

  it('summarises a batch, and says so when nothing applied', async () => {
    const { batchSummary } = await import('#/components/inbox/suggestion-card')
    const ok: BatchOutcome = { suggestionId: 'a', slug: 'x', ok: true }
    const bad: BatchOutcome = {
      suggestionId: 'a',
      slug: 'y',
      ok: false,
      message: 'y: no',
    }
    expect(batchSummary([ok, ok, ok, ok, bad])).toBe('4 applied, 1 failed')
    expect(batchSummary([ok])).toBe('1 applied')
    expect(batchSummary([bad, bad])).toBe(
      'Nothing applied — 2 failed, all still open',
    )
  })
})

/**
 * A space's discovery cards: one group under a bone space head —
 * path, `via` the plugin's mark, the count — each card with its name,
 * domain, evidence chips opening their URLs, and its two verbs.
 */
describe('the discovery group', () => {
  const spaceId = 'a1f0b6f2-7c1e-4f0a-9d2a-000000000001'
  const card = (
    kind: 'add_record' | 'file_record',
    extra: object = {},
  ): SuggestionItem => ({
    id: `d-${kind}`,
    kind,
    payload: {
      spaceId,
      domain: kind === 'add_record' ? 'orbit.example' : 'redwire.example',
      name: kind === 'add_record' ? 'Orbit' : 'Redwire',
      evidence: [
        { url: 'https://news.example/orbit', title: 'Orbit raises' },
        { url: 'https://www.blog.example/post' },
      ],
      watchIds: ['b1f0b6f2-7c1e-4f0a-9d2a-000000000001'],
      ...(kind === 'add_record'
        ? { aliases: [], subspaceHint: null }
        : { entityId: 'c1f0b6f2-7c1e-4f0a-9d2a-000000000001' }),
      ...extra,
    },
    rationale: null,
    citations: [],
    fields: null,
    origin: { via: 'integration' },
    source: null,
    createdAt: '2026-10-10T00:00:00.000Z',
    runId: null,
  })

  it('routes the discovery kind to its own renderer', () => {
    expect(rendererFor('discovery')).not.toBe(PayloadFallback)
  })

  it('heads the group with the space path, via the plugin mark, and the count', async () => {
    const { DiscoveryHead } = await import('#/components/inbox/discovery-group')
    const html = renderToStaticMarkup(
      <DiscoveryHead
        group={{
          kind: 'discovery',
          id: spaceId,
          space: { id: spaceId, name: 'Launch', path: 'Space tech / Launch' },
          via: ['Exa'],
          suggestions: [card('add_record'), card('file_record')],
          latestAt: '2026-10-10T00:00:00.000Z',
        }}
      />,
    )
    expect(html).toContain('Space tech / Launch')
    expect(html).toContain(`href="/spaces/${spaceId}"`)
    expect(html).toContain('bg-bone')
    expect(html).toMatch(/via.*data-provider-mark="exa".*Exa/)
    expect(html).toMatch(/mono[^"]*">2<\/span>/)
  })

  it('draws a card with its refs opening the evidence URLs and its two verbs', async () => {
    const { DiscoveryEntry } =
      await import('#/components/inbox/discovery-group')
    const draw = (item: SuggestionItem) =>
      renderToStaticMarkup(
        <ul>
          <DiscoveryEntry
            item={item}
            pending={false}
            after={null}
            onAccept={() => {}}
            onDismiss={() => {}}
          />
        </ul>,
      )
    const add = draw(card('add_record'))
    expect(add).toContain('Orbit')
    expect(add).toContain('orbit.example')
    expect(add).toContain('href="https://news.example/orbit"')
    expect(add).toContain('Orbit raises')
    // No title: the chip reads as the page's host.
    expect(add).toContain('href="https://www.blog.example/post"')
    expect(add).toContain('>blog.example</a>')
    expect(add).toContain('Add and file')
    expect(add).toContain('Dismiss')
    expect(add).toContain('never suggested in this space again')
    // One watch found it: the head's `via` says so; no "found by" line.
    expect(add).not.toContain('found by')

    const file = draw(
      card('file_record', {
        watchIds: [
          'b1f0b6f2-7c1e-4f0a-9d2a-000000000001',
          'b1f0b6f2-7c1e-4f0a-9d2a-000000000002',
        ],
      }),
    )
    expect(file).toContain('File here')
    expect(file).not.toContain('Add and file')
    expect(file).toContain('found by 2 watches')
  })

  it('shows the after-state once accepted, in place of the verbs', async () => {
    const { DiscoveryEntry } =
      await import('#/components/inbox/discovery-group')
    const html = renderToStaticMarkup(
      <ul>
        <DiscoveryEntry
          item={card('add_record')}
          pending
          after="enriching"
          onAccept={() => {}}
          onDismiss={() => {}}
        />
      </ul>,
    )
    expect(html).toContain('Added · enriching')
    expect(html).not.toContain('Add and file')
    expect(html).not.toContain('Dismiss')
  })
})
