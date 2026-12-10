/**
 * Parses an ISO 8601 duration with hours, minutes and seconds only, each a
 * whole number: PT15M, PT10S, PT1H30M. Returns milliseconds, or null if the
 * text is not such a duration. Days, weeks, months and years are rejected
 * (their length is not fixed), and so are fractions.
 */
export function parseDuration(text: string): number | null {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(text)
  if (!match || text === 'PT') return null
  const [, hours = '0', minutes = '0', seconds = '0'] = match
  const ms = ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
  return Number.isSafeInteger(ms) ? ms : null
}
