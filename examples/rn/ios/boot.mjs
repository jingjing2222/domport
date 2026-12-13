import { execFileSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'

// Booting a fresh simulator also performs first-run data migrations. Keep
// their progress log for diagnostics and wait for services before using it.
export function boot(device, log) {
  const fd = openSync(log, 'wx')
  try {
    execFileSync('xcrun', ['simctl', 'bootstatus', device, '-b'], {
      timeout: 300000, stdio: ['ignore', fd, fd]
    })
  } finally { closeSync(fd) }
}
