// Ork DB panel. Plain JS (no build); talks to the worker through orca.plugin.request.
// sql-editor.js is CodeMirror, bundled from ui-src/ by `npm run build:ui`.
/* global orca */
import { createSqlEditor } from './sql-editor.js'

const PAGE_SIZES = [50, 100, 200]
const HISTORY_MAX = 50
const READONLY_TYPE = /(^|\s)(tiny|medium|long)?blob\b|\b(var)?binary\b/i

// The same page runs as the sidebar panel (projects, tables, SQL) and as a table's editor tab
const MODE = document.body.dataset.mode === 'table' ? 'table' : 'panel'
const $ = (sel, root = document) => root.querySelector(sel)
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const fmt = (n) => Number(n).toLocaleString()
// 1 row, 2 rows
const rowsWord = (n) => (n === 1 ? 'row' : 'rows')
const errText = (e) => (e && (e.message || e.code)) || String(e)

const state = {
  projectsLoading: true,
  projects: [],
  profiles: [], // connection profiles (worker summaries, no passwords)
  orcaProject: null, // Orca project of the focused workspace: its profiles are offered first
  suggested: null, // DDEV project of the focused workspace
  ambiguous: [], // DDEV projects when the focused workspace cannot be told apart
  expanded: new Set(), // tables whose structure is open in the list ("schema.name")
  structures: new Map(), // "schema.name" -> { loading, error, data }
  cursor: 0, // keyboard position in the table list
  conn: { form: null, testing: false, result: null, error: null, confirmDelete: false },
  project: null,
  info: null,
  tab: 'tables',
  view: 'tables', // tables | data | record
  tables: [],
  tablesError: null,
  tableFilter: '',
  data: null,
  record: null, // { kind: 'row' | 'insert', index }
  sel: null, // { r, c } selected cell (r: row key)
  editing: null,
  sql: { text: '', result: null, error: null, running: false, confirm: null, history: [] },
  notice: null,
  openError: null,
  // Why no project is shown when the focused workspace has none (null: nothing bound yet)
  unbound: null
}

// ---------- one panel state per DDEV project, following the focused Orca workspace ----------

const SESSION_KEYS = ['info', 'tab', 'view', 'tables', 'tablesError', 'tableFilter', 'data', 'record', 'sel', 'sql', 'notice', 'expanded', 'structures', 'cursor', 'schema']
const sessions = new Map()
let switchSeq = 0

function stashSession() {
  if (!state.project) return
  if (state.editing) finishEdit(true)
  const typed = Object.fromEntries(LIVE_FIELDS.map((id) => [id, $(`#${id}`)?.value]).filter(([, v]) => v !== undefined))
  if (typed.sqlText !== undefined) state.sql.text = typed.sqlText
  const snap = Object.fromEntries(SESSION_KEYS.map((k) => [k, state[k]]))
  snap.typed = typed
  sessions.set(state.project, snap)
}

// Shows `name` with the tables, open table, pending edits and SQL it had when last shown.
async function switchProject(name, unbound = null) {
  if (name === state.project && unbound === state.unbound) {
    // Nothing to show differently; only the source list may have changed. A full render here
    // would replace what the person is clicking or typing into
    renderHeader()
    return
  }
  state.unbound = unbound
  if (name === state.project) {
    render()
    return
  }
  stashSession()
  const snap = name ? sessions.get(name) : null
  if (!snap) {
    await selectProject(name)
    return
  }
  state.project = name
  for (const k of SESSION_KEYS) state[k] = snap[k]
  state.editing = null
  save('project', name)
  state.skipTyped = true
  render()
  for (const [id, value] of Object.entries(snap.typed)) {
    const el = $(`#${id}`)
    if (el) el.value = value
  }
}

function applyProjectsList(r) {
  state.projects = r.projects
  state.profiles = r.profiles ?? []
  state.suggested = r.suggested ?? null
  state.ambiguous = r.ambiguous ?? []
  state.orcaProject = r.orcaProject ?? null
  state.projectsLoading = false
}

const scopedProfiles = () => state.profiles.filter((p) => p.scope && p.scope === state.orcaProject)
const isRunning = (name) => state.projects.some((p) => p.name === name && p.status === 'running')
/** A detected source (DDEV project, compose service) by key, its name and its kind for labels. */
const detected = (name) => state.projects.find((p) => p.name === name)
const projectLabel = (name) => detected(name)?.label ?? name
const sourceKind = (p) => (p?.source === 'compose' ? 'Compose' : 'DDEV')
const startHint = (p) => (p?.source === 'compose' ? '<code>docker compose up -d</code>' : '<code>ddev start</code>')

/** The source for the focused workspace: its DDEV project or compose database, else its first connection profile. */
function workspaceSource() {
  if (state.suggested && isRunning(state.suggested)) return { name: state.suggested }
  if (state.ambiguous.length) {
    // Orca could not say which same-named workspace is focused: keep what is shown if it fits
    if (state.ambiguous.includes(state.project)) return { name: state.project }
    const running = state.ambiguous.find(isRunning)
    if (running) return { name: running }
  }
  const profile = scopedProfiles()[0]
  if (profile) return { name: `@${profile.id}` }
  const stopped = state.projects.find((p) => p.name === state.suggested)
  if (stopped) return { name: null, unbound: `${sourceKind(stopped)} project “${esc(stopped.label ?? stopped.name)}” is not running (${esc(stopped.status)}).<br/>Start it: ${startHint(stopped)}, or add a connection in the Connections tab.` }
  return null
}

let lastContextKey
async function onWorkspaceChanged(context) {
  // Also fires when terminals open or close. Same-named workspaces ("main" in several projects)
  // differ only by their terminals, so they are part of the key
  const key = context ? [context.displayName, context.branch, ...context.terminals.map((t) => t.id).sort()].join('\u0000') : ''
  if (key === lastContextKey) return
  lastContextKey = key
  const seq = ++switchSeq
  try {
    const r = await request('projects.list', undefined, 60000)
    if (seq !== switchSeq) return
    applyProjectsList(r)
    const pick = workspaceSource()
    if (pick?.name) await switchProject(pick.name)
    else if (pick?.unbound) await switchProject(null, pick.unbound)
    else if (context) await switchProject(null, `Workspace “${esc(context.displayName)}” has no database: it is not part of a DDEV or Docker Compose project and has no connections.<br/>Add a connection in the Connections tab or choose a source above.`)
    else renderHeader()
  } catch (e) {
    if (seq !== switchSeq) return
    state.tablesError = `Could not read DDEV / Docker Compose projects:\n${errText(e)}`
    render()
  }
}

// ---------- worker + storage ----------

function request(name, input, timeoutMs = 60000) {
  // Orca accepts plain JSON only: drop undefined fields instead of failing with "Invalid input"
  const json = input === undefined ? undefined : JSON.parse(JSON.stringify(input))
  return orca.plugin.request(name, json, { timeoutMs })
}

async function load(key, fallback) {
  try {
    const v = await orca.storage.get(key)
    return v ?? fallback
  } catch {
    return fallback
  }
}

function save(key, value) {
  orca.storage.set(key, value).catch(() => undefined)
}

// ---------- pending changes (PhpStorm-like: edit, then submit in one transaction) ----------

function emptyPending() {
  return { updates: new Map(), deletes: new Set(), inserts: [] }
}

function pendingCount() {
  const d = state.data
  if (!d) return 0
  let n = d.pending.deletes.size + d.pending.inserts.length
  for (const set of d.pending.updates.values()) n += Object.keys(set).length
  return n
}

function guardPending() {
  if (pendingCount() === 0) return true
  state.notice = 'You have pending changes: submit or revert them before changing the view.'
  render()
  return false
}

function pkColumns() {
  return state.data.columns.filter((c) => c.pk)
}

function pkOf(rowIndex) {
  const d = state.data
  const pk = {}
  d.columns.forEach((c, i) => {
    if (c.pk) pk[c.name] = d.rows[rowIndex][i]
  })
  return pk
}

function editable(col) {
  const d = state.data
  return d && d.kind === 'table' && !state.info?.readOnly && pkColumns().length > 0 && !READONLY_TYPE.test(col.type)
}

function currentValue(rowKey, ci) {
  const d = state.data
  const col = d.columns[ci]
  if (rowKey.startsWith('n')) {
    const ins = d.pending.inserts[Number(rowKey.slice(1))]
    return col.name in ins ? ins[col.name] : undefined
  }
  const r = Number(rowKey)
  const upd = d.pending.updates.get(r)
  if (upd && col.name in upd) return upd[col.name]
  return d.rows[r][ci]
}

function setValue(rowKey, ci, value) {
  const d = state.data
  const col = d.columns[ci]
  if (rowKey.startsWith('n')) {
    d.pending.inserts[Number(rowKey.slice(1))][col.name] = value
    return
  }
  const r = Number(rowKey)
  const original = d.rows[r][ci]
  const upd = d.pending.updates.get(r) ?? {}
  if (value === original && !d.clipped.has(`${r}:${ci}`)) delete upd[col.name]
  else upd[col.name] = value
  if (Object.keys(upd).length) d.pending.updates.set(r, upd)
  else d.pending.updates.delete(r)
}

async function fullValue(r, ci) {
  const d = state.data
  if (!d.clipped.has(`${r}:${ci}`)) return d.rows[r][ci]
  const { value } = await request('db.cell', {
    project: state.project, schema: d.schema, table: d.table, column: d.columns[ci].name, pk: pkOf(r)
  })
  d.rows[r][ci] = value
  d.clipped.delete(`${r}:${ci}`)
  return value
}

async function submit() {
  const d = state.data
  if (!d || pendingCount() === 0) return
  const changes = {
    updates: [...d.pending.updates].map(([r, set]) => ({ pk: pkOf(r), set })),
    deletes: [...d.pending.deletes].map((r) => ({ pk: pkOf(r) })),
    inserts: d.pending.inserts
  }
  d.saving = true
  d.error = null
  render()
  try {
    const r = await request('db.apply', { project: state.project, schema: d.schema, table: d.table, changes }, 120000)
    d.pending = emptyPending()
    // The person switched to another project meanwhile: that view is not ours to change
    if (state.data !== d) return
    state.record = null
    if (state.view === 'record') state.view = 'data'
    state.notice = `Submitted: ${r.updated} updated, ${r.inserted} inserted, ${r.deleted} deleted.`
    await loadRows()
  } catch (e) {
    d.error = `Nothing was saved (transaction rolled back):\n${errText(e)}`
  } finally {
    d.saving = false
    render()
  }
}

function revert() {
  if (!state.data) return
  state.data.pending = emptyPending()
  state.editing = null
  state.notice = null
  if (state.view === 'record' && state.record?.kind === 'insert') state.view = 'data'
  render()
}

// ---------- loading ----------

async function loadProjects() {
  try {
    applyProjectsList(await request('projects.list', undefined, 60000))
    const remembered = await load('project', null)
    const valid = (n) => n && (isRunning(n) || state.profiles.some((p) => `@${p.id}` === n))
    const pick = [workspaceSource()?.name, remembered, state.projects.find((p) => p.status === 'running')?.name].find(valid)
    await selectProject(pick ?? null)
  } catch (e) {
    state.projectsLoading = false
    state.tablesError = `Could not read DDEV / Docker Compose projects:\n${errText(e)}`
    render()
  }
}

async function loadSqlText(name) {
  const sql = state.sql
  // A tab keeps its own SQL, saved with the tab; a new tab starts empty. Only the sidebar, which is
  // one per window, keeps a draft per project
  if (MODE !== 'table') sql.text = await load(`sql:${name}`, '')
  sql.history = await load(`history:${name}`, [])
  if (state.sql === sql) sqlBound.sql = null // the editor picks up the loaded text on next render
}

/** Tables and columns for SQL completion; the console works without them. */
function loadSchema(name) {
  request('db.schema', { project: name }, 120000).then((schema) => {
    if (state.project !== name) return
    state.schema = schema
    syncSqlEditor()
  }).catch(() => undefined)
}

