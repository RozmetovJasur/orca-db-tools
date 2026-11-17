// Worker: owns the database connections. Bundled with its drivers into dist/worker.mjs (npm run build).
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { randomUUID } from 'node:crypto'
import { createDriver, type Cell, type Driver } from './db'
import { describeCompose, isComposeKey, listComposeDatabases, parseComposeKey } from './compose'
import { describeProject, listProjects, type DbCredentials, type DbProject } from './ddev'
import {
  assertReadOnlySql, isProfileKey, openTunnel, PROFILE_PREFIX, profileKey, validateProfile,
  type Profile, type ProfileSummary
} from './profiles'

/** Cells longer than this are cut for display (answers are capped at 1 MiB); edits fetch the full value. */
const MAX_CELL = 1000

function clip(rows: Cell[][]): { rows: Cell[][]; clipped: Array<[number, number]> } {
  const clipped: Array<[number, number]> = []
  const out = rows.map((row, r) =>
    row.map((v, c) => {
      if (typeof v === 'string' && v.length > MAX_CELL) {
        clipped.push([r, c])
        return v.slice(0, MAX_CELL)
      }
      return v
    })
  )
  return { rows: out, clipped }
}

let host: OrcaWorkerApi

// ---------- connection profiles ----------

const PROFILES_KEY = 'profiles'
const passwordKey = (id: string) => `password:${id}`

async function loadProfiles(): Promise<Profile[]> {
  const v = await host.storage.get(PROFILES_KEY)
  return Array.isArray(v) ? (v as unknown as Profile[]) : []
}

async function profileFor(key: string): Promise<Profile> {
  const id = key.slice(PROFILE_PREFIX.length)
  const p = (await loadProfiles()).find((x) => x.id === id)
  if (!p) throw new Error(`Connection ${key} no longer exists; choose another one`)
  return p
}

async function summaries(): Promise<ProfileSummary[]> {
  const list = await loadProfiles()
  return Promise.all(list.map(async (p) => ({ ...p, hasPassword: Boolean(await host.secrets.get(passwordKey(p.id))) })))
}

/** A driver for a profile; its SSH tunnel (if any) closes with it. */
async function profileDriver(p: Profile, password: string): Promise<Driver> {
  const creds: DbCredentials = { type: p.type, host: p.host, port: p.port, user: p.user, password, database: p.database, readOnly: p.readOnly, ssl: p.ssl ?? 'off' }
  if (!p.ssh) return createDriver(creds)
  const tunnel = await openTunnel(p.ssh, p.host, p.port)
  const d = createDriver({ ...creds, host: '127.0.0.1', port: tunnel.port })
  const close = d.close.bind(d)
  d.close = async () => {
    try { await close() } finally { tunnel.close() }
  }
  return d
}

async function isReadOnly(source: string): Promise<boolean> {
  return isProfileKey(source) ? (await profileFor(source)).readOnly : false
}

// ---------- detected databases: DDEV projects and Docker Compose services ----------

/** Every detected database; one tool missing or failing does not hide the other's. */
async function listSources(): Promise<DbProject[]> {
  const results = await Promise.allSettled([listProjects(), listComposeDatabases()])
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []))
  for (const e of errors) host.log(`detection failed: ${e instanceof Error ? e.message : String(e)}`)
  if (errors.length === results.length) throw errors[0]
  return results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
}

const describeSource = (key: string): Promise<DbCredentials> => (isComposeKey(key) ? describeCompose(key) : describeProject(key))

/** What a header or tab title calls a detected source. */
function sourceLabel(key: string): string {
  const k = parseComposeKey(key)
  return k ? `${k.project} · ${k.service}` : key
}

// ---------- drivers ----------

const drivers = new Map<string, Promise<Driver>>()

const SCHEMA_TTL_MS = 5 * 60 * 1000
const schemaCache = new Map<string, { at: number; data: Record<string, string[]> }>()

