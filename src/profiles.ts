// Connection profiles (PhpStorm "data sources"): saved in the plugin's storage, passwords in its
// encrypted secrets. Remote databases can be reached through an SSH tunnel made by the system `ssh`,
// so ~/.ssh/config aliases, keys and the agent work as in a terminal.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { homedir, tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { socketFile } from './conn'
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
  // Optional, as in PhpStorm: the server's databases show in the tree
  const database = String(input.database ?? '').trim() || (type === 'postgres' ? 'postgres' : '')
  if (!name) throw new Error('Enter a connection name')
  if (!host) throw new Error('Enter the database host')
  if (!user) throw new Error('Enter the database user')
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

// ---------- SSH tunnel ----------

/** `port` on 127.0.0.1, or a socket in a folder only this user can enter. */
export type Tunnel = { port: number; socketDir: string | null; close: () => void }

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

function canConnect(at: net.NetConnectOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(at)
    s.once('connect', () => { s.destroy(); resolve(true) })
    s.once('error', () => resolve(false))
  })
}

/** GUI apps often miss SSH_AUTH_SOCK in their workers: launchd knows it on macOS, on Linux it has usual places. */
function agentSocket(): Promise<string | undefined> {
  if (process.env.SSH_AUTH_SOCK) return Promise.resolve(process.env.SSH_AUTH_SOCK)
  if (process.platform === 'linux') {
    const run = process.env.XDG_RUNTIME_DIR || `/run/user/${userInfo().uid}`
    return Promise.resolve(['keyring/ssh', 'gcr/ssh', 'ssh-agent.socket', 'openssh_agent'].map((f) => `${run}/${f}`).find((f) => existsSync(f)))
  }
  return new Promise((resolve) => {
    execFile('/bin/launchctl', ['getenv', 'SSH_AUTH_SOCK'], { timeout: 3000 }, (err, out) => {
      resolve(err ? undefined : String(out).trim() || undefined)
    })
  })
}

/**
 * Forwards a local socket to targetHost:targetPort as seen from the SSH server. The socket sits in a
 * private folder: no other program of this computer can take its place and receive the login, as it
 * could with a port. Windows has no such sockets in its ssh, so there it is a port.
 */
export async function openTunnel(ssh: SshConfig, targetHost: string, targetPort: number, timeoutMs = 15000): Promise<Tunnel> {
  const socketDir = process.platform === 'win32' ? null : await mkdtemp(path.join(tmpdir(), 'dbt-'))
  const port = socketDir ? targetPort : await freePort()
  const local = socketDir ? socketFile(socketDir, port) : `127.0.0.1:${port}`
  const args = [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ConnectTimeout=10',
    '-L', `${local}:${targetHost.includes(':') ? `[${targetHost.replace(/^\[|\]$/g, '')}]` : targetHost}:${targetPort}`,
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
  const close = () => {
    if (exited === null) child.kill()
    if (socketDir) rm(socketDir, { recursive: true, force: true }).catch(() => undefined)
  }

  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (exited !== null) {
      close()
      throw new Error(`SSH tunnel to ${ssh.host} failed: ${stderr.trim() || `ssh exited with code ${exited}`}`)
    }
    if (await canConnect(socketDir ? { path: local } : { host: '127.0.0.1', port })) return { port, socketDir, close }
    await new Promise((r) => setTimeout(r, 200))
  }
  close()
  throw new Error(`SSH tunnel to ${ssh.host} did not respond within ${Math.round(timeoutMs / 1000)} s${stderr ? `: ${stderr.trim()}` : ''}`)
}
