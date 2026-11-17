// Connection profiles (PhpStorm "data sources"): saved in the plugin's storage, passwords in its
// encrypted secrets. Remote databases can be reached through an SSH tunnel made by the system `ssh`,
// so ~/.ssh/config aliases, keys and the agent work as in a terminal.
import { execFile, spawn } from 'node:child_process'
import net from 'node:net'
import { homedir, userInfo } from 'node:os'
import type { DbType } from './ddev'

export type SshConfig = { host: string; port?: number | null; user?: string | null; identityFile?: string | null }

export type Profile = {
  id: string
  name: string
  type: DbType
  host: string
  port: number
  user: string
  database: string
  readOnly: boolean
  ssh: SshConfig | null
  /** Orca project the connection belongs to (as Orca names it, e.g. "shop"); null: every project. */
  scope: string | null
  /** TLS for a direct connection; through an SSH tunnel the tunnel already encrypts. */
  ssl: 'off' | 'require' | 'verify'
  /** Marks tabs and headers, PhpStorm style; null: no colour. */
  color: ProfileColor | null
  /** Shows a "production" banner wherever this connection is open. */
  production: boolean
}

export const PROFILE_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'] as const
export type ProfileColor = (typeof PROFILE_COLORS)[number]

/** This machine: traffic never leaves it, so it needs no encryption. */
export function isLocalHost(host: string): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host) || /\.ddev\.site$/i.test(host)
}

/** What the panel gets: never the password. */
export type ProfileSummary = Profile & { hasPassword: boolean }

/** Profiles are addressed like DDEV projects, with this prefix: "@<id>". */
export const PROFILE_PREFIX = '@'
export const isProfileKey = (key: string) => key.startsWith(PROFILE_PREFIX)
export const profileKey = (id: string) => `${PROFILE_PREFIX}${id}`

const DEFAULT_PORT: Record<DbType, number> = { postgres: 5432, mysql: 3306, mariadb: 3306 }

/** Checks and normalises a profile from the panel; throws a message the person can act on. */
export function validateProfile(input: Partial<Profile>): Omit<Profile, 'id'> & { id?: string } {
  const type = input.type
  if (type !== 'postgres' && type !== 'mysql' && type !== 'mariadb') throw new Error('Choose a database type')
  const name = String(input.name ?? '').trim()
  const host = String(input.host ?? '').trim()
  const user = String(input.user ?? '').trim()
  const database = String(input.database ?? '').trim()
  if (!name) throw new Error('Enter a connection name')
  if (!host) throw new Error('Enter the database host')
  if (!user) throw new Error('Enter the database user')
  if (!database) throw new Error('Enter the database name')
  // Values reach ssh as arguments: a leading dash would read as an option
  for (const [label, v] of [['host', host], ['user', user]] as const) {
    if (v.startsWith('-') || /\s/.test(v)) throw new Error(`Invalid ${label}: ${v}`)
  }
  const port = input.port ? Number(input.port) : DEFAULT_PORT[type]
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be a number 1–65535')
  let ssh: SshConfig | null = null
  if (input.ssh && String(input.ssh.host ?? '').trim()) {
    const sshHost = String(input.ssh.host).trim()
    const sshUser = String(input.ssh.user ?? '').trim() || null
    const identityFile = String(input.ssh.identityFile ?? '').trim() || null
    const sshPort = input.ssh.port ? Number(input.ssh.port) : null
    for (const v of [sshHost, sshUser]) {
      if (v && (v.startsWith('-') || /[\s@]/.test(v))) throw new Error(`Invalid SSH value: ${v}`)
    }
    if (identityFile?.startsWith('-')) throw new Error(`Invalid key file: ${identityFile}`)
    if (sshPort !== null && (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535)) throw new Error('SSH port must be a number 1–65535')
    ssh = { host: sshHost, port: sshPort, user: sshUser, identityFile }
  }
  const scope = String(input.scope ?? '').trim() || null
  const ssl = input.ssl === 'require' || input.ssl === 'verify' ? input.ssl : 'off'
  // Credentials and data must not cross a network in clear text
  if (!ssh && ssl === 'off' && !isLocalHost(host)) {
    throw new Error(`The connection to ${host} would cross the network unencrypted (login, password and data). Turn on an SSH tunnel or SSL.`)
  }
  const color = PROFILE_COLORS.includes(input.color as ProfileColor) ? (input.color as ProfileColor) : null
  return { id: input.id, name, type, host, port, user, database, readOnly: Boolean(input.readOnly), ssh, scope, ssl, color, production: Boolean(input.production) }
}