/** `project` is a DDEV project name, a compose key ("compose:<project>/<service>") or a profile key ("@<id>"). */
function driverFor(project: string): Promise<Driver> {
  let d = drivers.get(project)
  if (!d) {
    d = isProfileKey(project)
      ? profileFor(project).then(async (p) => profileDriver(p, (await host.secrets.get(passwordKey(p.id))) ?? ''))
      : describeSource(project).then(createDriver)
    // A failed lookup (project stopped) must not stick
    d.catch(() => drivers.delete(project))
    drivers.set(project, d)
  }
  return d
}

async function dropDriver(project: string): Promise<void> {
  schemaCache.delete(project)
  const d = drivers.get(project)
  drivers.delete(project)
  if (d) await d.then((x) => x.close()).catch(() => undefined)
}

// Connection-level failures usually mean ddev or compose restarted on a new port: reconnect once.
function isConnectionError(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? ''
  return ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', '57P01'].includes(code)
}

async function withDriver<T>(project: string, fn: (d: Driver) => Promise<T>): Promise<T> {
  try {
    return await fn(await driverFor(project))
  } catch (e) {
    if (!isConnectionError(e)) throw e
    await dropDriver(project)
    return fn(await driverFor(project))
  }
}

type Workspace = { id: string; path: string; project?: string | null }

const ORCA_CLI = ['/Applications/Orca.app/Contents/Resources/bin/orca', '/usr/local/bin/orca', '/opt/homebrew/bin/orca']
let terminalCache: { at: number; paths: Map<string, string> } | null = null

/** Terminal handle -> workspace path, from the orca CLI (the plugin API gives only handles). */
async function terminalPaths(): Promise<Map<string, string>> {
  if (terminalCache && Date.now() - terminalCache.at < 3000) return terminalCache.paths
  const cli = ORCA_CLI.find((p) => existsSync(p))
  if (!cli) return new Map()
  const out = await new Promise<string>((resolve) => {
    execFile(cli, ['terminal', 'list', '--json'], { timeout: 5000, env: { ...process.env, HOME: process.env.HOME || homedir() } },
      (err, stdout) => resolve(err ? '' : String(stdout)))
  })
  const paths = new Map<string, string>()
  try {
    for (const t of JSON.parse(out).result?.terminals ?? []) if (t.handle && t.worktreePath) paths.set(t.handle, t.worktreePath)
  } catch {
    // CLI unavailable or output changed: fall back to the name match
  }
  terminalCache = { at: Date.now(), paths }
  return paths
}

/**
 * Workspaces that may be the focused one. Orca only reports its name, branch and terminal handles:
 * several projects' "main" workspaces on branch main share the first two, so the terminals' paths
 * (from the orca CLI) pick the right one; with no terminal open several may remain.
 */
async function focusedCandidates(orca: OrcaWorkerApi): Promise<Workspace[]> {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx) return []
  const { workspaces } = await orca.host.call('workspace.list', {})
  const branch = (b: string | null) => (b ?? '').replace(/^refs\/heads\//, '')
  const exact = workspaces.filter((w) => w.name === ctx.displayName && branch(w.branch) === branch(ctx.branch))
  const candidates = exact.length ? exact : workspaces.filter((w) => w.name === ctx.displayName)
  if (candidates.length > 1 && ctx.terminals.length) {
    const paths = await terminalPaths()
    const own = new Set(ctx.terminals.map((t) => paths.get(t.id)).filter(Boolean))
    const byTerminal = candidates.filter((w) => own.has(w.path))
    if (byTerminal.length) return byTerminal
  }
  return candidates
}

async function focusedWorkspace(orca: OrcaWorkerApi): Promise<Workspace | null> {
  return (await focusedCandidates(orca))[0] ?? null
}

function projectOf(ws: Workspace, projects: { name: string; approot: string }[]): string | null {
  // Longest approot that contains the workspace path (worktrees live inside the project)
  const match = projects
    .filter((p) => ws.path === p.approot || ws.path.startsWith(p.approot + '/'))
    .sort((a, b) => b.approot.length - a.approot.length)[0]
  return match?.name ?? null
}

/**
 * The focused workspace's DDEV project and Orca project (whose connection profiles apply);
 * `ambiguous` lists DDEV projects when Orca's answer fits several workspaces.
 */
