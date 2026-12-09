import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

/** The compose service that the rebuild stops and starts (compose.yaml). */
export const TRACKING_COMPOSE_SERVICE = 'tracking-service'

/** What the rebuild needs from Docker Compose; tests pass a fake and never call Docker. */
export type ComposeControl = {
  stop(service: string): Promise<void>
  start(service: string): Promise<void>
}

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

const run = promisify(execFile)

/** `docker compose stop|start <service>`, run from the repository root (compose.yaml). */
export function dockerCompose(cwd: string = REPO_ROOT): ComposeControl {
  async function compose(command: 'stop' | 'start', service: string): Promise<void> {
    try {
      await run('docker', ['compose', command, service], { cwd, timeout: 60_000 })
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim()
      throw new Error(`docker compose ${command} ${service} failed${stderr ? `: ${stderr}` : ''}`, { cause: err })
    }
  }
  return {
    stop: (service) => compose('stop', service),
    start: (service) => compose('start', service),
  }
}
