// Discovers DDEV projects and their database credentials through the ddev CLI.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'

export type DbType = 'postgres' | 'mysql' | 'mariadb'

/** A detected database: a DDEV project or a Docker Compose service. `name` is its source key. */
export type DbProject = {
  name: string
  /** Name to show: the DDEV project, or the compose project (and service when it has several). */
  label: string
  status: string
  approot: string
  source: 'ddev' | 'compose'
}

export type DdevProject = DbProject

export type DbCredentials = {
  type: DbType
  host: string
  port: number
  user: string
  password: string
  database: string
  /** The session refuses writes (connection profiles marked read-only). */
  readOnly?: boolean
  /** Folder with the local socket of an SSH tunnel; used instead of host. */
  socketDir?: string
  /** TLS to the database: off, encrypted, or encrypted with a verified certificate. */
  ssl?: 'off' | 'require' | 'verify'
}

const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

function ddevBinary(): string | null {
  for (const dir of EXTRA_PATH) {
    if (existsSync(`${dir}/ddev`)) return `${dir}/ddev`
  }
  return null
}

function runDdev(args: string[], timeoutMs = 30000): Promise<unknown> {
  // Orca starts workers with a minimal environment: ddev needs HOME (global config, docker context)
  // and a PATH that reaches docker.
  const env = {
    ...process.env,
    HOME: process.env.HOME || homedir(),
    USER: process.env.USER || userInfo().username,
    PATH: [...EXTRA_PATH, process.env.PATH ?? ''].join(':')
  }
  const bin = ddevBinary()
  if (!bin) return Promise.reject(new Error('DDEV is not installed (no ddev command found)'))
  return new Promise((resolve, reject) => {
    execFile(bin, [...args, '-j'], { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      // ddev -j prints one JSON object per line (logs + the final result); the result has `raw`.
      const lines = String(stdout).split('\n').filter((l) => l.trim().startsWith('{'))
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]) as { raw?: unknown }
          if (parsed.raw !== undefined) return resolve(parsed.raw)
        } catch {
          // not JSON, keep looking
        }
      }
      reject(new Error(error ? `ddev ${args.join(' ')} failed: ${String(stderr || error.message).trim()}` : 'ddev returned no JSON'))
    })
  })
}

/** DDEV projects; none when DDEV is not installed. */
export async function listProjects(): Promise<DbProject[]> {
  if (!ddevBinary()) return []
  const raw = (await runDdev(['list'])) as Array<Record<string, unknown>>
  return raw.map((p) => ({
    name: String(p.name),
    label: String(p.name),
    source: 'ddev' as const,
    status: String(p.status),
    approot: String(p.approot)
  }))
}

export async function describeProject(name: string): Promise<DbCredentials> {
  // The name reaches the command line, and may come from a file in a repository
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new Error('This is not the name of a DDEV project')
  const raw = (await runDdev(['describe', name])) as { status?: string; dbinfo?: Record<string, unknown> }
  if (raw.status !== 'running') {
    throw new Error(`DDEV project "${name}" is ${raw.status ?? 'not running'}; run: ddev start`)
  }
  const db = raw.dbinfo
  if (!db || !db.published_port) throw new Error(`DDEV project "${name}" has no database`)
  const t = String(db.database_type ?? 'mariadb')
  return {
    type: t === 'postgres' ? 'postgres' : t === 'mysql' ? 'mysql' : 'mariadb',
    host: '127.0.0.1',
    port: Number(db.published_port),
    user: String(db.username ?? 'db'),
    password: String(db.password ?? 'db'),
    database: String(db.dbname ?? 'db')
  }
}
