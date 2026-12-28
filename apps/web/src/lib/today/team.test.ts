import { describe, expect, it } from 'vitest'
import { teamLine } from './team'
import type { TeamEntry } from './team'

const entry = (over: Partial<TeamEntry>): TeamEntry => ({
  id: 'a',
  verb: 'document.filed',
  at: '2026-10-15T11:02:00.000Z',
  actorName: 'Anika Rao',
  subjectName: 'Exponent',
  subjectKind: 'company',
  objectEntityName: null,
  objectKind: null,
  objectName: null,
  action: null,
  ...over,
})

describe('teamLine', () => {
  it('says who filed what under which record, with no verb code', () => {
    expect(teamLine(entry({ objectName: 'Q3 board deck.pdf' }))).toBe(
      'Anika Rao filed Q3 board deck.pdf under Exponent',
    )
    expect(teamLine(entry({}))).toBe('Anika Rao filed a file under Exponent')
  })

  it('reads a known verb in the past tense', () => {
    expect(teamLine(entry({ verb: 'mark.added' }))).toBe(
      'Anika Rao recorded a mark on Exponent',
    )
    expect(teamLine(entry({ verb: 'company.created' }))).toBe(
      'Anika Rao added Exponent',
    )
  })

  it('reads an unknown verb as its words', () => {
    expect(
      teamLine(entry({ verb: 'record.poked_at', subjectName: 'Fintech' })),
    ).toBe('Anika Rao poked at Fintech')
  })

  it('reads a file or a note that is its own subject without "on" itself', () => {
    expect(
      teamLine(
        entry({
          subjectName: 'deck.pdf',
          subjectKind: 'document',
          objectName: 'deck.pdf',
        }),
      ),
    ).toBe('Anika Rao added deck.pdf')
    expect(
      teamLine(
        entry({
          verb: 'note.kind_changed',
          subjectName: 'Exit worries',
          subjectKind: 'note',
        }),
      ),
    ).toBe('Anika Rao changed the kind of Exit worries')
    expect(
      teamLine(
        entry({
          verb: 'note.visibility_changed',
          subjectName: null,
          subjectKind: 'note',
        }),
      ),
    ).toBe('Anika Rao changed who reads a note')
  })

  it('reads an unfile as taking the file off its record', () => {
    expect(
      teamLine(
        entry({
          verb: 'document.refiled',
          action: 'unfiled',
          objectEntityName: 'deck.pdf',
          objectKind: 'document',
        }),
      ),
    ).toBe('Anika Rao took deck.pdf off Exponent')
    expect(teamLine(entry({ verb: 'document.refiled', action: 'filed' }))).toBe(
      'Anika Rao filed a file under Exponent',
    )
  })

  it('reads a file’s own changes as acting on the file', () => {
    const file = { subjectName: 'deck.pdf', subjectKind: 'document' }
    expect(teamLine(entry({ ...file, verb: 'document.arrived' }))).toBe(
      'Anika Rao received deck.pdf again',
    )
    expect(teamLine(entry({ ...file, verb: 'document.kind_changed' }))).toBe(
      'Anika Rao changed the kind of deck.pdf',
    )
    expect(
      teamLine(
        entry({
          verb: 'document.reclassified',
          subjectName: null,
          subjectKind: 'document',
        }),
      ),
    ).toBe('Anika Rao reclassified a file')
  })

  it('names the deal a deal line opened, on its company', () => {
    expect(
      teamLine(
        entry({ verb: 'deal.created', objectEntityName: 'Exponent Series A' }),
      ),
    ).toBe('Anika Rao opened the deal Exponent Series A on Exponent')
    expect(teamLine(entry({ verb: 'deal.created' }))).toBe(
      'Anika Rao opened a deal on Exponent',
    )
  })
})