async function suggestedProject(
  orca: OrcaWorkerApi, projects: { name: string; approot: string }[]
): Promise<{ suggested: string | null; ambiguous: string[]; orcaProject: string | null }> {
  try {
    const candidates = await focusedCandidates(orca)
    const named = [...new Set(candidates.map((w) => projectOf(w, projects)))].filter((x): x is string => Boolean(x))
    const orcaProjects = [...new Set(candidates.map((w) => w.project ?? null))]
    const orcaProject = orcaProjects.length === 1 ? orcaProjects[0] : null
    if (named.length > 1) return { suggested: null, ambiguous: named, orcaProject }
    return { suggested: named[0] ?? null, ambiguous: [], orcaProject }
  } catch (e) {
    orca.log(`workspace lookup failed: ${String(e)}`)
    return { suggested: null, ambiguous: [], orcaProject: null }
  }
}

/** Folder of table pointer files in a workspace; its own .gitignore keeps it out of git. */
const POINTER_DIR = '.ork-db'

/**
 * Orca titles an editor tab with its file name and gives a plugin no other way to name it, so the
 * file is named for the tab: `DB.dbtab`, `DB · orders.dbtab`. Two DB tabs cannot share a folder, so
 * each lives in a folder of its own. `.ddevdb` / `.ddevtable` are the names of 0.4.4 and earlier,
 * still opened for tabs that were open then.
 */
const TAB_EXT = '.dbtab'
const DB_TAB = `DB${TAB_EXT}`

/** `relPath` is relative to the pointer folder and may name a subfolder. */
async function writePointer(ws: Workspace, relPath: string, content: string): Promise<string> {
  const dir = path.join(ws.path, POINTER_DIR)
  await mkdir(dir, { recursive: true })
  const ignore = path.join(dir, '.gitignore')
  if (!existsSync(ignore)) await writeFile(ignore, '# Ork DB plugin: table tabs, local only\n*\n')
  const file = path.join(dir, relPath)
  await mkdir(path.dirname(file), { recursive: true })
  // Rewriting an open file would look like an outside change to its tab
  const current = existsSync(file) ? await readFile(file, 'utf8').catch(() => '') : ''
  if (current !== content) await writeFile(file, content)
  return file
}

/** The project's own DB tab: `<base>/DB.dbtab`, the same file every time. */
const mainDbTab = (base: string): string => `${base}/${DB_TAB}`

/** A new DB tab: `<base>-2/DB.dbtab`, `<base>-3/DB.dbtab`…, the first folder with no tab yet. */
function unusedDbTab(ws: Workspace, base: string): string {
  for (let n = 2; ; n++) {
    const rel = `${base}-${n}/${DB_TAB}`
    if (!existsSync(path.join(ws.path, POINTER_DIR, rel))) return rel
  }
}

function safeName(s: string): string {
  return s.replace(/[^\w.-]+/g, '_')
}

/** A file name part a tab title shows as written; only what no file name may hold is replaced. */
function titlePart(s: string): string {
  return s.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || '_'
}

