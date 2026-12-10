import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from './config.js'

const databaseUrl = 'postgres://sla_service:secret123@localhost:5432/sla_db'

describe('loadConfig', () => {
  it('uses the defaults for everything but the database URL', () => {
    expect(loadConfig({ SLA_DATABASE_URL: databaseUrl })).toEqual({
      databaseUrl,
      natsUrl: 'nats://localhost:4222',
      port: 3004,
      host: '127.0.0.1',
      gracePeriodMs: 15 * 60_000,
      checkIntervalMs: 10_000,
    })
  })

  it('reads every variable', () => {
    expect(
      loadConfig({
        SLA_DATABASE_URL: databaseUrl,
        NATS_URL: 'nats://nats:4222',
        SLA_MONITORING_PORT: '8080',
        HOST: '0.0.0.0',
        SLA_GRACE_PERIOD: 'PT10S',
        SLA_CHECK_INTERVAL: 'PT1M',
      }),
    ).toEqual({ databaseUrl, natsUrl: 'nats://nats:4222', port: 8080, host: '0.0.0.0', gracePeriodMs: 10_000, checkIntervalMs: 60_000 })
  })

  it('accepts a grace period of zero but not a check interval of zero', () => {
    expect(loadConfig({ SLA_DATABASE_URL: databaseUrl, SLA_GRACE_PERIOD: 'PT0S' }).gracePeriodMs).toBe(0)
    expect(() => loadConfig({ SLA_DATABASE_URL: databaseUrl, SLA_CHECK_INTERVAL: 'PT0S' })).toThrow(/SLA_CHECK_INTERVAL must be/)
  })

  it('fails when SLA_DATABASE_URL is missing', () => {
    expect(() => loadConfig({})).toThrow(/SLA_DATABASE_URL is not set/)
  })

  it('lists every invalid value and never includes the database URL', () => {
    const env = {
      SLA_DATABASE_URL: 'mysql://user:secret123@host/db',
      NATS_URL: 'http://x',
      SLA_MONITORING_PORT: '70000',
      SLA_GRACE_PERIOD: 'P1D',
      SLA_CHECK_INTERVAL: '10s',
    }
    let error: unknown
    try {
      loadConfig(env)
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(ConfigError)
    const message = (error as Error).message
    expect(message).toMatch(/SLA_DATABASE_URL must be a postgres/)
    expect(message).toMatch(/NATS_URL must be/)
    expect(message).toMatch(/SLA_MONITORING_PORT must be an integer/)
    expect(message).toMatch(/SLA_GRACE_PERIOD must be an ISO 8601 duration .* got "P1D"/)
    expect(message).toMatch(/SLA_CHECK_INTERVAL must be .* got "10s"/)
    expect(message).not.toContain('secret123')
  })
})
