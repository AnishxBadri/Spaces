import { describe, expect, it } from 'vitest'
import { setLabel } from './property-fold'

describe('setLabel', () => {
  it('keeps the name exactly as the attribute has it', () => {
    expect(setLabel('Twitter')).toBe('Set Twitter')
    expect(setLabel('Description')).toBe('Set Description')
    expect(setLabel('Thesis fit')).toBe('Set Thesis fit')
    expect(setLabel('ARR')).toBe('Set ARR')
  })
})
