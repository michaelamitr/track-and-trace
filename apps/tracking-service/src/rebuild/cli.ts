import { jetstreamManager } from '@nats-io/jetstream'
import { closeNats, connectNats } from '@tt/messaging'
import { ArgsError, parseArgs, USAGE } from './args.js'
import { dockerCompose } from './compose.js'
import { EXIT, runRebuild } from './rebuild.js'

// `pnpm tracking:rebuild` (ADR-0017 R4); see RUNBOOK.md. Config values are never
// printed: the database URL contains a password.

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    return EXIT.done
  }
  let args
  try {
    args = parseArgs(argv)
  } catch (err) {
    if (!(err instanceof ArgsError)) throw err
    console.error(`${err.message}\n\n${USAGE}`)
    return EXIT.failed
  }

  const databaseUrl = process.env.TRACKING_MIGRATIONS_DATABASE_URL
  if (!databaseUrl) {
    console.error('TRACKING_MIGRATIONS_DATABASE_URL is not set. Add it to .env (see .env.example).')
    return EXIT.failed
  }
  const natsUrl = process.env.NATS_URL?.trim() || 'nats://localhost:4222'

  let nc
  try {
    nc = await connectNats(natsUrl, { name: 'tracking-rebuild' })
  } catch (err) {
    console.error(`Cannot connect to NATS: ${err instanceof Error ? err.message : String(err)}`)
    return EXIT.failed
  }
  try {
    return await runRebuild({
      databaseUrl,
      jsm: await jetstreamManager(nc),
      useCompose: args.compose,
      compose: dockerCompose(),
      timeoutMs: args.timeoutSeconds * 1000,
      print: (line) => console.log(line),
    })
  } finally {
    await closeNats(nc)
  }
}

process.exit(await main())
