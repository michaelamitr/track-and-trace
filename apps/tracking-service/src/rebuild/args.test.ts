import { describe, expect, it } from 'vitest'
import { parseArgs } from './args.js'

describe('parseArgs', () => {
  it('defaults to compose mode and 120 s', () => {
    expect(parseArgs([])).toEqual({ compose: true, timeoutSeconds: 120 })
  })

  it('reads --no-compose and --timeout in both forms', () => {
    expect(parseArgs(['--no-compose', '--timeout', '30'])).toEqual({ compose: false, timeoutSeconds: 30 })
    expect(parseArgs(['--timeout=5'])).toEqual({ compose: true, timeoutSeconds: 5 })
  })

  it.each([['--timeout'], ['--timeout', '0'], ['--timeout', '1.5'], ['--timeout=abc']])(
    'rejects %j',
    (...args) => {
      expect(() => parseArgs(args)).toThrow('--timeout needs a whole number of seconds')
    },
  )

  it('rejects an unknown argument', () => {
    expect(() => parseArgs(['--compose=no'])).toThrow('Unknown argument "--compose=no".')
  })
})
