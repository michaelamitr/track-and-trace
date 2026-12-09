// Arguments of `pnpm tracking:rebuild` (ADR-0017 R4).

export type RebuildArgs = { compose: boolean; timeoutSeconds: number }

export const DEFAULT_TIMEOUT_SECONDS = 120

export const USAGE = `Usage: pnpm tracking:rebuild [--no-compose] [--timeout <seconds>]

Rebuilds the Tracking Service's database by replaying the stream (ADR-0017).
  --no-compose         dev mode: do not stop and start the compose service tracking-service;
                       stop pnpm dev:tracking before, start it when asked
  --timeout <seconds>  how long to wait for the replay (default ${DEFAULT_TIMEOUT_SECONDS})

Exit codes: 0 done, 1 failure, timeout or differences, 2 refused because Tracking holds the lock.`

export class ArgsError extends Error {
  override name = 'ArgsError'
}

export function parseArgs(args: readonly string[]): RebuildArgs {
  const result: RebuildArgs = { compose: true, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--no-compose') {
      result.compose = false
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg === '--timeout' ? args[++i] : arg.slice('--timeout='.length)
      if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1) {
        throw new ArgsError(`--timeout needs a whole number of seconds (at least 1), got "${value ?? ''}".`)
      }
      result.timeoutSeconds = Number(value)
    } else {
      throw new ArgsError(`Unknown argument "${arg}".`)
    }
  }
  return result
}