// ---------- read-only guard ----------

const READ_ONLY_START = /^(select|with|show|explain|describe|desc|values|table)\b/i

/** Strips comments and string literals so keywords inside them do not count. */
function codeOnly(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/`(?:[^`]|``)*`/g, '``')
}

/**
 * Read-only connections take one reading statement at a time. The database session is read-only
 * as well; this only gives a clear message before the database refuses.
 */
export function assertReadOnlySql(sql: string): void {
  const statements = codeOnly(sql).split(';').map((s) => s.trim()).filter(Boolean)
  if (statements.length !== 1) throw new Error('Read-only connection: run one statement at a time')
  if (!READ_ONLY_START.test(statements[0])) {
    throw new Error('Read-only connection: only SELECT, WITH, SHOW, EXPLAIN and DESCRIBE are allowed')
  }
}

// ---------- SSH tunnel ----------

export type Tunnel = { port: number; close: () => void }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo
      srv.close(() => resolve(port))
    })
  })
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    s.once('connect', () => { s.destroy(); resolve(true) })
    s.once('error', () => resolve(false))
  })
}

/** GUI apps on macOS often miss SSH_AUTH_SOCK in their workers; launchd still knows it. */
function agentSocket(): Promise<string | undefined> {
  if (process.env.SSH_AUTH_SOCK) return Promise.resolve(process.env.SSH_AUTH_SOCK)
  return new Promise((resolve) => {
    execFile('/bin/launchctl', ['getenv', 'SSH_AUTH_SOCK'], { timeout: 3000 }, (err, out) => {
      resolve(err ? undefined : String(out).trim() || undefined)
    })
  })
}

/** Forwards a free local port to targetHost:targetPort as seen from the SSH server. */
export async function openTunnel(ssh: SshConfig, targetHost: string, targetPort: number, timeoutMs = 15000): Promise<Tunnel> {
  const port = await freePort()
  const args = [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ConnectTimeout=10',
    '-L', `127.0.0.1:${port}:${targetHost}:${targetPort}`,
    ...(ssh.port ? ['-p', String(ssh.port)] : []),
    ...(ssh.identityFile ? ['-i', ssh.identityFile.replace(/^~(?=\/)/, homedir())] : []),
    '--',
    ssh.user ? `${ssh.user}@${ssh.host}` : ssh.host
  ]
  const env = {
    ...process.env,
    HOME: process.env.HOME || homedir(),
    USER: process.env.USER || userInfo().username,
    SSH_AUTH_SOCK: await agentSocket()
  }
  const child = spawn('/usr/bin/ssh', args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += String(d) })
  let exited: number | null = null
  child.once('exit', (code) => { exited = code ?? -1 })
  const close = () => { if (exited === null) child.kill() }

  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (exited !== null) {
      throw new Error(`SSH tunnel to ${ssh.host} failed: ${stderr.trim() || `ssh exited with code ${exited}`}`)
    }
    if (await canConnect(port)) return { port, close }
    await new Promise((r) => setTimeout(r, 200))
  }
  close()
  throw new Error(`SSH tunnel to ${ssh.host} did not respond within ${Math.round(timeoutMs / 1000)} s${stderr ? `: ${stderr.trim()}` : ''}`)
}
