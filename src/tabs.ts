// Editor tabs. Orca opens files, so each tab is a small pointer file in the workspace's .db-tools/
// folder (which ignores itself in git); the file is named for the title the tab should have.
import { createHmac, randomBytes } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { lstat, mkdir, open, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { TabSpec } from './protocol'

export type Workspace = { id: string; path: string; name: string; project: string | null }

const POINTER_DIR = '.db-tools'
const EXT: Record<TabSpec['kind'], string> = {
  home: '.dbtool', table: '.dbtable', console: '.dbconsole', object: '.dbddl', design: '.dbdesign',
  diagram: '.dbdiagram', compare: '.dbtool', search: '.dbtool', sessions: '.dbtool', import: '.dbtool'
}

export async function focusedWorkspace(orca: OrcaWorkerApi): Promise<Workspace | null> {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx) return null
  const { workspaces } = await orca.host.call('workspace.list', {})
  const branch = (b: string | null) => (b ?? '').replace(/^refs\/heads\//, '')
  const named = workspaces.filter((w) => w.name === ctx.displayName)
  const w = workspaces.find((x) => ctx.workspaceId && x.id === ctx.workspaceId)
    ?? named.find((x) => branch(x.branch) === branch(ctx.branch)) ?? named[0]
  return w ? { id: w.id, path: w.path, name: w.name, project: w.project ?? null } : null
}

const safe = (s: string) => s.replace(/[^\p{L}\p{N}_.-]+/gu, '_').replace(/^\.+/, '_').slice(0, 80) || '_'
/** A file name as close to the title as file systems allow. */
const fileTitle = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '_').trim().slice(0, 120) || '_'

function titleOf(spec: TabSpec, label: string): string {
  switch (spec.kind) {
    case 'home': return 'Database'
    case 'table': case 'object': return ['public', ''].includes(spec.schema) ? spec.name : `${spec.schema}.${spec.name}`
    case 'design': return spec.name ? `${spec.name} (edit)` : `new table (${spec.schema})`
    case 'console': return `console ${label}`
    case 'diagram': return spec.table ? `${spec.table}` : spec.schema
    case 'compare': return 'compare structure'
    case 'search': return `search ${spec.schema}`
    case 'sessions': return `sessions ${label}`
    case 'import': return `import ${spec.table ?? spec.schema}`
  }
}

/** What makes two requests the same tab; everything else only changes what the tab shows. */
const folderOf = (spec: TabSpec) => ('conn' in spec ? safe(spec.conn) : 'general') + (spec.kind === 'object' ? `/${safe(spec.objectKind)}` : '')

/**
 * Creates `parts` below `root` one by one. A repository can bring a link named like our folder; following
 * it would write outside the workspace.
 */
async function ownFolder(root: string, parts: string[]): Promise<string> {
  let at = root
  for (const p of parts) {
    at = path.join(at, p)
    await mkdir(at, { mode: 0o700 }).catch((e: { code?: string }) => { if (e.code !== 'EEXIST') throw e })
    if (!(await lstat(at)).isDirectory()) throw new Error(`${at} is a link or a file, so DB Tools will not write there. Remove it and try again.`)
  }
  return at
}

async function writeOwn(file: string, text: string): Promise<void> {
  const f = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600).catch((e: { code?: string }) => {
    throw e.code === 'ELOOP' ? new Error(`${file} is a link, so DB Tools will not write to it. Remove it and try again.`) : e
  })
  try { await f.writeFile(text) } finally { await f.close() }
}

export async function openTab(orca: OrcaWorkerApi, spec: TabSpec, label: string, newTab: boolean): Promise<void> {
  const ws = await focusedWorkspace(orca)
  if (!ws) throw new Error('Open a workspace in Orca first: the tab belongs to it')
  const dir = await ownFolder(ws.path, [POINTER_DIR])
  // Always ours: a repository could bring one that lets these files, with their filters, be committed
  const ignore = path.join(dir, '.gitignore')
  const rule = '# DB Tools plugin: open tabs, local only\n*\n'
  if (await readFile(ignore, 'utf8').catch(() => '') !== rule) await writeOwn(ignore, rule)
  const title = fileTitle(titleOf(spec, label))
  let rel = ''
  for (let n = 1; ; n++) {
    rel = path.join(folderOf(spec), `${title}${n > 1 ? `_${n - 1}` : ''}${EXT[spec.kind]}`)
    // Orca does not tell which tabs are open, so a new tab gets the first name never used
    if (!newTab || !existsSync(path.join(dir, rel))) break
  }
  const file = path.join(dir, rel)
  await ownFolder(dir, path.dirname(rel).split(path.sep))
  const tab = `${ws.path}/${POINTER_DIR}/${rel}`
  const secret = await secretOf(orca)
  const pointer = { ...spec, tab }
  // Asking again for a tab that is open with the same content must not look like a change to it. A request
  // that carries its own filter or SQL is always news, and so is one for a tab that moved on to another table
  const isRequest = (spec.kind === 'table' && spec.where !== undefined) || (spec.kind === 'console' && spec.sql !== undefined)
  const shows = (await stateOf(orca, tab)) as { spec?: TabSpec } | null
  const movedOn = Boolean(shows?.spec && identity(shows.spec) !== identity(spec))
  const current = await readFile(file, 'utf8').then((x) => JSON.parse(x) as Record<string, unknown>).catch(() => null)
  const same = current && current.token === sign(secret, without(current)) && JSON.stringify({ ...without(current), at: 0 }) === JSON.stringify({ ...pointer, at: 0 })
  if (!same || isRequest || movedOn) {
    const full = { ...pointer, at: Date.now() }
    await writeOwn(file, `${JSON.stringify({ ...full, token: sign(secret, full) }, null, 2)}\n`)
  }
  await orca.host.call('editor.open', { workspaceId: ws.id, path: path.relative(ws.path, file) })
}

