// Discovers databases of Docker Compose projects (outside DDEV) through the docker CLI: services on
// the MySQL/MariaDB or PostgreSQL port, credentials from the variables the official images read.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import type { DbCredentials, DbProject, DbType } from './ddev'

/** The part of `docker inspect` this module reads. */
export type Container = {
  Name: string
  Config: { Image: string; Env: string[] | null; Labels: Record<string, string> | null; ExposedPorts?: Record<string, unknown> | null }
  State: { Status: string }
  NetworkSettings: { Ports: Record<string, Array<{ HostIp: string; HostPort: string }> | null> | null }
}

const PREFIX = 'compose:'
const PROJECT = 'com.docker.compose.project'
const SERVICE = 'com.docker.compose.service'
const WORKDIR = 'com.docker.compose.project.working_dir'

/** Source key of a compose service: `compose:<project>/<service>` (compose names hold no `/`). */
export const composeKey = (project: string, service: string): string => `${PREFIX}${project}/${service}`
export const isComposeKey = (key: string): boolean => key.startsWith(PREFIX)

export function parseComposeKey(key: string): { project: string; service: string } | null {
  if (!isComposeKey(key)) return null
  const [project, service] = key.slice(PREFIX.length).split('/')
  return project && service ? { project, service } : null
}

const labelsOf = (c: Container) => c.Config.Labels ?? {}

/** Image name without registry, namespace and tag: `docker.io/bitnami/postgresql:16` -> `postgresql`. */
function imageName(c: Container): string {
  return (c.Config.Image.split('/').pop() ?? '').split(/[:@]/)[0].toLowerCase()
}

function dbPortOf(c: Container): 3306 | 5432 | null {
  const ports = new Set([...Object.keys(c.Config.ExposedPorts ?? {}), ...Object.keys(c.NetworkSettings.Ports ?? {})])
  if (ports.has('5432/tcp')) return 5432
  if (ports.has('3306/tcp')) return 3306
  return null
}

function typeOf(c: Container): DbType | null {
  const port = dbPortOf(c)
  if (!port) return null
  if (port === 5432) return 'postgres'
  return imageName(c).includes('mariadb') ? 'mariadb' : 'mysql'
}

/** Compose services of a database image; DDEV's own containers are DDEV projects already. */
function isComposeDb(c: Container): boolean {
  const l = labelsOf(c)
  return Boolean(l[PROJECT] && l[SERVICE] && !l['com.ddev.site-name'] && !l[PROJECT].startsWith('ddev-') && typeOf(c))
}

export function databasesOf(containers: Container[]): DbProject[] {
  const dbs = containers.filter(isComposeDb)
  const perProject = new Map<string, number>()
  for (const c of dbs) perProject.set(labelsOf(c)[PROJECT], (perProject.get(labelsOf(c)[PROJECT]) ?? 0) + 1)
  return dbs
    .map((c) => {
      const l = labelsOf(c)
      const project = l[PROJECT]
      const service = l[SERVICE]
      return {
        name: composeKey(project, service),
        label: (perProject.get(project) ?? 0) > 1 ? `${project} · ${service}` : project,
        status: c.State.Status,
        approot: l[WORKDIR] ?? '',
        source: 'compose' as const
      }
    })
    .sort((a, b) => a.label.localeCompare(b.label))
}

function envOf(c: Container): Map<string, string> {
  const env = new Map<string, string>()
  for (const line of c.Config.Env ?? []) {
    const i = line.indexOf('=')
    if (i > 0) env.set(line.slice(0, i), line.slice(i + 1))
  }
  return env
}