async function selectProject(name) {
  state.project = name
  state.tab = 'tables'
  state.tableFilter = ''
  state.record = null
  state.sel = null
  state.editing = null
  state.notice = null
  // A tab's SQL is the person's, whatever the tab is asked to show next
  state.sql = { text: MODE === 'table' ? state.sql.text : '', result: null, error: null, running: false, confirm: null, history: [] }
  state.expanded = new Set()
  state.structures = new Map()
  state.cursor = 0
  state.schema = null
  state.info = null
  state.tables = []
  state.tablesError = null
  state.data = null
  state.view = 'tables'
  state.sql.result = null
  state.sql.error = null
  render()
  if (!name) return
  save('project', name)
  await loadSqlText(name)
  try {
    const info = await request('db.info', { project: name })
    if (state.project !== name) return
    state.info = info
    render()
    const tables = await request('db.tables', { project: name })
    if (state.project !== name) return
    state.tables = tables
    loadSchema(name)
  } catch (e) {
    if (state.project !== name) return
    state.tablesError = errText(e)
  }
  render()
}

// Panel: show the table in its own editor tab of the focused workspace, like a terminal or browser tab
async function openTableTab(t, newTab = false) {
  state.openError = null
  const item = document.querySelector(`#tableList .item[data-schema="${CSS.escape(t.schema)}"][data-name="${CSS.escape(t.name)}"]`)
  item?.classList.add('opening')
  try {
    await request('table.open', { project: state.project, schema: t.schema, table: t.name, kind: t.kind, estimatedRows: t.estimatedRows, newTab })
  } catch (e) {
    state.openError = `Could not open the table in a tab:\n${errText(e)}`
    render()
  } finally {
    item?.classList.remove('opening')
  }
}

/** A table chosen from a list: in the DB tab it shows in place; elsewhere in the project's DB tab. */
async function showTable(t, newTab = false) {
  if (state.picker && !newTab) {
    if (!guardPending()) return
    state.navStack = []
    await openTable(t)
    return
  }
  await openTableTab(t, newTab)
}

/** DB tab: back from a table to the list, in place. */
function backToList() {
  if (!guardPending()) return
  state.view = 'tables'
  state.data = null
  state.record = null
  state.notice = null
  state.pickerFocused = false
  render()
}

// ---------- tab pages: pointer files and the state they keep across reloads ----------
// Orca reloads a tab's page whenever the tab comes back into view. The page saves what it shows
// (source, table, filters, page, history, pending edits) under the tab's id and restores it.

let tabId = null
let restoring = false
// Set when the person types SQL while the tab is still restoring: that text wins over the saved one
let sqlTypedWhileRestoring = false

/** Ends a restore; anything typed in the meantime was not saved yet. */
function restoreDone() {
  restoring = false
  if (sqlTypedWhileRestoring) saveTabState()
  sqlTypedWhileRestoring = false
}
let tabSaveTimer = null

function pendingForSave(d) {
  return {
    updates: [...d.pending.updates].map(([r, set]) => ({ pk: pkOf(r), set })),
    deletes: [...d.pending.deletes].map((r) => pkOf(r)),
    inserts: d.pending.inserts
  }
}

function tabSnapshot() {
  const d = state.data
  const showsTable = d && (state.view === 'data' || state.view === 'record')
  return {
    savedAt: Date.now(),
    project: state.project,
    picker: Boolean(state.picker),
    table: showsTable ? { schema: d.schema, name: d.table, kind: d.kind, estimatedRows: d.estimatedRows } : null,
    where: d?.where ?? '', search: d?.search ?? '', orderBy: d?.orderBy ?? null, page: d?.page ?? 0, mode: d?.mode ?? 'data',
    pending: showsTable && pendingCount() ? pendingForSave(d) : null,
    navStack: state.navStack ?? [],
    tableFilter: state.tableFilter,
    scroll: $('#gridwrap')?.scrollTop ?? 0,
    sql: sqlSnapshot(),
    sqlText: (state.sql.text ?? '').slice(0, 20000)
  }
}

/** The SQL result on screen: its error or command summary; rows are kept in the screen cache. */
function sqlSnapshot() {
  const s = state.sql
  if (!hasSqlResult()) return null
  return {
    ran: (s.ran ?? '').slice(0, 20000),
    error: s.error,
    kind: s.result?.kind ?? null,
    command: s.result?.kind === 'command' ? s.result : null
  }
}

/** Puts the saved SQL result back. It is never run again: a query may change data. */
function restoreSql(saved, cache) {
  if (!sqlTypedWhileRestoring) {
    state.sql.text = saved.sqlText ?? ''
    sqlBound.sql = null // the editor picks up the restored text on next render
  }
  const q = saved.sql
  if (!q) return
  const s = state.sql
  s.ran = q.ran
  s.error = q.error ?? null
  s.result = q.kind === 'command' ? q.command : q.kind === 'rows' ? (cache?.sql ?? null) : null
  if (q.kind === 'rows' && !s.result) s.error = 'The query result was too large to keep in the tab. Run the query again (⌘↩).'
}

// Orca refuses storage values above roughly 64 KB. The state above is small and always fits; the
// screen cache is stored apart and trimmed to fit, and without it the tab just loads again.
const CACHE_LIMIT = 56_000

/** What the tab shows, to paint it straight away after Orca reloads the page; trimmed to fit. */
function screenCache() {
  const d = state.data
  const showsTable = d && (state.view === 'data' || state.view === 'record') && !d.loading && !d.error
  // The table list only when it is on screen: a query result covers it
  const listShown = state.picker && !showsTable && !hasSqlResult()
  const cache = { info: state.info, tables: listShown ? state.tables : [], data: null, sql: null }
  // Long values cut harder for the cache; the refresh brings them back in full
  const short = (v) => (typeof v === 'string' && v.length > 120 ? v.slice(0, 120) : v)
  const lists = []
  if (showsTable) {
    cache.data = { columns: d.columns, rows: d.rows.map((r) => r.map(short)), clipped: [...d.clipped], total: d.total, ms: d.ms, pageSize: d.pageSize, partial: false }
    lists.push(cache.data)
  }
  const res = state.sql.result
  if (res?.kind === 'rows') {
    cache.sql = { ...res, rows: res.rows.map((r) => r.map(short)), shown: res.shown ?? res.rows.length }
    lists.push(cache.sql)
  }
  // Halve the longest list until everything fits
  while (JSON.stringify(cache).length > CACHE_LIMIT) {
    const big = lists.filter((l) => l.rows.length > 1).sort((a, b) => b.rows.length - a.rows.length)[0]
    if (!big) break
    big.rows = big.rows.slice(0, Math.floor(big.rows.length / 2))
    big.partial = true
  }
  if (JSON.stringify(cache).length > CACHE_LIMIT) { cache.tables = []; cache.data = null }
  if (JSON.stringify(cache).length > CACHE_LIMIT) cache.sql = null
  return JSON.stringify(cache).length > CACHE_LIMIT ? null : cache
}

function saveTabState() {
  if (MODE !== 'table' || !tabId || restoring) return
  clearTimeout(tabSaveTimer)
  tabSaveTimer = setTimeout(flushTabState, 100)
}

function flushTabState() {
  clearTimeout(tabSaveTimer)
  if (MODE !== 'table' || !tabId || restoring) return
  orca.storage.set(`tab:${tabId}`, tabSnapshot()).catch((e) => console.warn('tab state not saved', e))
  orca.storage.set(`tabcache:${tabId}`, screenCache()).catch((e) => console.warn('tab screen cache not saved', e))
}

// Leaving the tab (Orca then unloads the page): save what is on screen right away
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushTabState() })
window.addEventListener('pagehide', flushTabState)

const samePk = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => String(a[k]) === String(b[k]))

/** Puts saved pending edits back on the reloaded rows, matched by primary key. */
function restorePending(saved) {
  const d = state.data
  if (!saved || !d) return
  let lost = 0
  const rowOf = (pk) => d.rows.findIndex((_, r) => samePk(pkOf(r), pk))
  for (const u of saved.updates ?? []) {
    const r = rowOf(u.pk)
    if (r < 0) lost++
    else d.pending.updates.set(r, u.set)
  }
  for (const pk of saved.deletes ?? []) {
    const r = rowOf(pk)
    if (r < 0) lost++
    else d.pending.deletes.add(r)
  }
  d.pending.inserts = saved.inserts ?? []
  if (lost) state.notice = `${lost} pending ${lost === 1 ? 'change was' : 'changes were'} for rows no longer on this page; skipped.`
}

/** Shows `project` in this tab: the full list in a DB tab, just its connection in a table tab. */
async function useSource(project) {
  if (state.picker) {
    if (state.project !== project || !state.tables.length) await selectProject(project)
    return
  }
  state.project = project
  state.info = await request('db.info', { project })
  await loadSqlText(project)
  loadSchema(project)
}

async function restoreTab(saved) {
  // Paint from the cache only when it holds what the tab showed (rows of a table, or the list)
  if (saved.cache?.info && saved.project && (!saved.table || saved.cache.data)) return restoreFromCache(saved)
  restoring = true
  try {
    state.navStack = saved.navStack ?? []
    state.tableFilter = saved.tableFilter ?? ''
    if (saved.project) await useSource(saved.project)
    restoreSql(saved, saved.cache)
    if (saved.table) {
      await openTable(saved.table, saved)
      restorePending(saved.pending)
      render()
      const grid = $('#gridwrap')
      if (grid) grid.scrollTop = saved.scroll ?? 0
    } else {
      render()
    }
  } finally {
    restoreDone()
  }
}

/** Paints the saved screen at once, then refreshes it from the database without flashing. */
async function restoreFromCache(saved) {
  const c = saved.cache
  restoring = true
  state.project = saved.project
  state.info = c.info
  state.tables = c.tables ?? []
  state.navStack = saved.navStack ?? []
  state.tableFilter = saved.tableFilter ?? ''
  state.view = 'tables'
  if (saved.table && c.data) {
    state.data = {
      schema: saved.table.schema, table: saved.table.name, kind: saved.table.kind, estimatedRows: saved.table.estimatedRows,
      columns: c.data.columns, rows: c.data.rows, clipped: new Set(c.data.clipped), total: c.data.total, ms: c.data.ms,
      page: saved.page ?? 0, pageSize: c.data.pageSize ?? 100, search: saved.search ?? '', where: saved.where ?? '',
      orderBy: saved.orderBy ?? null, mode: saved.mode ?? 'data',
      loading: false, error: null, pending: emptyPending(), saving: false
    }
    state.view = 'data'
    restorePending(saved.pending)
  }
  restoreSql(saved, c)
  render()
  const grid = $('#gridwrap')
  if (grid) grid.scrollTop = saved.scroll ?? 0
  restoreDone()
  if (saved.table && !c.data) return restoreTabFresh(saved)

  // Background refresh: the same view with current data
  const project = saved.project
  try {
    const [info, tables] = await Promise.all([
      request('db.info', { project }),
      state.picker ? request('db.tables', { project }) : Promise.resolve(state.tables)
    ])
    if (state.project !== project) return
    state.info = info
    state.tables = tables
    await loadSqlText(project)
    loadSchema(project)
    const d = state.data
    if (d && state.view !== 'tables') {
      loadStructure(d.schema, d.table).then(() => { if (state.data === d) render() })
      const pending = pendingCount() ? pendingForSave(d) : null
      const top = $('#gridwrap')?.scrollTop ?? 0
      await loadRows({ quiet: true })
      if (state.data !== d) return
      d.pending = emptyPending()
      restorePending(pending)
      render()
      const g = $('#gridwrap')
      if (g) g.scrollTop = top
    } else {
      render()
    }
  } catch (e) {
    state.notice = `Could not refresh the data: ${errText(e)}`
    render()
  }
}

/** Restore without a cached screen: load source and table, then put the state back. */
const restoreTabFresh = (saved) => restoreTab({ ...saved, cache: saved.cache ? { sql: saved.cache.sql } : null })

