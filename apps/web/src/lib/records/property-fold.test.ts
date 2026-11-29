import { describe, expect, it } from 'vitest'
import { setLabel } from './property-fold'

describe('setLabel', () => {
  it('lowers the first letter, keeping an acronym or an inner capital', () => {
    expect(setLabel('Description')).toBe('Set description')
    expect(setLabel('Thesis fit')).toBe('Set thesis fit')
    expect(setLabel('LinkedIn')).toBe('Set LinkedIn')
    expect(setLabel('ARR')).toBe('Set ARR')
    expect(setLabel('URL slug')).toBe('Set URL slug')
  })
})
