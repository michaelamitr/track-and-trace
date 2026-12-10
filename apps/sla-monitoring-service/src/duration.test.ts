import { describe, expect, it } from 'vitest'
import { parseDuration } from './duration.js'

describe('parseDuration', () => {
  it.each([
    ['PT15M', 15 * 60_000],
    ['PT10S', 10_000],
    ['PT0S', 0],
    ['PT1H30M', 90 * 60_000],
    ['PT2H', 2 * 3_600_000],
    ['PT1H2M3S', 3_723_000],
    ['PT90S', 90_000],
  ])('%s is %i ms', (text, ms) => {
    expect(parseDuration(text)).toBe(ms)
  })

  it.each(['', 'PT', 'P1D', 'P1DT1H', 'PT1.5S', 'PT-5S', '15M', 'pt15m', 'PT15M ', 'PT1S2M', '600', 'P1W'])(
    'rejects "%s"',
    (text) => {
      expect(parseDuration(text)).toBeNull()
    },
  )
})