export default function activate(orca: OrcaWorkerApi): void {
  host = orca

  orca.panels.handle('projects.list', async () => {
    const projects = await listSources().catch((e: unknown) => {
      orca.log(`projects.list failed: ${e instanceof Error ? e.message : String(e)}`)
      throw e
    })
    return { projects, profiles: await summaries(), ...(await suggestedProject(orca, projects)) }
  })

  async function openInTab(fileName: (own: string | null, ws: Workspace) => string, pointer: Record<string, unknown>): Promise<void> {
    const ws = await focusedWorkspace(orca)
    if (!ws) throw new Error('No active workspace in Orca: open one to show the database in it.')
    const own = projectOf(ws, await listSources().catch(() => []))
    const name = fileName(own, ws)
    // `tab` names the tab for good: Orca reloads a tab's page when it comes back into view, and the
    // page keeps its state (open table, filters, pending edits) in storage under this id
    const tab = `${ws.path}/${POINTER_DIR}/${name}`
    const file = await writePointer(ws, name, `${JSON.stringify({ ...pointer, tab }, null, 2)}\n`)
    // Orca takes a path relative to the workspace
    await orca.host.call('editor.open', { workspaceId: ws.id, path: path.relative(ws.path, file) })
  }

  orca.panels.handle('table.open', async ({ project, schema, table, kind, estimatedRows, newTab }) => {
    // By default the table shows in the project's one DB tab; a separate tab only when asked for
    if (!newTab) {
      await openDatabaseTab({ project, table: { schema, name: table, kind, estimatedRows } })
      return { opened: true as const }
    }
    // Tables of the workspace's own project get short names; another project's are prefixed with
    // it, a connection profile's with its name
    const label = isProfileKey(project) ? (await profileFor(project)).name : sourceLabel(project)
    await openInTab((own) => {
      // `DB · orders`, `DB · sales.orders`, another project's: `DB · shop · orders`
      const name = [['public', 'db'].includes(schema) ? null : schema, table].filter(Boolean).join('.')
      const title = ['DB', own === project ? null : label, name].filter(Boolean).map((p) => titlePart(String(p))).join(' · ')
      return `${safeName(project)}/${title}${TAB_EXT}`
    }, { project, schema, table, kind, estimatedRows })
    return { opened: true as const }
  })

  // The project's connection tab: same file every time, so Orca shows the open tab again. A new tab
  // (Ctrl+Opt+D) gets the first file name not used yet: Orca does not tell a plugin which tabs are
  // open, so a name is never handed out twice, and an open tab is never taken over
  async function openDatabaseTab(show?: { project: string; table: Record<string, unknown> }, newTab = false): Promise<void> {
    const { suggested, orcaProject } = await suggestedProject(orca, await listSources().catch(() => []))
    // The tab follows changes of its file: naming a table makes the open tab show it. `at` makes
    // asking for the same table again a change too
    // `at` tells the tab this is a new request, not its own reload (it then restores its state)
    const pointer = show ? { kind: 'database', project: show.project, table: show.table, at: Date.now() } : { kind: 'database', project: null, at: Date.now() }
    const base = safeName(orcaProject ?? suggested ?? 'database')
    await openInTab((_own, ws) => (newTab ? unusedDbTab(ws, base) : mainDbTab(base)), pointer)
  }

  // Ctrl+Opt+D (Ctrl+Alt+D): a tab with the project's connections; with one, straight to its tables
  orca.commands.register('open', async () => {
    orca.log('command open')
    try {
      await openDatabaseTab(undefined, true)
    } catch (e) {
      orca.log(`command open failed: ${e instanceof Error ? e.message : String(e)}`)
      throw e
    }
  })

  // "Table list" (←) in a table tab
  orca.panels.handle('database.open', async () => {
    await openDatabaseTab()
    return { opened: true as const }
  })

  // Diagnostics: what Orca reports as the focused workspace
  orca.panels.handle('workspace.context', async () => ({
    context: await orca.host.call('workspace.readContext', {}),
    focused: await focusedWorkspace(orca)
  }))

  orca.panels.handle('db.info', async ({ project }) => {
    if (isProfileKey(project)) {
      const p = await profileFor(project)
      return { type: p.type, database: p.database, port: p.port, host: p.host, readOnly: p.readOnly, label: p.name, ssh: p.ssh?.host ?? null, color: p.color ?? null, production: Boolean(p.production) }
    }
    const c = await describeSource(project)
    return { type: c.type, database: c.database, port: c.port, host: c.host, readOnly: false, label: sourceLabel(project), ssh: null, color: null, production: false }
  })

  // Completion lists for every open tab: cached a few minutes, dropped on reconnect
  orca.panels.handle('db.schema', async ({ project }) => {
    const hit = schemaCache.get(project)
    if (hit && Date.now() - hit.at < SCHEMA_TTL_MS) return hit.data
    const data = await withDriver(project, (d) => d.schemaMap())
    schemaCache.set(project, { at: Date.now(), data })
    return data
  })

  orca.panels.handle('db.structure', async ({ project, schema, table }) => withDriver(project, (d) => d.structure(schema, table)))

  // ---------- connection profiles ----------

  orca.panels.handle('profiles.list', async () => summaries())

  /** How Orca protects stored passwords on this machine (os-keyring, or unavailable). */
  orca.panels.handle('secrets.status', async () => {
    try {
      const { status } = await orca.host.call('secrets.protection', {})
      return { protection: status }
    } catch (e) {
      return { protection: 'unknown', error: e instanceof Error ? e.message : String(e) }
    }
  })

  orca.panels.handle('profiles.save', async ({ profile, password }) => {
    const v = validateProfile(profile)
    const list = await loadProfiles()
    const id = v.id && list.some((x) => x.id === v.id) ? v.id : randomUUID().slice(0, 8)
    const saved: Profile = { ...v, id }
    await orca.storage.set(PROFILES_KEY, [...list.filter((x) => x.id !== id), saved].sort((a, b) => a.name.localeCompare(b.name)) as never)
    // undefined keeps the stored password, '' removes it
    if (password !== undefined && password !== null) {
      if (password === '') await orca.secrets.delete(passwordKey(id))
      else await orca.secrets.set(passwordKey(id), password)
    }
    await dropDriver(profileKey(id))
    return { id }
  })

  orca.panels.handle('profiles.delete', async ({ id }) => {
    await orca.storage.set(PROFILES_KEY, (await loadProfiles()).filter((x) => x.id !== id) as never)
    await orca.secrets.delete(passwordKey(id))
    await dropDriver(profileKey(id))
    return { ok: true as const }
  })

  /** Connects once with the form's values, without saving them. */
  orca.panels.handle('profiles.test', async ({ profile, password }) => {
    const v = validateProfile(profile)
    const pw = password ?? (v.id ? (await orca.secrets.get(passwordKey(v.id))) ?? '' : '')
    const started = Date.now()
    const d = await profileDriver({ ...v, id: v.id ?? 'test' }, pw)
    try {
      const r = await d.run(v.type === 'postgres' ? 'SELECT version()' : 'SELECT VERSION()')
      const version = r.kind === 'rows' ? String(r.rows[0]?.[0] ?? '') : ''
      return { ms: Date.now() - started, version: version.split(' on ')[0].slice(0, 120) }
    } finally {
      await d.close().catch(() => undefined)
    }
  })

  orca.panels.handle('db.tables', async ({ project }) => withDriver(project, (d) => d.tables()))

  orca.panels.handle('db.columns', async ({ project, schema, table }) => withDriver(project, (d) => d.columns(schema, table)))

  orca.panels.handle('db.rows', async (input) =>
    withDriver(input.project, async (d) => {
      const started = Date.now()
      const columns = await d.columns(input.schema, input.table)
      const r = await d.rows({ ...input, columns })
      return { columns, ...clip(r.rows), total: r.total, ms: Date.now() - started }
    })
  )

  orca.panels.handle('db.apply', async ({ project, schema, table, changes }) => {
    if (await isReadOnly(project)) throw new Error('Read-only connection: changes are blocked')
    const r = await withDriver(project, (d) => d.apply(schema, table, changes))
    orca.log(`${project}: ${schema}.${table} updated=${r.updated} deleted=${r.deleted} inserted=${r.inserted}`)
    return r
  })

  orca.panels.handle('db.run', async ({ project, sql }) =>
    withDriver(project, async (d) => {
      if (await isReadOnly(project)) assertReadOnlySql(sql)
      const r = await d.run(sql)
      return r.kind === 'rows' ? { ...r, ...clip(r.rows) } : r
    })
  )

  orca.panels.handle('db.cell', async ({ project, schema, table, column, pk }) =>
    withDriver(project, async (d) => ({ value: await d.cell(schema, table, column, pk) }))
  )

  orca.panels.handle('db.reconnect', async ({ project }) => {
    await dropDriver(project)
    return { ok: true as const }
  })
}

export async function deactivate(): Promise<void> {
  await Promise.all([...drivers.keys()].map(dropDriver))
}
