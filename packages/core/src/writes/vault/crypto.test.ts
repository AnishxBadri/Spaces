import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * A secret written under one master key and read under another fails, and
 * the failure names the key: a lost or regenerated `secret.key` is otherwise
 * a bare GCM error an operator cannot act on.
 */

const crypto = async (key: Buffer) => {
  vi.stubEnv('MASTER_KEY', key.toString('base64'))
  vi.resetModules()
  return import('./crypto')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('decryptSecret', () => {
  it('round-trips under the key it was written with', async () => {
    const key = randomBytes(32)
    const blob = (await crypto(key)).encryptSecret(
      'invented-key',
      'workspace:google',
    )
    expect((await crypto(key)).decryptSecret(blob, 'workspace:google')).toBe(
      'invented-key',
    )
  })

  it('names the master key when it changed since the write', async () => {
    const blob = (await crypto(randomBytes(32))).encryptSecret(
      'invented-key',
      'workspace:google',
    )
    const { decryptSecret } = await crypto(randomBytes(32))
    expect(() => decryptSecret(blob, 'workspace:google')).toThrow(
      /master key is not the one it was written with.*MASTER_KEY or .*secret\.key/,
    )
  })
})
