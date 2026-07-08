import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const require = createRequire(import.meta.url)

function assertInstalled() {
  try {
    require.resolve('better-sqlite3')
  } catch {
    console.error('[native-deps] better-sqlite3 is not installed. Run `npm install` first.')
    process.exit(1)
  }
}

function smokeTest() {
  const Database = require('better-sqlite3')
  const db = new Database(':memory:')

  try {
    const row = db.prepare('SELECT 1 AS ok').get()
    if (row?.ok !== 1) {
      throw new Error('unexpected sqlite smoke-test result')
    }
  } finally {
    db.close()
  }
}

function rebuild() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  return spawnSync(npmCmd, ['rebuild', 'better-sqlite3'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
    },
  })
}

assertInstalled()

try {
  smokeTest()
} catch (error) {
  console.warn('[native-deps] better-sqlite3 failed to load, rebuilding...')
  console.warn(`[native-deps] ${error instanceof Error ? error.message : String(error)}`)

  const result = rebuild()
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }

  smokeTest()
}
