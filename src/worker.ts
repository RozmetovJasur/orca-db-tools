// Worker: owns the database connections and answers the UI. Bundled into dist/worker.mjs.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { kill, sessions } from './admin'
import { compareSchemas } from './compare'
import { describeCompose, isComposeKey, listComposeDatabases, parseComposeKey } from './compose'
import { CommitUnknown, createDb, type Db } from './conn'
import { closeConsole, closeConsolesOf, consoleState, endTransaction, openTransactions, explain, resultRows, runConsole, shutdownConsoles } from './console'
import { actionPlan, executePlan, objectDdl } from './ddl'
import { describeProject, listProjects, type DbCredentials, type DbProject } from './ddev'
import { designOf, designPlan } from './design'
import { discardExports, keepExport, readExportChunk, runExport } from './export'
import { addChunk, discardUploads, previewImport, runImport, runScript } from './import'
import { completion, databases, graph, listObjects, schemas, tableStructure } from './introspect'
import { cancelAllJobs, cancelJob, startJob, waitJob } from './jobs'
import { isProfileKey, openTunnel, PROFILE_PREFIX, profileKey, validateProfile, type Profile, type ProfileSummary } from './profiles'
import type { Cell, TableStructure } from './protocol'
import { assertReading } from './readonly'
import { applyChanges, countRows, previewChanges, readCell, readRows } from './rows'
import { searchData } from './search'
import { splitStatements } from './sqltext'
import { adoptTab, focusedWorkspace, loadTab, openTab, pruneTabs, saveTab } from './tabs'

/** Cells longer than this are cut for display; editing and the value viewer fetch the full value. */
const MAX_CELL = 1000
/** Orca takes answers up to 1 MiB; stay well below. */
const MAX_ANSWER = 800_000

/** Cuts long cells, and the page itself when it would not fit in one answer. */
function clip(rows: Cell[][]): { rows: Cell[][]; clipped: Array<[number, number]>; cut: boolean } {
  const clipped: Array<[number, number]> = []
  const out: Cell[][] = []
  let size = 0
  for (const [r, row] of rows.entries()) {
    const cut = row.map((v, c) => {
      if (v === null || v.length <= MAX_CELL) return v
      clipped.push([r, c])
      return v.slice(0, MAX_CELL)
    })
    size += Buffer.byteLength(JSON.stringify(cut))
    if (size > MAX_ANSWER && out.length) break
    out.push(cut)
  }
  return { rows: out, clipped: clipped.filter(([r]) => r < out.length), cut: out.length < rows.length }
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
  if (!p) throw new Error('This connection no longer exists; choose another one')
  return p
}

async function summaries(): Promise<ProfileSummary[]> {
  const list = await loadProfiles()
  return Promise.all(list.map(async (p) => ({ ...p, hasPassword: Boolean(await host.secrets.get(passwordKey(p.id))) })))
}

/** Opens a profile's database; its SSH tunnel (if any) closes with it. */
async function openProfile(p: Profile, password: string, database: string): Promise<Db> {
  const creds: DbCredentials = { type: p.type, host: p.host, port: p.port, user: p.user, password, database, readOnly: p.readOnly, ssl: p.ssl ?? 'off' }
  if (!p.ssh) return createDb(creds)
  const tunnel = await openTunnel(p.ssh, p.host, p.port)
  const db = createDb({ ...creds, host: '127.0.0.1', port: tunnel.port, ...(tunnel.socketDir ? { socketDir: tunnel.socketDir } : {}) })
  const close = db.close.bind(db)
  db.close = async () => {
    try { await close() } finally { tunnel.close() }
  }
  return db
}

// ---------- detected databases: DDEV projects and Docker Compose services ----------

/** Every detected database; one tool missing or failing does not hide the other's. */
async function listSources(): Promise<DbProject[]> {
  const found = await Promise.allSettled([listProjects(), listComposeDatabases()])
  return found.flatMap((r) => {
    if (r.status === 'fulfilled') return r.value
    host.log(`detection failed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`)
    return []
  })
}

const describeSource = (key: string): Promise<DbCredentials> => (isComposeKey(key) ? describeCompose(key) : describeProject(key))