// ---------- which files are ours ----------

const sign = (secret: string, v: unknown) => createHmac('sha256', secret).update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')
const without = ({ token: _, ...rest }: Record<string, unknown>) => rest
const identity = (s: TabSpec) => JSON.stringify([s.kind, 'conn' in s ? s.conn : null, 'schema' in s ? s.schema : null, 'name' in s ? s.name : null])
const adoptedKey = (secret: string, text: string) => `adopted:${sign(secret, `file:${text}`)}`

/** Signs our files, so that one that came with a repository, or was changed there, is told apart. */
let secretNow: Promise<string> | null = null
function secretOf(orca: OrcaWorkerApi): Promise<string> {
  return (secretNow ??= (async () => {
    const stored = async () => (await orca.secrets.get('tabsecret').catch(() => null)) ?? (await orca.storage.get('tabsecret'))
    const v = await stored()
    if (typeof v === 'string' && v.length === 64) return v
    const made = randomBytes(32).toString('hex')
    // A computer without a key store still needs its tabs; there the plugin's own folder has to do
    await orca.secrets.set('tabsecret', made).catch(() => orca.storage.set('tabsecret', made))
    return made
  })())
}

// ---------- what a tab shows, kept while Orca reloads its page ----------

const memory = new Map<string, unknown>()
/** Orca refuses values above 64 KB; longer ones (a big SQL text) are kept in pieces. */
const PIECE = 20_000
const MAX_PIECES = 50
const key = (tab: string) => `tab:${tab}`

async function stateOf(orca: OrcaWorkerApi, tab: string): Promise<unknown> {
  if (memory.has(tab)) return memory.get(tab)
  const v = (await orca.storage.get(key(tab))) as { pieces?: number; text?: string } | null
  if (!v?.pieces) return v
  let text = v.text ?? ''
  for (let i = 1; i < v.pieces; i++) text += ((await orca.storage.get(`${key(tab)}#${i}`)) as { text?: string } | null)?.text ?? ''
  try { return JSON.parse(text) } catch { return null }
}

/** `state.cache` (rows on screen) stays in memory only; the rest also survives a restart. */
export async function saveTab(orca: OrcaWorkerApi, tab: string, pass: string, state: unknown): Promise<void> {
  if (pass !== sign(await secretOf(orca), `pass:${tab}`)) throw new Error('This tab may not save here')
  memory.delete(tab)
  memory.set(tab, state)
  if (memory.size > 60) memory.delete(memory.keys().next().value as string)
  const { cache: _, ...stored } = (state ?? {}) as Record<string, unknown>
  const savedAt = Date.now()
  const text = JSON.stringify(stored)
  const pieces = Math.ceil(text.length / PIECE)
  if (pieces > MAX_PIECES) return
  for (let i = 1; i < pieces; i++) await orca.storage.set(`${key(tab)}#${i}`, { savedAt, text: text.slice(i * PIECE, (i + 1) * PIECE) })
  await orca.storage.set(key(tab), { savedAt, pieces, text: text.slice(0, PIECE) })
}

export async function loadTab(orca: OrcaWorkerApi, text: string): Promise<{ tab: string; pass: string; state: unknown } | null> {
  const secret = await secretOf(orca)
  let tab: string | null = null
  try {
    const p = JSON.parse(text) as Record<string, unknown>
    if (typeof p.tab === 'string' && p.token === sign(secret, without(p))) tab = p.tab
  } catch { /* not ours */ }
  if (!tab && await orca.storage.get(adoptedKey(secret, text))) tab = adoptedKey(secret, text)
  if (!tab) return null
  return { tab, pass: sign(secret, `pass:${tab}`), state: await stateOf(orca, tab) }
}

/** The person agreed to open exactly this file; any change to it asks again. */
export async function adoptTab(orca: OrcaWorkerApi, text: string): Promise<void> {
  await orca.storage.set(adoptedKey(await secretOf(orca), text), { savedAt: Date.now() })
}

/** Forgets tabs nobody opened for a month. */
export async function pruneTabs(orca: OrcaWorkerApi): Promise<void> {
  for (const k of await orca.storage.keys()) {
    if (!k.startsWith('tab:') && !k.startsWith('adopted:')) continue
    const v = (await orca.storage.get(k)) as { savedAt?: number } | null
    if (!v?.savedAt || Date.now() - v.savedAt > 30 * 86400_000) await orca.storage.delete(k)
  }
}