// Table tab: the document is a small JSON pointer { project, schema, table, kind, estimatedRows, tab }
let pointerKey = null
let pointerText = null
async function openPointer(doc) {
  if (doc.content.kind !== 'text') return
  // Orca delivers the same document again after loading it; only a changed pointer is a new request
  if (doc.content.text === pointerText) return
  pointerText = doc.content.text
  let p
  try {
    p = JSON.parse(doc.content.text)
    if (p.kind !== 'database' && (!p.project || !p.table)) throw new Error('missing project or table')
  } catch (e) {
    state.tablesError = `This is not a valid Ork DB table file:\n${errText(e)}`
    render()
    return
  }
  const firstLoad = tabId === null
  tabId = p.tab ?? (p.kind === 'database' ? `db:${p.project ?? ''}` : `t:${p.project}/${p.schema}.${p.table}`)
  // Coming back into view reloads the page: restore what it showed, unless the pointer is a newer
  // request (a table picked in the sidebar, the shortcut asking for the list)
  if (firstLoad) {
    const saved = await load(`tab:${tabId}`, null)
    if (saved) saved.cache = await load(`tabcache:${tabId}`, null)
    if (saved && !(p.at && p.at > saved.savedAt)) {
      state.picker = p.kind === 'database'
      return restoreTab(saved)
    }
    // A newer request replaces what the tab showed, never the SQL typed in it
    if (saved?.sqlText) state.sql.text = saved.sqlText
  }
  if (p.kind === 'database') return openDatabasePointer(p)
  const key = JSON.stringify([p.project, p.schema, p.table])
  if (key === pointerKey) return
  pointerKey = key
  state.data = null
  state.tablesError = null
  render()
  try {
    await useSource(p.project)
  } catch (e) {
    state.tablesError = errText(e)
    render()
    return
  }
  await openTable({ schema: p.schema ?? 'public', name: p.table, kind: p.kind ?? 'table', estimatedRows: p.estimatedRows ?? 0 })
}

// Database tab (Ctrl+Opt+D (Ctrl+Alt+D)): pick a table of the project, or first a project
async function openDatabasePointer(p) {
  state.picker = true
  if (p.project && p.table) {
    // The panel asked this tab to show a table
    if (pendingCount() && !confirmLeave()) return
    if (state.project !== p.project) await selectProject(p.project)
    const t = state.tables.find((x) => x.schema === p.table.schema && x.name === p.table.name) ?? p.table
    state.navStack = []
    await openTable(t)
    return
  }
  if (state.view === 'data' || state.view === 'record') {
    // Ctrl+Opt+D on an open table: back to the list
    if (pendingCount()) { state.notice = 'You have pending changes: submit or revert them before going back to the list.'; render(); return }
    state.view = 'tables'
    state.data = null
  }
  render()
  if (p.project) return selectProject(p.project)
  try {
    applyProjectsList(await request('projects.list', undefined, 60000))
  } catch (e) {
    state.tablesError = `Could not read connections:\n${errText(e)}`
  }
  state.projectsLoading = false
  // One connection for this project: no reason to ask
  const sources = projectSources()
  if (sources.length === 1) return selectProject(sources[0].value)
  render()
}

/** Connections of the focused workspace's project: its detected databases, its profiles, global profiles. */
function projectSources() {
  const own = [state.suggested, ...state.ambiguous].filter((n) => n && isRunning(n))
  const label = (p) => `${p.name}${p.readOnly ? ' 🔒' : ''}`
  return [
    ...own.map((n) => ({ value: n, label: projectLabel(n), detail: `${sourceKind(detected(n))} · detected automatically` })),
    ...scopedProfiles().map((p) => ({ value: `@${p.id}`, label: label(p), detail: `${p.type} · ${p.host}${p.ssh ? ` · SSH ${p.ssh.host}` : ''}` })),
    ...state.profiles.filter((p) => !p.scope).map((p) => ({ value: `@${p.id}`, label: label(p), detail: `all projects · ${p.type} · ${p.host}` }))
  ]
}

/** Every source, for "Show all" in the picker. */
function allSources() {
  const seen = new Set(projectSources().map((x) => x.value))
  return [
    ...projectSources(),
    ...state.projects.filter((p) => p.status === 'running' && !seen.has(p.name)).map((p) => ({ value: p.name, label: p.label ?? p.name, detail: `${sourceKind(p)} · other project` })),
    ...state.profiles.filter((p) => !seen.has(`@${p.id}`)).map((p) => ({ value: `@${p.id}`, label: p.name, detail: `project ${p.scope}` }))
  ]
}

/** A pointer change would drop unsaved edits: keep them unless there are none. */
function confirmLeave() {
  state.notice = 'You have pending changes: submit or revert them before opening another table.'
  render()
  return false
}

function pickerView() {
  if (!state.project) {
    const own = projectSources()
    const sources = state.pickerAll ? allSources() : own
    return `
      <div class="bar">
        <span class="title">Connection${state.orcaProject ? ` · ${esc(state.orcaProject)}` : ''}</span>
        <span class="spacer"></span>
        <button id="pickerAll" class="link">${state.pickerAll ? 'Only this project' : 'Show all'}</button>
      </div>
      ${state.tablesError ? `<div class="error">${esc(state.tablesError)}</div>` : ''}
      <div class="list">
        ${sources.map((x) => `<div class="item" data-project="${esc(x.value)}"><span class="name">${esc(x.label)}</span><span class="muted conn">${esc(x.detail)}</span></div>`).join('')}
        ${state.projectsLoading ? '<div class="empty">Loading connections…</div>'
          : !sources.length ? '<div class="empty">This project has no database connections.<br/>Start DDEV (<code>ddev start</code>) or Docker Compose (<code>docker compose up -d</code>), or add a connection in the Ork DB panel → Connections.</div>' : ''}
      </div>`
  }
  const i = state.info
  return `
    <div class="bar">
      ${projectSources().length > 1 || state.pickerAll ? '<button id="pickerBack" class="icon" title="Other connection">←</button>' : ''}
      <span class="title mono">${esc(i?.label ?? state.project)}</span>
      <span class="muted conn">${esc(connLabel())}</span>
    </div>
    ${sqlBoxHtml()}
    ${hasSqlResult() ? sqlResultPane() : tablesView()}
    <div class="hint muted">click / Enter – open here · ⌘click / ⌘Enter – in a new tab · → structure</div>`
}

async function openTable(t, opts = {}) {
  state.data = {
    schema: t.schema, table: t.name, kind: t.kind, estimatedRows: t.estimatedRows,
    columns: [], rows: [], clipped: new Set(), total: null, ms: 0,
    page: opts.page ?? 0, pageSize: await load('pageSize', 100), search: opts.search ?? '', where: opts.where ?? '', orderBy: opts.orderBy ?? null,
    mode: opts.mode ?? 'data',
    loading: true, error: null, pending: emptyPending(), saving: false
  }
  state.view = 'data'
  state.sel = null
  state.anchor = null
  state.editing = null
  state.notice = null
  state.record = null
  render()
  // Foreign keys mark cells that lead to other rows; rows load meanwhile
  const d = state.data
  loadStructure(t.schema, t.name).then(() => { if (state.data === d) render() })
  await loadRows()
}

// ---------- foreign-key navigation ----------

/** Column name -> the foreign key it belongs to, for the open table. */
function fkMap(d) {
  const st = state.structures.get(`${d.schema}.${d.table}`)
  const map = new Map()
  for (const fk of st?.data?.foreignKeys ?? []) for (const c of fk.columns) map.set(c, fk)
  return map
}

const quoteIdent = (name) => (state.info?.type === 'postgres' ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``)
const quoteValue = (v) => {
  if (v === null || v === undefined) return 'NULL'
  const s = state.info?.type === 'postgres' ? v : v.replace(/\\/g, '\\\\')
  return `'${s.replace(/'/g, "''")}'`
}
/** WHERE that matches `columns` = `values`; NULL values cannot match a key. */
const matchWhere = (columns, values) => columns.map((c, i) => `${quoteIdent(c)} = ${quoteValue(values[i])}`).join(' AND ')

/** Opens another table in this tab, remembering where we came from (← goes back). */
async function navigateTo(t, where) {
  if (!guardPending()) return
  const d = state.data
  if (d) {
    state.navStack = [...(state.navStack ?? []), {
      t: { schema: d.schema, name: d.table, kind: d.kind, estimatedRows: d.estimatedRows },
      where: d.where, search: d.search, orderBy: d.orderBy, record: state.view === 'record' ? state.record : null
    }]
  }
  const known = state.tables.find((x) => x.schema === t.schema && x.name === t.name)
  await openTable(known ?? { kind: 'table', estimatedRows: 0, ...t }, { where })
}

/** ← in a table: one step back, or to the list when there is nothing to go back to. */
async function navigateBack() {
  const prev = state.navStack?.pop()
  if (!prev) return false
  if (!guardPending()) { state.navStack.push(prev); return true }
  await openTable(prev.t, { where: prev.where, search: prev.search, orderBy: prev.orderBy })
  return true
}

function followFk(rowKey, ci) {
  const d = state.data
  const fk = fkMap(d).get(d.columns[ci].name)
  if (!fk) return
  const values = fk.columns.map((c) => currentValue(rowKey, d.columns.findIndex((x) => x.name === c)))
  if (values.some((v) => v === null || v === undefined)) {
    state.notice = 'An empty foreign key (NULL) points to no row.'
    render()
    return
  }
  navigateTo({ schema: fk.refSchema, name: fk.refTable }, matchWhere(fk.refColumns, values))
}

/** Rows of another table pointing at this row (record view). */
function followReference(rowKey, i) {
  const d = state.data
  const ref = state.structures.get(`${d.schema}.${d.table}`)?.data?.referencedBy?.[i]
  if (!ref) return
  const values = ref.refColumns.map((c) => currentValue(rowKey, d.columns.findIndex((x) => x.name === c)))
  navigateTo({ schema: ref.schema, name: ref.table }, matchWhere(ref.columns, values))
}

async function loadRows({ quiet = false } = {}) {
  const d = state.data
  d.error = null
  if (!quiet) {
    // Row indexes change with the new page of data
    d.loading = true
    state.sel = null
    state.editing = null
    render()
  }
  try {
    const filtered = Boolean(d.search.trim() || d.where.trim())
    const r = await request('db.rows', {
      project: state.project, schema: d.schema, table: d.table,
      where: d.where, search: d.search, orderBy: d.orderBy ?? undefined,
      limit: d.pageSize, offset: d.page * d.pageSize,
      countExact: filtered || d.estimatedRows < 1000000
    }, 120000)
    if (state.data !== d) return
    d.columns = r.columns
    d.rows = r.rows
    d.clipped = new Set(r.clipped.map(([a, b]) => `${a}:${b}`))
    d.total = r.total
    d.ms = r.ms
  } catch (e) {
    d.error = errText(e)
    d.rows = []
  } finally {
    d.loading = false
    render()
  }
}

// ---------- rendering ----------

// Text fields whose typed value must survive a re-render (the user may type while a request runs)
const LIVE_FIELDS = ['search', 'where', 'tableFilter']
let renderedData = null

function render() {
  const active = document.activeElement
  const keep = active && LIVE_FIELDS.includes(active.id)
    ? { id: active.id, value: active.value, start: active.selectionStart, end: active.selectionEnd }
    : null
  // Search and WHERE belong to one open table: after switching tables (e.g. following a foreign
  // key) the new table's own values win over what the old fields held
  const sameTable = state.data === renderedData
  renderedData = state.data
  const typed = state.skipTyped ? {} : Object.fromEntries(LIVE_FIELDS
    .filter((id) => sameTable || id === 'tableFilter')
    .map((id) => [id, $(`#${id}`)?.value]).filter(([, v]) => v !== undefined))
  state.skipTyped = false
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab))
  renderHeader()
  const view = $('#view')
  if (state.picker && state.view === 'data' && state.data) view.innerHTML = dataView()
  else if (state.picker && state.view === 'record' && state.data) view.innerHTML = recordView()
  else if (state.picker) view.innerHTML = pickerView()
  else if (MODE === 'table' && !state.data) view.innerHTML = state.tablesError ? `<div class="error">${esc(state.tablesError)}</div>` : '<div class="empty">Loading…</div>'
  else if (state.tab === 'sql') view.innerHTML = sqlView()
  else if (state.tab === 'conns') view.innerHTML = connsView()
  else if (state.view === 'data' && state.data) view.innerHTML = dataView()
  else if (state.view === 'record' && state.data) view.innerHTML = recordView()
  else view.innerHTML = tablesView()
  // Keep what was typed but not applied yet (e.g. a WHERE clause before "Filter")
  for (const [id, value] of Object.entries(typed)) {
    const el = $(`#${id}`)
    if (el && el.value !== value) el.value = value
  }
  if (keep) {
    const el = $(`#${keep.id}`)
    if (el) {
      el.focus()
      try { el.setSelectionRange(keep.start, keep.end) } catch { /* not a text field */ }
    }
  }
  // Connection colour and production banner, PhpStorm style
  document.body.dataset.color = state.info?.color ?? ''
  if (state.info?.production && state.tab !== 'conns') {
    view.insertAdjacentHTML('afterbegin', `<div class="prod-banner">PRODUCTION · ${esc(state.info.label)}${state.info.readOnly ? ' · read-only' : ' · WRITES ENABLED'}</div>`)
  }
  afterRender()
  saveTabState()
}