/** "source#database" -> its parts. */
function parts(conn: string): { source: string; database: string | null } {
  const i = conn.indexOf('#')
  return i < 0 ? { source: conn, database: null } : { source: conn.slice(0, i), database: conn.slice(i + 1) }
}

// ---------- open connections ----------

const open = new Map<string, Promise<Db>>()
const structures = new Map<string, { at: number; data: TableStructure }>()
const STRUCTURE_TTL_MS = 60_000

function dbFor(conn: string): Promise<Db> {
  let d = open.get(conn)
  if (!d) {
    const { source, database } = parts(conn)
    d = isProfileKey(source)
      ? profileFor(source).then(async (p) => openProfile(p, (await host.secrets.get(passwordKey(p.id))) ?? '', database ?? p.database))
      : describeSource(source).then((c) => createDb({ ...c, database: database ?? c.database }))
    // A failed lookup (project stopped) must not stick
    d.catch(() => open.delete(conn))
    open.set(conn, d)
  }
  return d
}

function forget(conn: string): void {
  for (const k of structures.keys()) if (k.startsWith(`${conn}\u0000`)) structures.delete(k)
}

/** Consoles have sessions of their own: they end only when the person asks for it, not when a pooled connection was lost. */
async function disconnect(conn: string, consoles = true): Promise<void> {
  forget(conn)
  const d = open.get(conn)
  open.delete(conn)
  if (consoles) await closeConsolesOf((c) => c === conn)
  if (d) await d.then((x) => x.close()).catch(() => undefined)
}

/** Every open database of a source. */
const disconnectSource = (source: string) => Promise.all([...open.keys()].filter((c) => parts(c).source === source).map((c) => disconnect(c)))

/** The statement never reached the server, so trying again cannot run it twice. */
const isUnreachable = (e: unknown) => ['ECONNREFUSED', 'EHOSTUNREACH', 'ENOTFOUND'].includes((e as { code?: string })?.code ?? '')
const isLost = (e: unknown) => isUnreachable(e) || ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', '57P01'].includes((e as { code?: string })?.code ?? '') || /Connection terminated|Can't add new command when connection is in closed state/.test((e as Error)?.message ?? '')

/** Reads, and retries once when the database came back on another port (ddev or compose restart). */
async function reading<T>(conn: string, fn: (db: Db) => Promise<T>): Promise<T> {
  try {
    return await fn(await dbFor(conn))
  } catch (e) {
    if (!isLost(e)) throw e
    await disconnect(conn, false)
    return fn(await dbFor(conn))
  }
}

/** Writes: retried only when the server was never reached. */
async function writing<T>(conn: string, fn: (db: Db) => Promise<T>): Promise<T> {
  try {
    return await fn(await dbFor(conn))
  } catch (e) {
    if (isLost(e) || e instanceof CommitUnknown) await disconnect(conn, false)
    if (!isUnreachable(e)) throw e
    return fn(await dbFor(conn))
  }
}

async function structureOf(conn: string, db: Db, schema: string, table: string, fresh = false): Promise<TableStructure> {
  const key = [conn, schema, table].join('\u0000')
  const hit = structures.get(key)
  if (!fresh && hit && Date.now() - hit.at < STRUCTURE_TTL_MS) return hit.data
  const data = await tableStructure(db, schema, table)
  structures.set(key, { at: Date.now(), data })
  return data
}

async function label(conn: string): Promise<string> {
  const { source, database } = parts(conn)
  const k = parseComposeKey(source)
  const name = isProfileKey(source) ? (await profileFor(source)).name : k ? k.project : source
  return database ? `${name} ${database}` : name
}

