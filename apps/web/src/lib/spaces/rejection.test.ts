import { describe, expect, it } from 'vitest'
import { rejectionStands } from './rejection'

const d = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute))

describe('rejectionStands', () => {
  it('a space that never had criteria keeps its rejection', () => {
    expect(rejectionStands(d(5), [])).toBe(true)
  })

  it('stands when decided after the live line began', () => {
    expect(rejectionStands(d(5), [{ createdAt: d(1), endedAt: null }])).toBe(
      true,
    )
  })

  it('is lifted by a line written after it', () => {
    expect(
      rejectionStands(d(5), [
        { createdAt: d(1), endedAt: d(9) },
        { createdAt: d(9), endedAt: null },
      ]),
    ).toBe(false)
  })

  it('is lifted by a clear after it, with no line live', () => {
    expect(rejectionStands(d(5), [{ createdAt: d(1), endedAt: d(7) }])).toBe(
      false,
    )
  })

  it('a change at the same instant as the decision lifts it', () => {
    expect(rejectionStands(d(5), [{ createdAt: d(5), endedAt: null }])).toBe(
      false,
    )
  })
})
