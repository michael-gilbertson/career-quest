import { describe, expect, it } from 'vitest'
import { flagValue } from '../flag-value'

describe('flagValue', () => {
  it('returns the argument after the flag', () => {
    expect(flagValue(['--onet', '11-1011.00'], 1)).toBe('11-1011.00')
  })

  it.each([[['--onet']], [['--onet', '--force']], [['--onet', '']], [['--onet', ' ']]])('rejects a flag without a value: %j', (argv) => {
    expect(() => flagValue(argv, 1)).toThrow('--onet needs a value')
  })
})
