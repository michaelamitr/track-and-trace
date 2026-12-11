import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from './config.js'

const databaseUrl = 'postgres://notification_service:secret123@localhost:5432/notification_db'

describe('loadConfig', () => {
  it('uses the defaults for everything but the database URL', () => {
    expect(loadConfig({ NOTIFICATION_DATABASE_URL: databaseUrl })).toEqual({
      databaseUrl,
      natsUrl: 'nats://localhost:4222',
      port: 3005,
      host: '127.0.0.1',
    })
  })

  it('reads every variable', () => {
    expect(
      loadConfig({
        NOTIFICATION_DATABASE_URL: databaseUrl,
        NATS_URL: 'nats://nats:4222',
        NOTIFICATION_PORT: '8080',
        HOST: '0.0.0.0',
      }),
    ).toEqual({ databaseUrl, natsUrl: 'nats://nats:4222', port: 8080, host: '0.0.0.0' })
  })

  it('fails when NOTIFICATION_DATABASE_URL is missing', () => {
    expect(() => loadConfig({})).toThrow(/NOTIFICATION_DATABASE_URL is not set/)
  })

  it('lists every invalid value and never includes the database URL', () => {
    let error: unknown
    try {
      loadConfig({ NOTIFICATION_DATABASE_URL: 'mysql://user:secret123@host/db', NATS_URL: 'http://x', NOTIFICATION_PORT: '70000' })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(ConfigError)
    const message = (error as Error).message
    expect(message).toMatch(/NOTIFICATION_DATABASE_URL must be a postgres/)
    expect(message).toMatch(/NATS_URL must be/)
    expect(message).toMatch(/NOTIFICATION_PORT must be an integer/)
    expect(message).not.toContain('secret123')
  })
})