export default function activate(orca: OrcaWorkerApi): void {
  host = orca
  const handle: typeof orca.panels.handle = orca.panels.handle.bind(orca.panels)
  pruneTabs(orca).catch(() => undefined)

  // ---------- connections ----------

  handle('sources.list', async () => {
    const [projects, profiles, ws] = await Promise.all([listSources(), summaries(), focusedWorkspace(orca).catch(() => null)])
    // Longest project folder that contains the workspace (worktrees live inside the project)
    const own = ws && projects.filter((p) => p.approot && (ws.path === p.approot || ws.path.startsWith(p.approot + '/') || p.approot.startsWith(ws.path + '/')))
      .sort((a, b) => b.approot.length - a.approot.length)[0]
    return { projects, profiles, suggested: own ? own.name : null, orcaProject: ws?.project ?? null, workspace: ws?.path ?? null }
  })

  handle('conn.info', async ({ conn }) => {
    const { source, database } = parts(conn)
    const [db, list] = await reading(conn, async (d) => [d, await schemas(d)] as const)
    const version = (await db.query('SELECT version()')).rows[0][0] ?? ''
    const defaultSchema = list.find((s) => s.isDefault)?.name ?? list.find((s) => !s.system)?.name ?? ''
    const common = { conn, database: db.database, defaultSchema, version: version.split(' on ')[0], label: await label(conn) }
    if (isProfileKey(source)) {
      const p = await profileFor(source)
      return { ...common, type: p.type, host: p.host, port: p.port, user: p.user, readOnly: p.readOnly, ssh: p.ssh?.host ?? null, color: p.color ?? null, production: Boolean(p.production) }
    }
    const c = await describeSource(source)
    return { ...common, database: database ?? c.database, type: c.type, host: c.host, port: c.port, user: c.user, readOnly: false, ssh: null, color: null, production: false }
  })

  handle('conn.reconnect', async ({ conn, force }) => {
    const { source } = parts(conn)
    const n = openTransactions((c) => parts(c).source === source)
    if (n && !force) return { done: false, openTransactions: n }
    await disconnectSource(source)
    return { done: true, openTransactions: n }
  })

  handle('secrets.status', async () => {
    const r = await orca.host.call('secrets.protection', {}).catch(() => ({ status: 'unknown' }))
    return { protection: r.status }
  })

  /** A saved password goes only where it went before: another address needs it typed again. */
  async function assertSameServer(v: ReturnType<typeof validateProfile>, password: string | null | undefined): Promise<void> {
    const old = (await loadProfiles()).find((x) => x.id === v.id)
    if (!old || (password !== undefined && password !== null) || !(await orca.secrets.get(passwordKey(old.id)))) return
    const where = (p: Omit<Profile, 'id'>) => JSON.stringify([p.type, p.host, p.port, p.user, p.ssl !== 'off', p.ssh?.host ?? null, p.ssh?.port ?? null, p.ssh?.user ?? null])
    if (where(old) !== where(v)) throw new Error('The server, user or encryption changed: type the password again')
  }

  handle('profiles.save', async ({ profile, password }) => {
    const v = validateProfile(profile)
    await assertSameServer(v, password)
    const list = await loadProfiles()
    const id = v.id && list.some((x) => x.id === v.id) ? v.id : randomUUID().slice(0, 8)
    // Before the profile: where passwords cannot be stored, nothing is half saved
    if (password !== undefined && password !== null) {
      if (password === '') await orca.secrets.delete(passwordKey(id))
      else await orca.secrets.set(passwordKey(id), password)
    }
    await orca.storage.set(PROFILES_KEY, [...list.filter((x) => x.id !== id), { ...v, id }].sort((a, b) => a.name.localeCompare(b.name)) as never)
    await disconnectSource(profileKey(id))
    return { id }
  })

  handle('profiles.delete', async ({ id }) => {
    await orca.storage.set(PROFILES_KEY, (await loadProfiles()).filter((x) => x.id !== id) as never)
    await orca.secrets.delete(passwordKey(id))
    await disconnectSource(profileKey(id))
    return { ok: true as const }
  })

  /** Connects once with the form's values, without saving them. */
  handle('profiles.test', async ({ profile, password }) => {
    const v = validateProfile(profile)
    await assertSameServer(v, password)
    const pw = password ?? (v.id ? (await orca.secrets.get(passwordKey(v.id))) ?? '' : '')
    const started = Date.now()
    const db = await openProfile({ ...v, id: v.id ?? 'test' }, pw, v.database)
    try {
      const version = (await db.query('SELECT version()')).rows[0][0] ?? ''
      return { ms: Date.now() - started, version: `${v.type === 'postgres' ? '' : 'MySQL '}${version.split(' on ')[0]}`.slice(0, 120) }
    } finally {
      await db.close().catch(() => undefined)
    }
  })

  // ---------- structure and DDL ----------

  handle('meta.databases', ({ conn }) => reading(conn, databases))
  handle('meta.schemas', ({ conn }) => reading(conn, schemas))
  handle('meta.objects', ({ conn, schema }) => reading(conn, (db) => listObjects(db, schema)))
  handle('meta.table', ({ conn, schema, table }) => reading(conn, (db) => structureOf(conn, db, schema, table, true)))
  handle('meta.completion', ({ conn }) => reading(conn, completion))
  handle('meta.graph', ({ conn, schema }) => reading(conn, (db) => graph(db, schema)))

  handle('ddl.object', ({ conn, ...o }) => reading(conn, async (db) => ({ sql: await objectDdl(db, o) })))
  handle('ddl.design', ({ conn, schema, original, base, design }) => reading(conn, async (db) => {
    const now = original ? await structureOf(conn, db, schema, original, true) : null
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
    if (now && base && !same(JSON.parse(JSON.stringify(designOf(now))), base)) throw new Error('The table was changed elsewhere since you opened it here. Reload it, then make your changes again.')
    return designPlan(db.type, now, design, schema)
  }))
  handle('ddl.action', ({ conn, action }) => reading(conn, (db) => actionPlan(db, action)))
  handle('ddl.execute', async ({ conn, schema, statements }) => {
    try {
      return await writing(conn, (db) => executePlan(db, { schema, statements }))
    } finally {
      forget(conn)
    }
  })
  handle('compare.start', async ({ source, target }) => {
    const [a, b] = await Promise.all([dbFor(source.conn), dbFor(target.conn)])
    return { jobId: startJob((ctx) => compareSchemas(a, source.schema, b, target.schema, (done: number, total: number, message: string) => ctx.progress(done, total, message))) }
  })

  // ---------- data ----------

  handle('data.rows', ({ conn, ...r }) => reading(conn, async (db) => {
    const started = Date.now()
    const s = await structureOf(conn, db, r.schema, r.table)
    const a = await readRows(db, s, r).catch(async (e: { code?: string }) => {
      // The table changed since its structure was read (42703, ER_BAD_FIELD_ERROR)
      if (e.code !== '42703' && e.code !== 'ER_BAD_FIELD_ERROR') throw e
      const now = await structureOf(conn, db, r.schema, r.table, true)
      if (JSON.stringify(now.columns) === JSON.stringify(s.columns)) throw e
      return readRows(db, now, r)
    })
    const columns = (structures.get([conn, r.schema, r.table].join('\u0000'))?.data ?? s).columns
    return { columns, keyColumns: a.keyColumns, ...clip(a.rows), total: a.total, ms: Date.now() - started, sql: a.sql }
  }))
  handle('data.count', ({ conn, ...r }) => reading(conn, async (db) => ({ total: await countRows(db, await structureOf(conn, db, r.schema, r.table), r) })))
  handle('data.cell', ({ conn, schema, table, column, key }) => reading(conn, async (db) => ({ value: await readCell(db, db.type, (await structureOf(conn, db, schema, table)).columns, schema, table, column, key) })))
  handle('data.preview', async ({ conn, schema, table, changes }) => {
    const db = await dbFor(conn)
    return { statements: previewChanges(db.type, (await structureOf(conn, db, schema, table)).columns, schema, table, changes) }
  })
  handle('data.apply', async ({ conn, schema, table, changes }) => {
    const r = await writing(conn, async (db) => applyChanges(db, (await structureOf(conn, db, schema, table)).columns, schema, table, changes))
    orca.log(`changes submitted: updated=${r.updated} deleted=${r.deleted} inserted=${r.inserted}`)
    return r
  })

  // ---------- console ----------

  handle('console.run', async (input) => {
    const db = await writing(input.conn, async (d) => d)
    return {
      jobId: startJob(async (ctx) => {
        try {
          return await runConsole(db, input, ctx)
        } finally {
          forget(input.conn)
        }
      })
    }
  })
  handle('console.explain', async (input) => {
    const db = await dbFor(input.conn)
    return { jobId: startJob((ctx) => explain(db, input, ctx)) }
  })
  handle('console.rows', async ({ resultId, offset, limit }) => {
    const { rows } = resultRows(resultId)
    return { ...clip(rows.slice(offset, offset + limit)), total: rows.length }
  })
  handle('console.cell', async ({ resultId, row, column }) => ({ value: resultRows(resultId).rows[row]?.[column] ?? null }))
  handle('console.transaction', ({ tab, action }) => endTransaction(tab, action))
  handle('console.state', async ({ tab }) => consoleState(tab))
  handle('console.close', async ({ tab }) => { await closeConsole(tab); return { ok: true as const } })

  // ---------- long-running work ----------

  handle('job.wait', ({ id, waitMs }) => waitJob(id, waitMs))
  handle('job.cancel', async ({ id }) => { cancelJob(id); return { ok: true as const } })
  handle('export.start', async ({ conn, source, options }) => {
    const db = await dbFor(conn)
    if (source.type === 'query' && db.readOnly) for (const s of splitStatements(source.sql, db.type)) assertReading(s.sql, db.type)
    return { jobId: startJob((ctx) => runExport(db, source, options, ctx, (schema, name) => objectDdl(db, { schema, name, kind: 'table', id: name }))) }
  })
  handle('export.chunk', ({ file, offset }) => readExportChunk(file, offset))
  handle('export.keep', ({ file, name }) => keepExport(file, name))
  handle('import.chunk', async ({ id, base64, first }) => addChunk(id, base64, first))
  handle('import.preview', ({ id, options }) => previewImport(id, options))
  handle('import.start', async ({ conn, id, options, target }) => {
    const db = await dbFor(conn)
    return { jobId: startJob((ctx) => runImport(db, id, options, target, ctx).finally(() => forget(conn))) }
  })
  handle('script.start', async ({ conn, id, schema }) => {
    const db = await dbFor(conn)
    return { jobId: startJob((ctx) => runScript(db, id, schema, ctx).finally(() => forget(conn))) }
  })
  handle('search.start', async ({ conn, ...q }) => {
    const db = await dbFor(conn)
    return { jobId: startJob((ctx) => searchData(db, q, ctx)) }
  })
  handle('admin.sessions', ({ conn }) => reading(conn, sessions))
  handle('admin.kill', async ({ conn, id, mode }) => { await kill(await dbFor(conn), id, mode); return { ok: true as const } })

  // ---------- tabs ----------

  handle('tab.open', async ({ spec, newTab }) => {
    await openTab(orca, spec, 'conn' in spec ? await label(spec.conn) : '', Boolean(newTab))
    return { opened: true as const }
  })
  handle('tab.save', async ({ tab, pass, state }) => { await saveTab(orca, tab, pass, state); return { ok: true as const } })
  handle('tab.load', ({ text }) => loadTab(orca, text))
  handle('tab.adopt', async ({ text }) => { await adoptTab(orca, text); return { ok: true as const } })

  // Ctrl+Alt+D: a console of the workspace's database, or the start page when it has none
  orca.commands.register('open', async () => {
    const [projects, profiles, ws] = await Promise.all([listSources(), loadProfiles(), focusedWorkspace(orca)])
    const running = projects.filter((p) => p.status === 'running' && p.approot && ws && (ws.path + '/').startsWith(p.approot + '/'))
      .sort((a, b) => b.approot.length - a.approot.length)[0]?.name
    const own = profiles.find((p) => p.scope && p.scope === ws?.project)
    const conn = running ?? (own ? profileKey(own.id) : null)
    await openTab(orca, conn ? { kind: 'console', conn } : { kind: 'home' }, conn ? await label(conn) : '', Boolean(conn))
  })
}

export async function deactivate(): Promise<void> {
  cancelAllJobs()
  await shutdownConsoles()
  await Promise.all([...open.keys()].map((c) => disconnect(c)))
  await Promise.allSettled([discardExports(), discardUploads()])
}