function renderHeader() {
  const sel = $('#project')
  if (!sel) return
  const own = new Set([state.suggested, ...state.ambiguous].filter(Boolean))
  const ddevOpt = (p) => `<option value="${esc(p.name)}" ${p.status !== 'running' ? 'disabled' : ''} ${p.name === state.project ? 'selected' : ''}>${esc(p.label ?? p.name)} · ${sourceKind(p)}${p.status !== 'running' ? ` (${esc(p.status)})` : ''}</option>`
  const profOpt = (p) => `<option value="@${esc(p.id)}" ${`@${p.id}` === state.project ? 'selected' : ''}>${esc(p.name)}${p.readOnly ? ' 🔒' : ''}${p.ssh ? ' · SSH' : ''}</option>`
  const group = (label, items) => (items.length ? `<optgroup label="${esc(label)}">${items.join('')}</optgroup>` : '')
  const byName = (a, b) => (a.label ?? a.name).localeCompare(b.label ?? b.name)
  const ddev = state.projects.slice().sort(byName)
  sel.innerHTML = (state.project ? '' : '<option value="">— choose a source —</option>') +
    group(state.orcaProject ? `Project ${state.orcaProject}` : 'This project', [...ddev.filter((p) => own.has(p.name)).map(ddevOpt), ...scopedProfiles().map(profOpt)]) +
    group('All projects', state.profiles.filter((p) => !p.scope).map(profOpt)) +
    group('Other projects: detected', ddev.filter((p) => !own.has(p.name)).sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1)).map(ddevOpt)) +
    group('Other projects: connections', state.profiles.filter((p) => p.scope && p.scope !== state.orcaProject).map(profOpt))
  $('#conn').textContent = connLabel()
}

/** "postgres · db · host:port" plus SSH and read-only marks, for headers. */
function connLabel() {
  const i = state.info
  if (!i) return state.project ? 'connecting…' : ''
  return `${i.type} · ${i.database} · ${i.host === '127.0.0.1' ? '' : i.host}:${i.port}${i.ssh ? ` · SSH ${i.ssh}` : ''}${i.readOnly ? ' · 🔒 read-only' : ''}`
}

function noticeHtml() {
  return state.notice ? `<div class="notice">${esc(state.notice)}</div>` : ''
}

const tableKey = (t) => `${t.schema}.${t.name}`

function visibleTables() {
  const f = state.tableFilter.trim().toLowerCase()
  return state.tables.filter((t) => !f || `${t.schema}.${t.name}`.toLowerCase().includes(f)).slice(0, 1000)
}

function tablesView() {
  if (!state.project && state.projectsLoading) return '<div class="empty">Loading projects…</div>'
  if (!state.project && state.unbound) return `<div class="empty">${state.unbound}</div>`
  if (!state.project) return `<div class="empty">No DDEV or Docker Compose database is running.<br/>Start one: <code>ddev start</code> or <code>docker compose up -d</code></div>${state.tablesError ? `<div class="error">${esc(state.tablesError)}</div>` : ''}`
  const items = visibleTables()
  if (state.cursor >= items.length) state.cursor = Math.max(0, items.length - 1)
  const multiSchema = new Set(state.tables.map((t) => t.schema)).size > 1
  return `
    <div class="bar">
      <input id="tableFilter" type="search" placeholder="Find a table… ( / ↑↓ Enter →)" value="${esc(state.tableFilter)}" autocomplete="off" />
      <span class="muted">${fmt(items.length)}</span>
    </div>
    ${state.tablesError ? `<div class="error">${esc(state.tablesError)}</div>` : ''}
    ${state.openError ? `<div class="error">${esc(state.openError)}</div>` : ''}
    <div class="list" id="tableList">
      ${items.map((t, i) => {
        const open = state.expanded.has(tableKey(t))
        return `
        <div class="item ${t.kind} ${i === state.cursor ? 'cursor' : ''}" data-schema="${esc(t.schema)}" data-name="${esc(t.name)}" data-index="${i}" title="${esc(t.schema)}.${esc(t.name)}${t.kind === 'view' ? ' (view)' : ''}">
          <span class="twisty" data-twisty title="Structure (→)">${open ? '▾' : '▸'}</span>
          <span class="name">${multiSchema && t.schema !== 'public' ? `<span class="muted">${esc(t.schema)}.</span>` : ''}${esc(t.name)}</span>
          <span class="badge">~${fmt(t.estimatedRows)}</span>
        </div>
        ${open ? treeHtml(t) : ''}`
      }).join('')}
      ${!items.length && state.tables.length ? '<div class="empty">No matching tables</div>' : ''}
      ${!state.tables.length && !state.tablesError ? '<div class="empty">Loading…</div>' : ''}
    </div>`
}

/** Structure of one table under its row in the list, PhpStorm style. */
function treeHtml(t) {
  const st = state.structures.get(tableKey(t))
  if (!st || st.loading) return '<div class="tree muted">Loading structure…</div>'
  if (st.error) return `<div class="tree"><div class="error">${esc(st.error)}</div></div>`
  const d = st.data
  const cols = d.columns.map((c) => `
    <div class="node col" title="${esc(c.name)} ${esc(c.type)}${c.nullable ? '' : ' NOT NULL'}${c.default ? ` DEFAULT ${esc(c.default)}` : ''}${c.comment ? `\n${esc(c.comment)}` : ''}">
      <span class="k">${c.pk ? '🔑' : d.foreignKeys.some((f) => f.columns.includes(c.name)) ? '🔗' : '·'}</span>
      <span class="cname">${esc(c.name)}</span><span class="type">${esc(c.type)}${c.nullable ? '' : ' !'}</span>
    </div>`).join('')
  const idx = d.indexes.filter((i) => !i.primary).map((i) => `
    <div class="node" title="${esc(i.definition ?? '')}"><span class="k">${i.unique ? 'U' : 'I'}</span><span class="cname">${esc(i.name)}</span><span class="type">(${esc(i.columns.join(', '))})</span></div>`).join('')
  const fks = d.foreignKeys.map((f) => `
    <div class="node link" data-open-schema="${esc(f.refSchema)}" data-open-table="${esc(f.refTable)}" title="${esc(f.name)}: ON DELETE ${esc(f.onDelete ?? '')}">
      <span class="k">→</span><span class="cname">${esc(f.columns.join(', '))}</span><span class="type">${esc(f.refTable)}(${esc(f.refColumns.join(', '))})</span>
    </div>`).join('')
  return `
    <div class="tree">
      ${cols}
      ${idx ? `<div class="node grp">Indexes</div>${idx}` : ''}
      ${fks ? `<div class="node grp">Foreign keys</div>${fks}` : ''}
    </div>`
}

async function loadStructure(schema, name) {
  const key = `${schema}.${name}`
  const cached = state.structures.get(key)
  if (cached && !cached.error) return cached
  const entry = { loading: true, error: null, data: null }
  state.structures.set(key, entry)
  const project = state.project
  try {
    entry.data = await request('db.structure', { project, schema, table: name })
  } catch (e) {
    entry.error = errText(e)
  } finally {
    entry.loading = false
  }
  return entry
}

async function toggleTree(t, open = !state.expanded.has(tableKey(t))) {
  if (!open) {
    state.expanded.delete(tableKey(t))
    render()
    return
  }
  state.expanded.add(tableKey(t))
  render()
  await loadStructure(t.schema, t.name)
  render()
}

/** Table tab, "Structure" mode: the full structure as tables. */
function structureView(d) {
  const st = state.structures.get(`${d.schema}.${d.table}`)
  if (!st || st.loading) return '<div class="empty">Loading structure…</div>'
  if (st.error) return `<div class="error">${esc(st.error)}</div>`
  const s = st.data
  const table = (head, rows) => rows.length
    ? `<table class="grid struct"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`
    : '<div class="muted pad">none</div>'
  const td = (v, cls = '') => `<td class="${cls}">${v === null || v === undefined || v === '' ? '<span class="muted">—</span>' : esc(v)}</td>`
  const link = (schema, name) => `<a href="#" data-open-schema="${esc(schema)}" data-open-table="${esc(name)}">${esc(name)}</a>`
  return `
    <div class="structure">
      ${s.comment ? `<div class="notice">${esc(s.comment)}</div>` : ''}
      <h3>Columns (${s.columns.length})</h3>
      ${table(['', 'Name', 'Type', 'NULL', 'Default', 'Extra', 'Comment'], s.columns.map((c) =>
        `<tr>${td(c.pk ? '🔑' : '')}${td(c.name, 'mono')}${td(c.type, 'mono')}${td(c.nullable ? 'yes' : 'no')}${td(c.default, 'mono')}${td(c.extra)}${td(c.comment)}</tr>`))}
      <h3>Indexes (${s.indexes.length})</h3>
      ${table(['Name', 'Columns', 'Kind', 'Definition'], s.indexes.map((i) =>
        `<tr>${td(i.name, 'mono')}${td(i.columns.join(', '), 'mono')}${td(i.primary ? 'primary key' : i.unique ? 'unique' : '')}${td(i.definition, 'mono')}</tr>`))}
      <h3>Foreign keys (${s.foreignKeys.length})</h3>
      ${table(['Name', 'Columns', 'References', 'ON UPDATE', 'ON DELETE'], s.foreignKeys.map((f) =>
        `<tr>${td(f.name, 'mono')}${td(f.columns.join(', '), 'mono')}<td class="mono">${link(f.refSchema, f.refTable)}(${esc(f.refColumns.join(', '))})</td>${td(f.onUpdate)}${td(f.onDelete)}</tr>`))}
      <h3>Referenced by (${s.referencedBy.length})</h3>
      ${table(['Table', 'Columns', 'Key'], s.referencedBy.map((r) =>
        `<tr><td class="mono">${link(r.schema, r.table)}</td>${td(`${r.columns.join(', ')} → ${r.refColumns.join(', ')}`, 'mono')}${td(r.name, 'mono')}</tr>`))}
    </div>`
}

function cellHtml(rowKey, ci, value, classes) {
  const isNull = value === null || value === undefined
  const cls = [...classes]
  if (isNull) cls.push('null')
  if (state.sel && state.sel.r === rowKey && state.sel.c === ci) cls.push('sel')
  if (state.editing && state.editing.r === rowKey && state.editing.c === ci) {
    return `<td class="editing" data-r="${rowKey}" data-c="${ci}"><textarea id="cellEditor" rows="1" spellcheck="false" ${isNull ? 'placeholder="NULL"' : ''}>${isNull ? '' : esc(value)}</textarea></td>`
  }
  const shown = isNull ? 'NULL' : value.length > 300 ? value.slice(0, 300) : value
  const fk = !isNull && classes.includes('fk') ? `<span class="fk-link" data-fk="${ci}" title="Go to row (⌘B)">↗</span>` : ''
  return `<td class="${cls.join(' ')}" data-r="${rowKey}" data-c="${ci}" title="${isNull ? 'NULL' : esc(value.slice(0, 2000))}">${fk}${esc(shown.replace(/\n/g, '↵'))}</td>`
}