export function credentialsOf(c: Container): DbCredentials {
  const l = labelsOf(c)
  const what = `Docker Compose service "${l[SERVICE] ?? c.Name.replace(/^\//, '')}" of "${l[PROJECT] ?? '?'}"`
  const type = typeOf(c)
  if (!type) throw new Error(`${what} is not a MySQL, MariaDB or PostgreSQL database`)
  if (c.State.Status !== 'running') {
    throw new Error(`${what} is ${c.State.Status}; run: docker compose up -d`)
  }
  const internal = type === 'postgres' ? 5432 : 3306
  const binding = (c.NetworkSettings.Ports?.[`${internal}/tcp`] ?? []).find((b) => b.HostPort)
  if (!binding) {
    throw new Error(`${what} does not publish port ${internal}. Publish it (ports: ["${internal}"] in the compose file) or add a connection in the Connections tab.`)
  }
  const host = ['', '0.0.0.0', '::', '[::]'].includes(binding.HostIp) ? '127.0.0.1' : binding.HostIp
  const env = envOf(c)
  const pick = (...names: string[]) => names.map((n) => env.get(n)).find((v) => v !== undefined && v !== '')
  const fromFile = [...env.keys()].find((k) => k.endsWith('_PASSWORD_FILE'))

  let user: string
  let password: string | undefined
  let database: string | undefined
  if (type === 'postgres') {
    user = pick('POSTGRES_USER', 'POSTGRESQL_USERNAME') ?? 'postgres'
    password = pick('POSTGRES_PASSWORD', 'POSTGRESQL_PASSWORD')
    database = pick('POSTGRES_DB', 'POSTGRESQL_DATABASE') ?? user
    if (password === undefined && env.get('POSTGRES_HOST_AUTH_METHOD') === 'trust') password = ''
  } else {
    const appUser = pick('MYSQL_USER', 'MARIADB_USER')
    const appPassword = pick('MYSQL_PASSWORD', 'MARIADB_PASSWORD')
    if (appUser && appPassword !== undefined) {
      user = appUser
      password = appPassword
    } else {
      user = 'root'
      password = pick('MYSQL_ROOT_PASSWORD', 'MARIADB_ROOT_PASSWORD')
      if (password === undefined && pick('MYSQL_ALLOW_EMPTY_PASSWORD', 'MARIADB_ALLOW_EMPTY_ROOT_PASSWORD')) password = ''
    }
    database = pick('MYSQL_DATABASE', 'MARIADB_DATABASE')
    if (!database) {
      throw new Error(`${what} sets no MYSQL_DATABASE / MARIADB_DATABASE. Set one, or add a connection in the Connections tab.`)
    }
  }
  if (password === undefined) {
    throw new Error(
      fromFile
        ? `${what} reads its password from a file (${fromFile}), which this plugin cannot see. Add a connection in the Connections tab.`
        : `${what} sets no password variable the plugin knows. Add a connection in the Connections tab.`
    )
  }
  return { type, host, port: Number(binding.HostPort), user, password, database }
}

// ---------- docker CLI ----------

function dockerDirs(): string[] {
  const home = process.env.HOME || homedir()
  return ['/opt/homebrew/bin', '/usr/local/bin', `${home}/.orbstack/bin`, `${home}/.docker/bin`, '/Applications/Docker.app/Contents/Resources/bin', '/usr/bin', '/bin']
}

function dockerBinary(): string | null {
  for (const dir of dockerDirs()) if (existsSync(`${dir}/docker`)) return `${dir}/docker`
  return null
}

function runDocker(bin: string, args: string[], timeoutMs = 15000): Promise<string> {
  // Orca starts workers with a minimal environment: docker needs HOME for its contexts
  const env = {
    ...process.env,
    HOME: process.env.HOME || homedir(),
    USER: process.env.USER || userInfo().username,
    PATH: [...dockerDirs(), process.env.PATH ?? ''].join(':')
  }
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args[0]} failed: ${String(stderr || error.message).trim()}`))
      else resolve(String(stdout))
    })
  })
}

async function inspect(bin: string, filters: string[]): Promise<Container[]> {
  const ids = (await runDocker(bin, ['ps', '-a', '-q', ...filters.flatMap((f) => ['--filter', f])])).split('\n').filter(Boolean)
  if (!ids.length) return []
  return JSON.parse(await runDocker(bin, ['inspect', ...ids])) as Container[]
}

/** Databases of compose projects; none when Docker is not installed. */
export async function listComposeDatabases(): Promise<DbProject[]> {
  const bin = dockerBinary()
  if (!bin) return []
  return databasesOf(await inspect(bin, [`label=${PROJECT}`]))
}

export async function describeCompose(key: string): Promise<DbCredentials> {
  const k = parseComposeKey(key)
  if (!k) throw new Error(`Not a Docker Compose source: ${key}`)
  const bin = dockerBinary()
  if (!bin) throw new Error('Docker is not installed (no docker command found)')
  const found = await inspect(bin, [`label=${PROJECT}=${k.project}`, `label=${SERVICE}=${k.service}`])
  // Several replicas: the running one with a published port first
  const c = found.sort((a, b) => Number(b.State.Status === 'running') - Number(a.State.Status === 'running'))[0]
  if (!c) throw new Error(`Docker Compose service "${k.service}" of "${k.project}" no longer exists`)
  return credentialsOf(c)
}
