import { parseDuration } from './duration.js'

export type Config = {
  /** sla_service runtime role (data only). Never log it: it contains a password. */
  databaseUrl: string
  natsUrl: string
  port: number
  host: string
  /** SLA_GRACE_PERIOD: effective deadline = expectedDeliveryAt + this, fixed at registration (ADR-0018). */
  gracePeriodMs: number
  /** SLA_CHECK_INTERVAL: pause between two rounds of the deadline scheduler. */
  checkIntervalMs: number
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

type Env = Record<string, string | undefined>

export const DEFAULT_GRACE_PERIOD = 'PT15M'
export const DEFAULT_CHECK_INTERVAL = 'PT10S'

/**
 * Reads the configuration from the environment and throws a ConfigError that
 * lists every missing or invalid variable. Error messages never contain the
 * database URL, because it contains a password.
 */
export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = []

  const databaseUrl = env.SLA_DATABASE_URL?.trim()
  if (!databaseUrl) {
    problems.push('SLA_DATABASE_URL is not set (see .env.example).')
  } else if (!hasProtocol(databaseUrl, ['postgres:', 'postgresql:'])) {
    problems.push('SLA_DATABASE_URL must be a postgres:// or postgresql:// URL.')
  }

  const natsUrl = env.NATS_URL?.trim() || 'nats://localhost:4222'
  if (!hasProtocol(natsUrl, ['nats:', 'tls:'])) {
    problems.push('NATS_URL must be a nats:// or tls:// URL.')
  }

  // A service-specific name, because every service loads the same .env locally.
  const portText = env.SLA_MONITORING_PORT?.trim() || '3004'
  const port = Number(portText)
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
    problems.push(`SLA_MONITORING_PORT must be an integer from 1 to 65535, got "${portText}".`)
  }

  const host = env.HOST?.trim() || '127.0.0.1'

  const graceText = env.SLA_GRACE_PERIOD?.trim() || DEFAULT_GRACE_PERIOD
  const gracePeriodMs = parseDuration(graceText)
  if (gracePeriodMs === null) {
    problems.push(
      `SLA_GRACE_PERIOD must be an ISO 8601 duration with whole hours, minutes and seconds only, such as PT15M, got "${graceText}".`,
    )
  }

  const intervalText = env.SLA_CHECK_INTERVAL?.trim() || DEFAULT_CHECK_INTERVAL
  const checkIntervalMs = parseDuration(intervalText)
  if (checkIntervalMs === null || checkIntervalMs === 0) {
    problems.push(
      `SLA_CHECK_INTERVAL must be a non-zero ISO 8601 duration with whole hours, minutes and seconds only, such as PT10S, got "${intervalText}".`,
    )
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`)
  }
  return { databaseUrl: databaseUrl!, natsUrl, port, host, gracePeriodMs: gracePeriodMs!, checkIntervalMs: checkIntervalMs! }
}

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol)
  } catch {
    return false
  }
}