function dataView() {
  const d = state.data
  const pend = pendingCount()
  const hasPk = pkColumns().length > 0
  const ro = state.info?.readOnly ? 'connection' : d.kind !== 'table' ? 'view' : !hasPk && d.columns.length ? 'no primary key' : null
  const head = d.columns.map((c, ci) => {
    const arrow = d.orderBy?.column === c.name ? (d.orderBy.dir === 'asc' ? ' ▲' : ' ▼') : ''
    return `<th class="${c.pk ? 'pk' : ''}" data-sort="${ci}" title="${esc(c.name)}: ${esc(c.type)}${c.nullable ? '' : ' NOT NULL'}"><span class="colname">${esc(c.name)}</span>${arrow}<span class="type">${esc(c.type)}</span></th>`
  }).join('')
  const insertRows = d.pending.inserts.map((ins, ni) => {
    const key = `n${ni}`
    return `<tr class="inserted"><td class="rownum" data-record="${key}" title="Open record">+</td>${d.columns.map((c, ci) =>
      cellHtml(key, ci, c.name in ins ? ins[c.name] : null, c.name in ins ? ['edited'] : [])).join('')}</tr>`
  }).join('')
  const fks = fkMap(d)
  const bodyRows = d.rows.map((row, r) => {
    const key = String(r)
    const upd = d.pending.updates.get(r)
    const deleted = d.pending.deletes.has(r)
    return `<tr class="${deleted ? 'deleted' : ''}"><td class="rownum" data-record="${key}" title="Open record">${d.page * d.pageSize + r + 1}</td>${row.map((v, ci) => {
      const col = d.columns[ci]
      const edited = upd && col.name in upd
      const cls = []
      if (edited) cls.push('edited')
      if (!edited && d.clipped.has(`${r}:${ci}`)) cls.push('clipped')
      if (fks.has(col.name)) cls.push('fk')
      return cellHtml(key, ci, edited ? upd[col.name] : v, cls)
    }).join('')}</tr>`
  }).join('')
  const from = d.rows.length ? d.page * d.pageSize + 1 : 0
  const to = d.page * d.pageSize + d.rows.length
  const totalTxt = d.total !== null ? fmt(d.total) : `~${fmt(d.estimatedRows)}`
  const lastPage = d.total !== null ? Math.max(0, Math.ceil(d.total / d.pageSize) - 1) : null
  return `
    <div class="bar">
      ${MODE === 'panel' ? '<button id="back" class="icon" title="Table list">←</button>' : '<button id="toList" class="icon" title="Table list (⌃⌥D)">←</button>'}
      <span class="title mono" title="${esc(d.schema)}.${esc(d.table)}">${esc(d.table)}</span>
      ${MODE === 'table' ? `<span class="muted conn">${esc(state.info?.label ?? state.project)} · ${esc(connLabel())}</span>` : ''}
      ${ro ? `<span class="badge" title="Editing unavailable">read-only: ${ro}</span>` : ''}
      <span class="seg">
        <button id="modeData" class="${d.mode === 'structure' ? '' : 'on'}">Data</button><button id="modeStructure" class="${d.mode === 'structure' ? 'on' : ''}">Structure</button>
      </span>
      <button id="reload" class="icon" title="Reload">⟳</button>
    </div>
    ${d.mode === 'structure' ? structureView(d) : `
    <div class="bar">
      <input id="search" type="search" placeholder="Search all columns… ( / )" value="${esc(d.search)}" autocomplete="off" />
    </div>
    ${MODE === 'table' ? sqlBoxHtml() : ''}
    <div class="bar">
      <input id="where" class="mono" placeholder="WHERE … (e.g. id > 10 AND email LIKE '%@example.com')" value="${esc(d.where)}" autocomplete="off" spellcheck="false" />
      <button id="applyWhere">Filter</button>
    </div>
    ${noticeHtml()}
    ${hasSqlResult() && MODE === 'table' ? sqlResultPane() : `
    ${d.error ? `<div class="error">${esc(d.error)}</div>` : ''}
    <div class="gridwrap" id="gridwrap">
      ${d.columns.length ? `<table class="grid"><thead><tr><th class="rownum">#</th>${head}</tr></thead><tbody>${insertRows}${bodyRows}</tbody></table>` : ''}
      ${d.loading ? '<div class="empty">Loading…</div>' : !d.rows.length && !d.pending.inserts.length && !d.error ? '<div class="empty">No rows</div>' : ''}
    </div>
    ${state.editing ? '<div class="hint muted">Enter – save cell · Shift+Enter – new line · Esc – cancel · ⌘/Ctrl+⌫ – NULL</div>' : '<div class="hint muted">Double-click – edit · click a row number – record · ⌘/Ctrl+S – submit</div>'}
    <div class="footer">
      <button id="prev" class="icon" ${d.page === 0 ? 'disabled' : ''} title="Previous page">‹</button>
      <span class="muted">${fmt(from)}–${fmt(to)} of ${totalTxt}</span>
      <button id="next" class="icon" ${d.rows.length < d.pageSize || (lastPage !== null && d.page >= lastPage) ? 'disabled' : ''} title="Next page">›</button>
      <select id="pageSize" title="Rows per page">${PAGE_SIZES.map((n) => `<option ${n === d.pageSize ? 'selected' : ''}>${n}</option>`).join('')}</select>
      <span class="muted">${d.ms} ms</span>
      <span class="spacer"></span>
      ${d.rows.length ? `<select id="copyAs" title="Copy the selected rows (or the whole page)"><option value="">Copy as…</option>${Object.entries(FORMAT_LABEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>` : ''}
      ${!ro && d.columns.length ? '<button id="addRow" title="New row">+ row</button>' : ''}
      ${pend ? `<button id="revert">Revert</button><button id="submit" class="primary" ${d.saving ? 'disabled' : ''}>${d.saving ? 'Saving…' : `Submit (${pend})`}</button>` : ''}
    </div>`}`}`
}

function referencesHtml(rowKey) {
  const d = state.data
  const st = state.structures.get(`${d.schema}.${d.table}`)?.data
  const fks = st?.foreignKeys ?? []
  const refs = st?.referencedBy ?? []
  if (!fks.length && !refs.length) return ''
  const out = fks.map((f) => {
    const values = f.columns.map((c) => currentValue(rowKey, d.columns.findIndex((x) => x.name === c)))
    const ci = d.columns.findIndex((x) => x.name === f.columns[0])
    return values.some((v) => v === null || v === undefined) ? ''
      : `<a href="#" class="ref" data-fk-record="${ci}">→ ${esc(f.refTable)} <span class="muted">(${esc(f.columns.join(', '))} = ${esc(values.join(', '))})</span></a>`
  }).join('')
  const back = refs.map((r, i) => `<a href="#" class="ref" data-ref="${i}">← ${esc(r.table)} <span class="muted">(${esc(r.columns.join(', '))})</span></a>`).join('')
  return `
    <div class="refs">
      ${out ? `<h4>References</h4>${out}` : ''}
      ${back ? `<h4>Referenced by</h4>${back}` : ''}
    </div>`
}

function recordView() {
  const d = state.data
  const rec = state.record
  const isInsert = rec.kind === 'insert'
  const rowKey = isInsert ? `n${rec.index}` : String(rec.index)
  const deleted = !isInsert && d.pending.deletes.has(rec.index)
  const fields = d.columns.map((c, ci) => {
    const v = currentValue(rowKey, ci)
    const val = v === undefined ? null : v
    const upd = isInsert ? null : d.pending.updates.get(rec.index)
    const isEdited = isInsert ? c.name in d.pending.inserts[rec.index] : Boolean(upd && c.name in upd)
    const canEdit = editable(c) && !deleted
    const clipped = !isInsert && d.clipped.has(`${rec.index}:${ci}`) && !isEdited
    const placeholder = val === null ? (isInsert && c.hasDefault && !(c.name in d.pending.inserts[rec.index]) ? 'DEFAULT' : 'NULL') : ''
    return `
      <div class="field ${isEdited ? 'edited' : ''}">
        <label>${c.pk ? '🔑 ' : ''}${esc(c.name)} <span class="type">${esc(c.type)}${c.nullable ? '' : ' NOT NULL'}</span></label>
        <div class="row">
          <textarea class="${val === null ? 'isnull' : ''}" data-field="${ci}" rows="${Math.min(8, Math.max(1, String(val ?? '').split('\n').length))}" spellcheck="false" placeholder="${placeholder}" ${canEdit ? '' : 'readonly'}>${val === null ? '' : esc(val)}</textarea>
          ${canEdit && c.nullable ? `<button class="icon" data-null="${ci}" title="Set NULL">∅</button>` : ''}
        </div>
        ${clipped ? '<span class="muted">Value truncated – click the field to load it in full.</span>' : ''}
      </div>`
  }).join('')
  const pend = pendingCount()
  return `
    <div class="bar">
      <button id="recordBack" class="icon" title="Back to the table">←</button>
      <span class="title mono">${esc(d.table)} ${isInsert ? '· new row' : `· ${esc(Object.entries(pkOf(rec.index)).map(([k, v]) => `${k}=${v}`).join(', ') || `#${rec.index + 1}`)}`}</span>
      ${!isInsert && pkColumns().length && d.kind === 'table'
        ? `<button id="toggleDelete" class="${deleted ? '' : 'danger'}">${deleted ? 'Restore' : 'Delete row'}</button>` : ''}
      ${isInsert ? '<button id="dropInsert" class="danger">Discard</button>' : ''}
    </div>
    ${noticeHtml()}
    ${d.error ? `<div class="error">${esc(d.error)}</div>` : ''}
    <div class="record">${fields}${isInsert ? '' : referencesHtml(rowKey)}</div>
    <div class="footer">
      <span class="spacer"></span>
      ${pend ? `<button id="revert">Revert</button><button id="submit" class="primary" ${d.saving ? 'disabled' : ''}>${d.saving ? 'Saving…' : `Submit (${pend})`}</button>` : ''}
    </div>`
}

// ---------- connection profiles ----------

const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple']
const COLOR_NAMES = { red: 'red', orange: 'orange', yellow: 'yellow', green: 'green', blue: 'blue', purple: 'purple' }

const DB_TYPES = [['postgres', 'PostgreSQL', 5432], ['mysql', 'MySQL', 3306], ['mariadb', 'MariaDB', 3306]]

function newProfileForm() {
  return {
    id: null, name: '', type: 'postgres', host: '', port: '', user: '', password: '', database: '',
    readOnly: true, global: false, sshHost: '', sshUser: '', sshPort: '', sshKey: '', hasPassword: false, ssl: 'off',
    color: null, production: false
  }
}

function profileToForm(p) {
  return {
    id: p.id, name: p.name, type: p.type, host: p.host, port: String(p.port), user: p.user, password: '', database: p.database,
    readOnly: p.readOnly, global: !p.scope, sshHost: p.ssh?.host ?? '', sshUser: p.ssh?.user ?? '', sshPort: p.ssh?.port ? String(p.ssh.port) : '',
    sshKey: p.ssh?.identityFile ?? '', hasPassword: p.hasPassword, scope: p.scope, ssl: p.ssl ?? 'off',
    color: p.color ?? null, production: Boolean(p.production)
  }
}

function formToProfile(f) {
  return {
    id: f.id ?? undefined, name: f.name, type: f.type, host: f.host, port: f.port ? Number(f.port) : undefined, user: f.user,
    database: f.database, readOnly: f.readOnly, ssl: f.ssl, color: f.color || null, production: f.production,
    // A profile edited from another project keeps its project; a new one belongs to this one
    scope: f.global ? null : f.scope ?? state.orcaProject,
    ssh: f.sshHost ? { host: f.sshHost, user: f.sshUser || null, port: f.sshPort ? Number(f.sshPort) : null, identityFile: f.sshKey || null } : null
  }
}

/** Typed password, or undefined to keep the stored one. */
const formPassword = (f) => (f.password !== '' ? f.password : f.hasPassword ? undefined : '')

function connsView() {
  const c = state.conn
  if (c.form) return connForm(c.form)
  const visible = state.profiles.filter((p) => !p.scope || p.scope === state.orcaProject)
  const own = [state.suggested, ...state.ambiguous].filter(Boolean)
  return `
    <div class="bar">
      <span class="title">Connections${state.orcaProject ? ` · ${esc(state.orcaProject)}` : ''}</span>
      <span class="spacer"></span>
      <button id="connNew" class="primary">+ New connection</button>
    </div>
    <div class="list" id="connList">
      ${own.map((n) => `<div class="item static"><span class="name">${esc(projectLabel(n))}</span><span class="badge">${sourceKind(detected(n))} · automatic</span></div>`).join('')}
      ${visible.map((p) => `
        <div class="item" data-conn="${esc(p.id)}" title="Edit">
          ${p.color ? `<span class="dot c-${esc(p.color)}"></span>` : ''}<span class="name">${esc(p.name)}</span>
          ${p.production ? '<span class="badge prod">production</span>' : ''}
          <span class="muted conn">${esc(p.type)} · ${esc(p.host)}:${p.port}${p.ssh ? ` · SSH ${esc(p.ssh.host)}` : ''}</span>
          ${p.readOnly ? '<span class="badge">🔒 read-only</span>' : ''}
          ${p.scope ? '' : '<span class="badge">all projects</span>'}
        </div>`).join('')}
      ${!own.length && !visible.length ? '<div class="empty">This project has no database yet.<br/>DDEV projects and Docker Compose databases show up here by themselves; add other databases with the button above.</div>' : ''}
    </div>`
}

function connForm(f) {
  const c = state.conn
  const input = (id, label, value, attrs = '') => `<label class="ff"><span>${label}</span><input id="cf-${id}" value="${esc(value)}" autocomplete="off" spellcheck="false" ${attrs} /></label>`
  const check = (id, label, value) => `<label class="ff check"><input type="checkbox" id="cf-${id}" ${value ? 'checked' : ''} /> <span>${label}</span></label>`
  const defPort = DB_TYPES.find(([t]) => t === f.type)?.[2]
  return `
    <div class="bar">
      <button id="connCancel" class="icon" title="Back">←</button>
      <span class="title">${f.id ? 'Edit connection' : 'New connection'}</span>
    </div>
    <div class="form">
      ${input('name', 'Name', f.name, 'placeholder="e.g. shop staging"')}
      <label class="ff"><span>Type</span><select id="cf-type">${DB_TYPES.map(([t, l]) => `<option value="${t}" ${t === f.type ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <div class="ffrow">${input('host', 'Host', f.host, 'placeholder="127.0.0.1"')}${input('port', 'Port', f.port, `placeholder="${defPort}" inputmode="numeric"`)}</div>
      ${input('database', 'Database', f.database)}
      <div class="ffrow">${input('user', 'User', f.user)}${input('password', 'Password', f.password, `type="password" placeholder="${f.hasPassword ? 'saved – unchanged' : ''}"`)}</div>
      <label class="ff"><span>Encryption (SSL)</span><select id="cf-ssl">
        ${[['off', 'Off (local only, or through an SSH tunnel)'], ['require', 'Required'], ['verify', 'Required, with certificate verification']]
          .map(([v, l]) => `<option value="${v}" ${v === f.ssl ? 'selected' : ''}>${l}</option>`).join('')}
      </select></label>
      ${check('readOnly', 'Read-only (recommended for remote databases)', f.readOnly)}
      ${check('production', 'Production: show a red banner with this connection', f.production)}
      <div class="ff"><span>Color</span><div class="swatches">
        ${[null, ...COLORS].map((c) => `<button type="button" class="swatch ${c ? `c-${c}` : 'none'} ${(f.color ?? null) === c ? 'on' : ''}" data-color="${c ?? ''}" title="${c ? COLOR_NAMES[c] : 'no color'}"></button>`).join('')}
      </div></div>
      ${check('global', 'Available in all projects', f.global)}
      <details class="ssh" ${f.sshHost ? 'open' : ''}>
        <summary>SSH tunnel</summary>
        <p class="muted">Host as in a terminal: an alias from ~/.ssh/config or an address. The database host above is as seen from the SSH server (e.g. 127.0.0.1).</p>
        <div class="ffrow">${input('sshHost', 'SSH host', f.sshHost, 'placeholder="e.g. my-server"')}${input('sshPort', 'Port', f.sshPort, 'placeholder="22" inputmode="numeric"')}</div>
        <div class="ffrow">${input('sshUser', 'SSH user', f.sshUser, 'placeholder="from ~/.ssh/config"')}${input('sshKey', 'Key file', f.sshKey, 'placeholder="~/.ssh/id_ed25519 (optional)"')}</div>
      </details>
      ${c.error ? `<div class="error">${esc(c.error)}</div>` : ''}
      ${c.result ? `<div class="notice">${esc(c.result)}</div>` : ''}
      <p class="muted security">${secretsNote()}</p>
    </div>
    <div class="footer">
      <button id="connTest" ${c.testing ? 'disabled' : ''}>${c.testing ? 'Connecting…' : 'Test connection'}</button>
      <span class="spacer"></span>
      ${f.id ? `<button id="connDelete" class="danger">${c.confirmDelete ? 'Really delete?' : 'Delete'}</button>` : ''}
      <button id="connSave" class="primary">Save</button>
    </div>`
}

function secretsNote() {
  const p = state.conn.secrets
  if (p === 'os-keyring') return '🔐 The password goes to Orca\'s encrypted secrets (key in the macOS keychain). Other settings are stored unencrypted, for your account only. SSH keys stay in ~/.ssh.'
  if (p === 'unavailable') return '⚠️ Orca cannot encrypt secrets here: the password cannot be saved, and the connection asks for it on every test.'
  return 'The password goes to Orca\'s encrypted secrets, not to the settings file.'
}

async function loadSecretsStatus() {
  try {
    state.conn.secrets = (await request('secrets.status')).protection
  } catch {
    state.conn.secrets = 'unknown'
  }
  render()
}

async function refreshProfiles() {
  state.profiles = await request('profiles.list')
}

async function connAction(action) {
  const c = state.conn
  const f = c.form
  c.error = null
  c.result = null
  if (action === 'test') {
    c.testing = true
    render()
    try {
      const r = await request('profiles.test', { profile: formToProfile(f), password: formPassword(f) }, 60000)
      c.result = `Connected in ${r.ms} ms · ${r.version}`
    } catch (e) {
      c.error = errText(e)
    } finally {
      c.testing = false
      render()
    }
    return
  }
  if (action === 'save') {
    try {
      const { id } = await request('profiles.save', { profile: formToProfile(f), password: formPassword(f) })
      await refreshProfiles()
      c.form = null
      // A new connection is what the person wants to look at next
      if (!f.id) {
        switchSeq++
        await switchProject(`@${id}`)
        state.tab = 'tables'
      }
      render()
    } catch (e) {
      c.error = errText(e)
      render()
    }
    return
  }
  if (action === 'delete') {
    if (!c.confirmDelete) {
      c.confirmDelete = true
      render()
      return
    }
    await request('profiles.delete', { id: f.id })
    await refreshProfiles()
    sessions.delete(`@${f.id}`)
    c.form = null
    c.confirmDelete = false
    if (state.project === `@${f.id}`) await switchProject(workspaceSource()?.name ?? null)
    render()
  }
}

function resultGrid(res) {
  const clipped = new Set((res.clipped ?? []).map(([a, b]) => `${a}:${b}`))
  return `<table class="grid"><thead><tr><th class="rownum">#</th>${res.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${res.rows.map((row, r) =>
    `<tr><td class="rownum">${r + 1}</td>${row.map((v, ci) => {
      const isNull = v === null
      const cls = [isNull ? 'null' : '', clipped.has(`${r}:${ci}`) ? 'clipped' : ''].join(' ')
      return `<td class="${cls}" title="${isNull ? 'NULL' : esc(String(v).slice(0, 2000))}">${isNull ? 'NULL' : esc(String(v).slice(0, 300).replace(/\n/g, '↵'))}</td>`
    }).join('')}</tr>`).join('')}</tbody></table>`
}

function sqlResultHtml(s) {
  if (s.error) return `<div class="error">${esc(s.error)}</div>`
  if (s.result?.kind === 'rows') {
    const r = s.result
    const n = r.shown ?? r.rows.length
    const cut = r.partial ? ` · ${fmt(r.rows.length)} shown after returning to the tab, run again for the rest` : ''
    return `<div class="bar muted">${fmt(n)} ${rowsWord(n)}${r.truncated ? ' (first 500 shown)' : ''} · ${r.ms} ms${cut}</div>
      <div class="gridwrap">${resultGrid(s.result)}</div>`
  }
  if (s.result?.kind === 'command') {
    return `<div class="notice">${esc(s.result.command)}: ${fmt(s.result.rowCount)} ${rowsWord(s.result.rowCount)} ·${s.result.ms} ms</div>`
  }
  return ''
}

const sqlConfirmHtml = (s) => (s.confirm
  ? `<div class="notice">This query may change or delete a lot of data (${esc(s.confirm.reason)}). <button id="confirmSql" class="danger">Run anyway</button> <button id="cancelSql">Cancel</button></div>`
  : '')

/** Tab: a compact SQL editor above the list or the grid. */
function sqlBoxHtml() {
  const s = state.sql
  return `
    <div class="sqlbox">
      <div id="sqlEditorHost" class="editor-host compact"></div>
      <button id="runSql" class="primary" title="Run the selection or everything (⌘↩)" ${s.running ? 'disabled' : ''}>${s.running ? '…' : '▶ SQL'}</button>
    </div>
    ${sqlConfirmHtml(s)}`
}

/** Tab: the query result takes the place of the list or the grid until closed. */
const hasSqlResult = () => Boolean(state.sql.result || state.sql.error)
function sqlResultPane() {
  return `
    <div class="sqlresult">
      <div class="bar"><span class="title">Query result</span><span class="spacer"></span><button id="sqlClose" class="icon" title="Close result">×</button></div>
      <div class="result">${sqlResultHtml(state.sql)}</div>
    </div>`
}

function sqlView() {
  const s = state.sql
  if (!state.project) return '<div class="empty">Choose a database.</div>'
  const result = sqlResultHtml(s)
  return `
    <div class="sql">
      <div id="sqlEditorHost" class="editor-host"></div>
      <div class="bar">
        <button id="runSql" class="primary" ${s.running ? 'disabled' : ''}>${s.running ? 'Running…' : 'Run'}</button>
        <span class="muted">auto-commit</span>
      </div>
      ${sqlConfirmHtml(s)}
      <div class="result">${result}</div>
      ${s.history.length ? `<div class="history"><div class="bar muted">History</div>${s.history.map((h, i) => `<div class="item" data-history="${i}" title="${esc(h)}">${esc(h.replace(/\s+/g, ' ').slice(0, 200))}</div>`).join('')}</div>` : ''}
    </div>`
}

// ---------- SQL editor (one CodeMirror instance, moved into the console on each render) ----------

let sqlEditor = null
let sqlBound = { sql: null, project: null, schema: null }
let saveTimer = null

function syncSqlEditor() {
  const host = $('#sqlEditorHost')
  if (!host) return
  if (!sqlEditor) {
    sqlEditor = createSqlEditor({
      doc: state.sql.text,
      placeholder: 'SELECT … (⌘/Ctrl+Enter runs the selection or everything, Ctrl+Space completes)',
      onRun: (q) => { runSql(false, q) },
      onChange: (doc) => {
        state.sql.text = doc
        if (MODE === 'table' && restoring) sqlTypedWhileRestoring = true
        if (MODE === 'table') return saveTabState()
        clearTimeout(saveTimer)
        const project = state.project
        saveTimer = setTimeout(() => { if (project) save(`sql:${project}`, doc) }, 500)
      }
    })
    window.__sqlEditor = sqlEditor // test hook
  }
  if (sqlEditor.dom.parentElement !== host) host.appendChild(sqlEditor.dom)
  // Another project's console: its own text, dialect and completion
  if (sqlBound.sql !== state.sql) {
    sqlBound.sql = state.sql
    sqlEditor.setText(state.sql.text)
  }
  if (state.info && (sqlBound.project !== state.project || sqlBound.schema !== state.schema)) {
    sqlBound.project = state.project
    sqlBound.schema = state.schema
    sqlEditor.setDialect(state.info.type, state.schema ?? {})
  }
}

function afterRender() {
  syncSqlEditor()
  if (state.sel && $('#gridwrap')) paintSelection()
  // Database tab: ready to type a table name as soon as the list is in
  if (state.picker && state.tables.length && !state.pickerFocused) {
    state.pickerFocused = true
    // The frame itself must take focus from Orca's window first, or Cmd+F stays with Orca
    window.focus()
    $('#tableFilter')?.focus()
  }
  const ed = $('#cellEditor')
  if (ed) {
    ed.focus()
    ed.select()
    ed.style.height = Math.min(200, ed.scrollHeight + 4) + 'px'
  }
}

// ---------- editing ----------

async function startEdit(rowKey, ci) {
  const d = state.data
  const col = d.columns[ci]
  if (!editable(col)) return
  if (!rowKey.startsWith('n') && d.pending.deletes.has(Number(rowKey))) return
  if (!rowKey.startsWith('n') && d.clipped.has(`${rowKey}:${ci}`)) {
    try {
      await fullValue(Number(rowKey), ci)
    } catch (e) {
      d.error = errText(e)
      render()
      return
    }
  }
  state.editing = { r: rowKey, c: ci }
  state.sel = { r: rowKey, c: ci }
  render()
}

function finishEdit(commit, valueOverride) {
  const ed = state.editing
  if (!ed) return
  state.editing = null
  if (commit) {
    const el = $('#cellEditor')
    const value = valueOverride !== undefined ? valueOverride : el ? el.value : null
    const before = currentValue(ed.r, ed.c)
    // An untouched empty editor on a NULL cell keeps NULL
    if (!(valueOverride === undefined && (before === null || before === undefined) && value === '')) setValue(ed.r, ed.c, value)
  }
  render()
}

// ---------- SQL ----------

function riskyReason(sql) {
  const s = sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  if (/\b(drop|truncate)\b/i.test(s)) return 'DROP/TRUNCATE'
  for (const stmt of s.split(';')) {
    if (/^\s*(delete|update)\b/i.test(stmt) && !/\bwhere\b/i.test(stmt)) return 'DELETE/UPDATE without WHERE'
  }
  return null
}

async function runSql(force = false, query = null) {
  const s = state.sql
  if (sqlEditor) s.text = sqlEditor.getText()
  const sql = (query ?? (force && s.confirm ? s.confirm.sql : sqlEditor ? sqlEditor.selectionOrAll() : s.text)).trim()
  if (!sql || !state.project) return
  const reason = riskyReason(sql)
  if (reason && !force) {
    s.confirm = { sql, reason }
    render()
    return
  }
  s.confirm = null
  s.running = true
  s.error = null
  s.ran = sql
  render()
  const project = state.project
  try {
    s.result = await request('db.run', { project, sql }, 120000)
    s.history = [sql, ...s.history.filter((h) => h !== sql)].slice(0, HISTORY_MAX)
    save(`history:${project}`, s.history)
  } catch (e) {
    s.result = null
    s.error = errText(e)
  } finally {
    s.running = false
    if (MODE === 'table') saveTabState()
    else save(`sql:${project}`, s.text)
    render()
  }
}

// ---------- events ----------

let searchTimer = null

document.addEventListener('click', async (ev) => {
  const t = ev.target
  if (!(t instanceof Element)) return
  const tab = t.closest('.tab')
  if (tab) {
    state.tab = tab.dataset.tab
    render()
    return
  }
  if (t.closest('#refresh')) {
    if (!guardPending()) return
    if (state.project) await request('db.reconnect', { project: state.project }).catch(() => undefined)
    await loadProjects()
    return
  }
  if (t.closest('#toList') && await navigateBack()) return
  if (t.closest('#toList') && state.picker) {
    backToList()
    return
  }
  if (t.closest('#toList')) {
    try {
      await request('database.open')
    } catch (e) {
      state.notice = `Could not open the table list: ${errText(e)}`
      render()
    }
    return
  }
  if (t.closest('#pickerAll')) {
    state.pickerAll = !state.pickerAll
    render()
    return
  }
  if (t.closest('#pickerBack')) {
    state.project = null
    state.info = null
    state.tables = []
    render()
    return
  }
  const projectItem = t.closest('.item[data-project]')
  if (projectItem) {
    await selectProject(projectItem.dataset.project)
    return
  }
  const twisty = t.closest('[data-twisty]')
  if (twisty) {
    const row = twisty.closest('.item')
    const tbl = state.tables.find((x) => x.schema === row.dataset.schema && x.name === row.dataset.name)
    if (tbl) {
      state.cursor = Number(row.dataset.index)
      await toggleTree(tbl)
    }
    return
  }
  const ref = t.closest('[data-open-table]')
  if (ref) {
    ev.preventDefault()
    const tbl = state.tables.find((x) => x.schema === ref.dataset.openSchema && x.name === ref.dataset.openTable) ??
      { schema: ref.dataset.openSchema, name: ref.dataset.openTable, kind: 'table', estimatedRows: 0 }
    await openTableTab(tbl)
    return
  }
  if (t.closest('#modeData') || t.closest('#modeStructure')) {
    const d = state.data
    d.mode = t.closest('#modeStructure') ? 'structure' : 'data'
    render()
    if (d.mode === 'structure') {
      await loadStructure(d.schema, d.table)
      render()
    }
    return
  }
  const item = t.closest('#tableList .item')
  if (item) {
    const newTab = ev.metaKey || ev.ctrlKey
    state.cursor = Number(item.dataset.index)
    const tbl = state.tables.find((x) => x.schema === item.dataset.schema && x.name === item.dataset.name)
    if (tbl) await showTable(tbl, newTab)
    return
  }
  if (t.closest('#back')) {
    if (!guardPending()) return
    state.view = 'tables'
    state.data = null
    state.notice = null
    render()
    return
  }
  if (t.closest('#reload') && state.data?.mode === 'structure') {
    state.structures.delete(`${state.data.schema}.${state.data.table}`)
    await loadStructure(state.data.schema, state.data.table)
    render()
    return
  }
  if (t.closest('#reload')) {
    if (!guardPending()) return
    await loadRows()
    return
  }
  if (t.closest('#applyWhere')) {
    if (!guardPending()) return
    state.data.where = $('#where').value
    state.data.page = 0
    await loadRows()
    return
  }
  if (t.closest('#prev') || t.closest('#next')) {
    if (!guardPending()) return
    state.data.page += t.closest('#next') ? 1 : -1
    await loadRows()
    return
  }
  const th = t.closest('th[data-sort]')
  if (th) {
    if (!guardPending()) return
    const col = state.data.columns[Number(th.dataset.sort)].name
    const o = state.data.orderBy
    state.data.orderBy = !o || o.column !== col ? { column: col, dir: 'asc' } : o.dir === 'asc' ? { column: col, dir: 'desc' } : null
    state.data.page = 0
    await loadRows()
    return
  }
  const fkLink = t.closest('.fk-link')
  if (fkLink) {
    const td = fkLink.closest('td')
    await followFk(td.dataset.r, Number(fkLink.dataset.fk))
    return
  }
  const fkRecord = t.closest('[data-fk-record]')
  if (fkRecord) {
    ev.preventDefault()
    const rowKey = state.record.kind === 'insert' ? `n${state.record.index}` : String(state.record.index)
    await followFk(rowKey, Number(fkRecord.dataset.fkRecord))
    return
  }
  const refLink = t.closest('[data-ref]')
  if (refLink) {
    ev.preventDefault()
    await followReference(String(state.record.index), Number(refLink.dataset.ref))
    return
  }
  const recordCell = t.closest('td[data-record]')
  if (recordCell) {
    if (state.editing) finishEdit(true)
    const key = recordCell.dataset.record
    state.record = key.startsWith('n') ? { kind: 'insert', index: Number(key.slice(1)) } : { kind: 'row', index: Number(key) }
    state.view = 'record'
    render()
    return
  }
  const cell = t.closest('td[data-c]')
  if (cell && !cell.classList.contains('editing')) {
    if (state.editing) finishEdit(true)
    state.sel = { r: cell.dataset.r, c: Number(cell.dataset.c) }
    if (!ev.shiftKey || !state.anchor) state.anchor = { ...state.sel }
    paintSelection()
    return
  }
  if (t.closest('#addRow')) {
    state.data.pending.inserts.push({})
    state.record = { kind: 'insert', index: state.data.pending.inserts.length - 1 }
    state.view = 'record'
    render()
    return
  }
  if (t.closest('#submit')) return submit()
  if (t.closest('#revert')) return revert()
  if (t.closest('#recordBack')) {
    state.view = 'data'
    state.record = null
    render()
    return
  }
  if (t.closest('#toggleDelete')) {
    const r = state.record.index
    const del = state.data.pending.deletes
    if (del.has(r)) del.delete(r)
    else del.add(r)
    render()
    return
  }
  if (t.closest('#dropInsert')) {
    state.data.pending.inserts.splice(state.record.index, 1)
    state.view = 'data'
    state.record = null
    render()
    return
  }
  const nul = t.closest('button[data-null]')
  if (nul) {
    const rowKey = state.record.kind === 'insert' ? `n${state.record.index}` : String(state.record.index)
    setValue(rowKey, Number(nul.dataset.null), null)
    render()
    return
  }
  if (t.closest('#connNew')) {
    state.conn = { form: newProfileForm(), testing: false, result: null, error: null, confirmDelete: false, secrets: state.conn.secrets }
    render()
    if (!state.conn.secrets) loadSecretsStatus()
    return
  }
  const connItem = t.closest('[data-conn]')
  if (connItem) {
    const p = state.profiles.find((x) => x.id === connItem.dataset.conn)
    if (p) state.conn = { form: profileToForm(p), testing: false, result: null, error: null, confirmDelete: false, secrets: state.conn.secrets }
    render()
    if (!state.conn.secrets) loadSecretsStatus()
    return
  }
  if (t.closest('#connCancel')) {
    state.conn.form = null
    render()
    return
  }
  const swatch = t.closest('.swatch')
  if (swatch && state.conn.form) {
    state.conn.form.color = swatch.dataset.color || null
    render()
    return
  }
  if (t.closest('#connTest')) return connAction('test')
  if (t.closest('#connSave')) return connAction('save')
  if (t.closest('#connDelete')) return connAction('delete')
  if (t.closest('#sqlClose')) {
    const changed = state.sql.result?.kind === 'command'
    state.sql.result = null
    state.sql.error = null
    state.sql.ran = null
    render()
    if (changed && state.data && state.view === 'data') await loadRows()
    return
  }
  if (t.closest('#runSql')) return runSql()
  if (t.closest('#confirmSql')) return runSql(true)
  if (t.closest('#cancelSql')) {
    state.sql.confirm = null
    render()
    return
  }
  const hist = t.closest('[data-history]')
  if (hist) {
    state.sql.text = state.sql.history[Number(hist.dataset.history)]
    sqlEditor?.setText(state.sql.text)
    sqlEditor?.focus()
  }
})

document.addEventListener('dblclick', (ev) => {
  const cell = ev.target instanceof Element && ev.target.closest('td[data-c]')
  if (cell && !cell.classList.contains('editing')) startEdit(cell.dataset.r, Number(cell.dataset.c))
})

document.addEventListener('focusin', async (ev) => {
  // Record view: load the full value of a clipped field before it can be edited
  const ta = ev.target
  if (!(ta instanceof HTMLTextAreaElement) || ta.dataset.field === undefined || state.record?.kind !== 'row') return
  const ci = Number(ta.dataset.field)
  if (state.data.clipped.has(`${state.record.index}:${ci}`)) {
    try {
      await fullValue(state.record.index, ci)
      render()
      $(`textarea[data-field="${ci}"]`)?.focus()
    } catch (e) {
      state.data.error = errText(e)
      render()
    }
  }
})

document.addEventListener('change', async (ev) => {
  const t = ev.target
  if (syncFormField(t)) {
    if (t.id === 'cf-type') render()
    return
  }
  if (t.id === 'project') {
    switchSeq++
    await switchProject(t.value || null)
  } else if (t.id === 'copyAs') {
    const format = t.value
    t.value = ''
    if (format) await copyAs(format)
  } else if (t.id === 'pageSize') {
    if (!guardPending()) return
    state.data.pageSize = Number(t.value)
    state.data.page = 0
    save('pageSize', state.data.pageSize)
    await loadRows()
  } else if (t instanceof HTMLTextAreaElement && t.dataset.field !== undefined && state.record) {
    const rowKey = state.record.kind === 'insert' ? `n${state.record.index}` : String(state.record.index)
    const ci = Number(t.dataset.field)
    const before = currentValue(rowKey, ci)
    if (!((before === null || before === undefined) && t.value === '')) setValue(rowKey, ci, t.value)
    render()
  }
})

function syncFormField(t) {
  if (!state.conn.form || !t.id?.startsWith('cf-')) return false
  const key = t.id.slice(3)
  state.conn.form[key] = t.type === 'checkbox' ? t.checked : t.value
  return true
}

document.addEventListener('input', (ev) => {
  const t = ev.target
  if (syncFormField(t)) return
  if (t.id === 'tableFilter') {
    state.tableFilter = t.value
    state.cursor = 0
    const pos = t.selectionStart
    render()
    const f = $('#tableFilter')
    f.focus()
    f.setSelectionRange(pos, pos)
  } else if (t.id === 'search') {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(async () => {
      if (!guardPending()) return
      state.data.search = t.value
      state.data.page = 0
      await loadRows()
      const s = $('#search')
      s.focus()
      s.setSelectionRange(s.value.length, s.value.length)
    }, 400)
  } else if (t.id === 'cellEditor') {
    t.style.height = 'auto'
    t.style.height = Math.min(200, t.scrollHeight + 4) + 'px'
  }
})

document.addEventListener('keydown', async (ev) => {
  const t = ev.target
  const mod = ev.metaKey || ev.ctrlKey
  // Cmd/Ctrl+F or "/": the search of whatever is shown (table list filter, data search). Inside Orca
  // Cmd+F stays with Orca's own find, which takes it before plugin frames see it; "/" always works
  // The SQL editor (CodeMirror) is a contenteditable: its keys (Enter accepts a completion, arrows
  // move in the text) belong to it, never to the table list or the grid
  const typing = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement ||
    (t instanceof HTMLElement && t.isContentEditable)
  const slash = ev.key === '/' && !mod && !ev.altKey && !typing
  if ((slash || (mod && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'f')) && t.id !== 'cellEditor') {
    const target = $('#tableFilter') ?? $('#search')
    if (target) {
      ev.preventDefault()
      target.focus()
      target.select()
      return
    }
  }
  if (t.id === 'cellEditor') {
    if (ev.key === 'Escape') { ev.preventDefault(); finishEdit(false) }
    else if (ev.key === 'Enter' && !ev.shiftKey && !mod) { ev.preventDefault(); finishEdit(true) }
    else if (ev.key === 'Backspace' && mod) { ev.preventDefault(); finishEdit(true, null) }
    return
  }
  // Table list, PhpStorm speed-search style: typing filters, arrows move, Enter opens, → / ← structure
  const inList = $('#tableList') && (t.id === 'tableFilter' || !typing)
  if (inList && ['ArrowDown', 'ArrowUp', 'Enter', 'ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp'].includes(ev.key)) {
    const items = visibleTables()
    const cur = items[state.cursor]
    // In the filter, ← / → move the caret unless it is at the end
    const caretAtEnd = t.id !== 'tableFilter' || t.selectionStart === t.value.length
    if ((ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') && !caretAtEnd) return
    ev.preventDefault()
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 15, PageUp: -15 }[ev.key]
    if (step) {
      state.cursor = Math.min(Math.max(0, state.cursor + step), Math.max(0, items.length - 1))
      document.querySelectorAll('#tableList .item.cursor').forEach((x) => x.classList.remove('cursor'))
      const el = document.querySelector(`#tableList .item[data-index="${state.cursor}"]`)
      el?.classList.add('cursor')
      el?.scrollIntoView({ block: 'nearest' })
    } else if (cur && ev.key === 'Enter') await showTable(cur, mod)
    else if (cur && ev.key === 'ArrowRight') await toggleTree(cur, true)
    else if (cur && ev.key === 'ArrowLeft') await toggleTree(cur, false)
    return
  }
  // Typing anywhere in the panel goes to the table filter
  if ($('#tableFilter') && t === document.body && ev.key.length === 1 && !mod && !ev.altKey) {
    $('#tableFilter').focus()
    return
  }
  if (t.id === 'where' && ev.key === 'Enter') {
    ev.preventDefault()
    $('#applyWhere').click()
    return
  }
  if (mod && ev.key === 's' && state.data && pendingCount()) {
    ev.preventDefault()
    await submit()
    return
  }
  // Grid keyboard: Enter/F2 edits the selected cell, Cmd+C copies it
  if (state.sel && state.view === 'data' && !typing) {
    if (ev.key === 'Enter' || ev.key === 'F2') {
      ev.preventDefault()
      await startEdit(state.sel.r, state.sel.c)
    } else if (mod && (ev.key === 'b' || ev.key === 'ArrowDown')) {
      ev.preventDefault()
      followFk(state.sel.r, state.sel.c)
    } else if (mod && ev.key === 'c') {
      ev.preventDefault()
      await copySelection()
    } else if (ev.key.startsWith('Arrow') || ev.key === 'Tab') {
      ev.preventDefault()
      if (ev.key === 'Tab') moveSelection(ev.shiftKey ? 'ArrowLeft' : 'ArrowRight')
      else moveSelection(ev.key, ev.shiftKey)
    } else if (ev.key === 'Escape') {
      state.sel = null
      state.anchor = null
      paintSelection()
    }
  }
})

/** Grid: arrows move the selected cell over loaded rows (new rows on top keep their keys). */
function moveSelection(key, extend = false) {
  const d = state.data
  const keys = [...d.pending.inserts.map((_, i) => `n${i}`), ...d.rows.map((_, i) => String(i))]
  let r = keys.indexOf(state.sel.r)
  let c = state.sel.c
  if (key === 'ArrowDown') r = Math.min(keys.length - 1, r + 1)
  if (key === 'ArrowUp') r = Math.max(0, r - 1)
  if (key === 'ArrowRight') c = Math.min(d.columns.length - 1, c + 1)
  if (key === 'ArrowLeft') c = Math.max(0, c - 1)
  state.sel = { r: keys[r], c }
  if (!extend || !state.anchor) state.anchor = { ...state.sel }
  paintSelection()
  document.querySelector(`#gridwrap td[data-r="${keys[r]}"][data-c="${c}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

// ---------- range selection and "Copy as…" ----------

const rowKeys = (d) => [...d.pending.inserts.map((_, i) => `n${i}`), ...d.rows.map((_, i) => String(i))]

/** Selected rectangle: row keys and column indexes; one cell when there is no anchor. */
function selectionRange() {
  const d = state.data
  if (!d || !state.sel) return null
  const keys = rowKeys(d)
  const a = state.anchor ?? state.sel
  const r1 = keys.indexOf(a.r)
  const r2 = keys.indexOf(state.sel.r)
  if (r1 < 0 || r2 < 0) return null
  const [rs, re] = r1 <= r2 ? [r1, r2] : [r2, r1]
  const [cs, ce] = a.c <= state.sel.c ? [a.c, state.sel.c] : [state.sel.c, a.c]
  return { rows: keys.slice(rs, re + 1), cols: Array.from({ length: ce - cs + 1 }, (_, i) => cs + i) }
}

function paintSelection() {
  document.querySelectorAll('td.sel, td.inrange').forEach((x) => x.classList.remove('sel', 'inrange'))
  const range = selectionRange()
  if (!range) return
  const multi = range.rows.length > 1 || range.cols.length > 1
  if (multi) {
    for (const r of range.rows) for (const c of range.cols) {
      document.querySelector(`#gridwrap td[data-r="${r}"][data-c="${c}"]`)?.classList.add('inrange')
    }
  }
  document.querySelector(`#gridwrap td[data-r="${state.sel.r}"][data-c="${state.sel.c}"]`)?.classList.add('sel')
}

/** Clipboard from a sandboxed frame: the async API, else the old copy command. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

const plain = (v) => (v === null || v === undefined ? '' : v)

/** Rows to copy: the selected ones, or the whole page. Values include pending edits. */
function copyRows() {
  const d = state.data
  const range = selectionRange()
  const keys = range ? range.rows : rowKeys(d)
  return keys.filter((k) => k.startsWith('n') || !d.pending.deletes.has(Number(k)))
    .map((k) => d.columns.map((_, ci) => currentValue(k, ci) ?? null))
}

function formatRows(format) {
  const d = state.data
  const cols = d.columns.map((c) => c.name)
  const rows = copyRows()
  const table = state.info?.type === 'postgres' ? `${quoteIdent(d.schema)}.${quoteIdent(d.table)}` : quoteIdent(d.table)
  switch (format) {
    case 'insert':
      return `INSERT INTO ${table} (${cols.map(quoteIdent).join(', ')}) VALUES\n` +
        rows.map((r) => `  (${r.map(quoteValue).join(', ')})`).join(',\n') + ';'
    case 'update': {
      const pk = d.columns.map((c, i) => (c.pk ? i : -1)).filter((i) => i >= 0)
      if (!pk.length) throw new Error('The table has no primary key: UPDATE cannot identify rows.')
      return rows.map((r) => `UPDATE ${table} SET ${cols.map((c, i) => (pk.includes(i) ? null : `${quoteIdent(c)} = ${quoteValue(r[i])}`)).filter(Boolean).join(', ')} WHERE ${pk.map((i) => `${quoteIdent(cols[i])} = ${quoteValue(r[i])}`).join(' AND ')};`).join('\n')
    }
    case 'json':
      return JSON.stringify(rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), null, 2)
    case 'csv': {
      const cell = (v) => (v === null ? '' : /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
      return [cols, ...rows].map((r) => r.map(cell).join(',')).join('\n')
    }
    case 'tsv':
      return [cols, ...rows].map((r) => r.map((v) => plain(v).replace(/[\t\n\r]/g, ' ')).join('\t')).join('\n')
    case 'markdown': {
      const cell = (v) => (v === null ? 'NULL' : v.replace(/\|/g, '\\|').replace(/\n/g, ' '))
      return [`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n')
    }
  }
  return ''
}

const FORMAT_LABEL = { insert: 'INSERT', update: 'UPDATE', json: 'JSON', csv: 'CSV', tsv: 'TSV', markdown: 'Markdown' }

async function copyAs(format) {
  let text
  try {
    text = formatRows(format)
  } catch (e) {
    state.notice = errText(e)
    render()
    return
  }
  const n = copyRows().length
  const ok = await copyText(text)
  state.notice = ok ? `Copied ${n} ${rowsWord(n)} as ${FORMAT_LABEL[format]}.` : 'Could not copy to the clipboard.'
  window.__lastCopy = text // test hook
  render()
}

/** Cmd+C on cells: one value as is, a range as tab-separated lines. */
async function copySelection() {
  const range = selectionRange()
  if (!range) return
  const text = range.rows.map((r) => range.cols.map((c) => plain(currentValue(r, c)).replace(/[\t\n\r]/g, ' ')).join('\t')).join('\n')
  const single = range.rows.length === 1 && range.cols.length === 1
  const v = currentValue(state.sel.r, state.sel.c)
  window.__lastCopy = single ? (v === null || v === undefined ? 'NULL' : v) : text
  await copyText(window.__lastCopy)
}

document.addEventListener('focusout', (ev) => {
  if (ev.target.id === 'cellEditor' && state.editing) finishEdit(true)
})

if (MODE !== 'table') render()
// Orca gives a plugin tab the keyboard only after a click inside it. In the table list that first
// click (anywhere) lands in the search, so typing, arrows and Enter work right away
document.addEventListener('pointerdown', (ev) => {
  const t = ev.target
  // The SQL editor (CodeMirror) is a contenteditable, not a textarea: a click there keeps its focus
  if (!(t instanceof Element) || t.closest('input, textarea, select, button, a, summary, [data-twisty], [contenteditable], .sqlbox, .gridwrap, .record')) return
  if (!$('#tableList') || state.view === 'data' || state.view === 'record') return
  // Focus after the press is handled, so the click itself still reaches the list
  setTimeout(() => { if (document.activeElement?.id !== 'tableFilter') $('#tableFilter')?.focus() }, 0)
})

document.addEventListener('scroll', (ev) => { if (ev.target.id === 'gridwrap') saveTabState() }, true)

window.addEventListener('focus', () => {
  const list = $('#tableList') && state.view !== 'data' && state.view !== 'record'
  const free = !document.activeElement || document.activeElement === document.body
  if (list && free) $('#tableFilter')?.focus()
})

if (MODE === 'table') {
  window.focus()
  orca.document.onDidChange((doc) => { openPointer(doc) })
} else loadProjects().then(() => {
  // Follow the focused workspace like terminals and the browser do; the first event is the current one
  try {
    orca.on('workspace.changed', ({ context }) => { onWorkspaceChanged(context) })
  } catch (e) {
    console.warn('workspace events unavailable', e)
  }
})
