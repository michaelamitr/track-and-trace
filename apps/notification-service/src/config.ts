export type Config = {
  /** notification_service runtime role (data only). Never log it: it contains a password. */
  databaseUrl: string
  natsUrl: string
  port: number
  host: string
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

type Env = Record<string, string | undefined>

/**
 * Reads the configuration from the environment and throws a ConfigError that
 * lists every missing or invalid variable. Error messages never contain the
 * database URL, because it contains a password.
 */
export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = []

  const databaseUrl = env.NOTIFICATION_DATABASE_URL?.trim()
  if (!databaseUrl) {
    problems.push('NOTIFICATION_DATABASE_URL is not set (see .env.example).')
  } else if (!hasProtocol(databaseUrl, ['postgres:', 'postgresql:'])) {
    problems.push('NOTIFICATION_DATABASE_URL must be a postgres:// or postgresql:// URL.')
  }

  const natsUrl = env.NATS_URL?.trim() || 'nats://localhost:4222'
  if (!hasProtocol(natsUrl, ['nats:', 'tls:'])) {
    problems.push('NATS_URL must be a nats:// or tls:// URL.')
  }

  // A service-specific name, because every service loads the same .env locally.
  const portText = env.NOTIFICATION_PORT?.trim() || '3005'
  const port = Number(portText)
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
    problems.push(`NOTIFICATION_PORT must be an integer from 1 to 65535, got "${portText}".`)
  }

  const host = env.HOST?.trim() || '127.0.0.1'

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`)
  }
  return { databaseUrl: databaseUrl!, natsUrl, port, host }
}

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol)
  } catch {
    return false
  }
}
