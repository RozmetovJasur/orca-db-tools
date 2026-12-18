// Table data: paging, filtering, sorting and editing. Edits stay pending until Submit writes them in
// one transaction, as in PhpStorm.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { Cell, CellEdit, RowKey, RowsAnswer, SortKey, TableChanges, TableStructure, TabSpec } from '../src/protocol'
import { ident, literal } from '../src/sqltext'
import { Btn, confirmDialog, dialog, ErrorBox, Icon, Sep, showMenu, Spacer, Spinner, Split, toast, attempt, type MenuItems } from './components'
import { copyText, errText, fmt, fmtBytes, fmtMs, isBinary, isBool, MOD, mod, openTab, plural, req, load, save } from './core'
import { boxed, COPY_FORMATS, copyAs, rememberCopy, unboxed, type CopyFormat } from './copyas'
import { goToTable } from './explorer'
import { exportDialog } from './export'
import { Grid, rect, selectionInfo, type GridApi, type GridCell, type GridColumn, type Selection } from './grid'
import { ValuePane } from './value'
import type { ViewProps } from './views'

const PAGE_SIZES = [100, 500, 1000, 5000]
type Pending = { updates: Map<number, Record<string, CellEdit>>; deletes: Set<number>; inserts: Array<Record<string, CellEdit>> }
const none = (): Pending => ({ updates: new Map(), deletes: new Set(), inserts: [] })
type SavedPending = { updates: Array<{ key: RowKey; set: Record<string, CellEdit> }>; deletes: RowKey[]; inserts: Array<Record<string, CellEdit>> }

type Model = {
  data: RowsAnswer | null
  pending: Pending
  page: number
  pageSize: number
  where: string
  orderText: string
  orderBy: SortKey[]
  search: string
  widths: Record<string, number>
  hidden: string[]
}

// Where "Back" leads after following a foreign key; lives as long as the page
let trail: TabSpec[] = []

export function TableView({ spec, info, tab, saved, remember, go }: ViewProps<'table'>) {
  const s = saved as (Partial<Omit<Model, 'data' | 'pending'>> & { pending?: SavedPending; trail?: TabSpec[]; record?: boolean; pane?: boolean; paneSize?: number; scroll?: { top: number; left: number }; cache?: { data: RowsAnswer; structure: TableStructure | null } }) | null
  const m = useRef<Model>({
    data: s?.cache?.data ?? null, pending: none(), page: s?.page ?? 0, pageSize: s?.pageSize ?? 500, where: s?.where ?? spec.where ?? '', orderText: s?.orderText ?? '',
    orderBy: s?.orderBy ?? [], search: s?.search ?? '', widths: s?.widths ?? {}, hidden: s?.hidden ?? []
  }).current
  const [, bump] = useState(0)
  const draw = () => bump((n) => n + 1)
  const [structure, setStructure] = useState<TableStructure | null>(s?.cache?.structure ?? null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sel, setSel] = useState<Selection | null>(null)
  const [record, setRecord] = useState(Boolean(s?.record))
  const [pane, setPane] = useState(Boolean(s?.pane))
  const [paneSize, setPaneSize] = useState(s?.paneSize ?? 30)
  const [searching, setSearching] = useState(Boolean(s?.search))
  const [whereHistory, setWhereHistory] = useState<string[]>([])
  const grid = useRef<GridApi | null>(null)
  const scroll = useRef(s?.scroll ?? { top: 0, left: 0 })
  const seq = useRef(0)
  // Edits from before Orca reloaded the page, until the rows they belong to are here again
  const waiting = useRef<SavedPending | undefined>(s?.pending)
  /** Grows with every set of rows, so that nothing open over the old ones lands on the new. */
  const version = useRef(0)
  const loading = useRef(false)
  if (s?.trail && !trail.length) trail = s.trail

  const d = m.data
  const all = d?.columns ?? []
  // Columns on screen, as indexes into the answer's columns
  const shown = useMemo(() => all.map((_, i) => i).filter((i) => !m.hidden.includes(all[i].name)), [d, m.hidden])
  const isTable = spec.objectKind === 'table' || spec.objectKind === 'foreign'
  const readOnly = info.readOnly ? 'Read-only connection' : !isTable ? 'A view: its data comes from other tables' : d && !d.keyColumns.length ? 'No primary key or unique index, so rows cannot be told apart' : null
  const canInsert = isTable && !info.readOnly
  const rowsN = d?.rows.length ?? 0
  const count = rowsN + m.pending.inserts.length
  const countChanges = () => m.pending.deletes.size + m.pending.inserts.length + [...m.pending.updates.keys()].filter((r) => !m.pending.deletes.has(r)).length
  const changes = countChanges()

  // ---------- pending edits ----------

  const keyOf = (r: number): RowKey => { const x = m.data as RowsAnswer; return Object.fromEntries(x.keyColumns.map((k) => [k, x.rows[r][x.columns.findIndex((c) => c.name === k)]])) }
  const changeSet = (): TableChanges => ({
    updates: [...m.pending.updates].filter(([r]) => !m.pending.deletes.has(r)).map(([r, set]) => ({ key: keyOf(r), set })),
    deletes: [...m.pending.deletes].map((r) => ({ key: keyOf(r) })), inserts: m.pending.inserts
  })
  const savedPending = (): SavedPending | undefined => (waiting.current ? waiting.current : countChanges() && m.data ? { updates: changeSet().updates, deletes: [...m.pending.deletes].map(keyOf), inserts: m.pending.inserts } : undefined)
  const restorePending = (p: SavedPending | undefined) => {
    m.pending = none()
    if (!p || !d && !m.data) return
    const index = new Map((m.data as RowsAnswer).rows.map((row, r) => [JSON.stringify((m.data as RowsAnswer).keyColumns.map((k) => row[(m.data as RowsAnswer).columns.findIndex((c) => c.name === k)])), r]))
    const at = (k: RowKey) => index.get(JSON.stringify((m.data as RowsAnswer).keyColumns.map((x) => k[x])))
    let lost = 0
    for (const u of p.updates) { const r = at(u.key); if (r === undefined) lost++; else m.pending.updates.set(r, u.set) }
    for (const k of p.deletes) { const r = at(k); if (r === undefined) lost++; else m.pending.deletes.add(r) }
    m.pending.inserts = p.inserts
    if (lost) toast(`${plural(lost, 'pending change')} left out: the row is no longer on this page`, 'error')
  }

  // ---------- loading ----------

  const loadRows = async (keep?: SavedPending) => {
    const my = ++seq.current
    loading.current = true
    waiting.current = keep
    setBusy('Loading…'); setError(null)
    try {
      const estimate = structure?.rows ?? 0
      const filtered = Boolean(m.where.trim() || m.search.trim())
      const ask = { conn: spec.conn, schema: spec.schema, table: spec.name, where: m.where, search: m.search, orderBy: m.orderBy, orderText: m.orderText }
      const a = await req('data.rows', { ...ask, limit: m.pageSize, offset: m.page * m.pageSize, count: filtered || estimate < 500_000 })
      // Wide rows do not fit in one answer: fetch the rest of the page
      for (let more = a.cut; more && my === seq.current;) {
        const n = a.rows.length
        const b = await req('data.rows', { ...ask, limit: m.pageSize - n, offset: m.page * m.pageSize + n, count: false })
        a.clipped.push(...b.clipped.map(([r, c]): [number, number] => [r + n, c]))
        a.rows.push(...b.rows)
        a.ms += b.ms
        more = b.cut && b.rows.length > 0
      }
      if (my !== seq.current) return
      m.data = a
      version.current++
      waiting.current = undefined
      restorePending(keep)
      // The last row of the last page was deleted: show the page before
      if (!a.rows.length && m.page > 0) { m.page = a.total ? Math.max(0, Math.ceil(a.total / m.pageSize) - 1) : m.page - 1; return void loadRows(keep) }
    } catch (e) {
      if (my === seq.current) setError(errText(e))
    } finally {
      if (my === seq.current) { loading.current = false; setBusy(null); draw() }
    }
  }
  useEffect(() => {
    void (async () => {
      if (!s?.pageSize) m.pageSize = await load('pageSize', 500)
      setWhereHistory(await load(`where:${spec.conn}/${spec.schema}.${spec.name}`, []))
      const st = req('meta.table', { conn: spec.conn, schema: spec.schema, table: spec.name }).then(setStructure, () => undefined)
      if (!m.data) await st
      await loadRows(s?.pending)
      if (!s) grid.current?.focus()
    })()
  }, [])
  useEffect(() => {
    remember({
      page: m.page, pageSize: m.pageSize, where: m.where, orderText: m.orderText, orderBy: m.orderBy, search: m.search, widths: m.widths, hidden: m.hidden,
      pending: savedPending(), trail, record, pane, paneSize, scroll: scroll.current, cache: d && rowsN <= 1000 ? { data: d, structure } : undefined
    })
  })

  /** Pending edits belong to the rows on screen: settle them before those go away. True: go on. */
  const settle = async (): Promise<boolean> => {
    if (waiting.current) {
      // Their rows are still on the way, or never came (an error): the edits are there, only not on screen
      if (!(await confirmDialog('Pending changes', 'Changes you made before are waiting for their rows to load. Discard them?', 'Discard', true))) return false
      waiting.current = undefined
      return true
    }
    // Counted now: leaving a cell editor by clicking a button makes a change this very moment
    const changes = countChanges()
    if (!changes) return true
    const choice = await dialog<'submit' | 'discard'>('Pending changes', (close) => <>
      <div class="dialog-body">{plural(changes, 'changed row')} not submitted yet. Submit before leaving these rows?</div>
      <div class="dialog-foot"><Btn onClick={() => close()}>Stay here</Btn><Btn danger onClick={() => close('discard')}>Discard</Btn><Btn primary onClick={() => close('submit')}>Submit</Btn></div>
    </>)
    if (choice === 'discard') { m.pending = none(); return true }
    return choice === 'submit' ? submit(false) : false
  }
  const change = async (fn: () => void) => { if (await settle()) { fn(); await loadRows() } }

  const submit = async (reload = true): Promise<boolean> => {
    if (!countChanges() || loading.current || busy === 'Submitting…') return false
    setBusy('Submitting…'); setError(null)
    try {
      const r = await req('data.apply', { conn: spec.conn, schema: spec.schema, table: spec.name, changes: changeSet() })
      m.pending = none()
      toast([r.updated && `${fmt(r.updated)} updated`, r.inserted && `${fmt(r.inserted)} inserted`, r.deleted && `${fmt(r.deleted)} deleted`].filter(Boolean).join(', ') || 'Submitted')
      setBusy(null)
      if (reload) await loadRows()
      return true
    } catch (e) {
      setBusy(null)
      // Without an answer to COMMIT nobody knows; the worker says so in its own words
      setError(/^The connection was lost while saving/.test(errText(e)) ? errText(e) : `Nothing was saved, all changes were rolled back.\n${errText(e)}`)
      return false
    }
  }
  const preview = () => attempt(async () => {
    const { statements } = await req('data.preview', { conn: spec.conn, schema: spec.schema, table: spec.name, changes: changeSet() })
    const sql = statements.join('\n')
    const ok = await dialog<boolean>('SQL of the pending changes', (close) => <>
      <div class="dialog-body"><pre class="sql-preview">{sql}</pre></div>
      <div class="dialog-foot"><Btn icon="copy" onClick={async () => { if (await copyText(sql)) toast('SQL copied') }}>Copy</Btn><Spacer /><Btn onClick={() => close()}>Close</Btn><Btn primary onClick={() => close(true)}>Submit</Btn></div>
    </>, { wide: true })
    if (ok) await submit()
  })
  const revert = () => { m.pending = none(); version.current++; setError(null); draw() }

  // ---------- cells ----------

  const value = (r: number, ci: number): CellEdit | undefined => {
    const name = all[ci].name
    if (r >= rowsN) return m.pending.inserts[r - rowsN]?.[name]
    const set = m.pending.updates.get(r)
    return set && name in set ? set[name] : d?.rows[r]?.[ci]
  }
  const clippedCells = useMemo(() => new Set(d?.clipped.map(([r, c]) => `${r}:${c}`)), [d])
  const cellAt = (r: number, ci: number): GridCell => {
    const v = value(r, ci)
    const name = all[ci].name
    const edited = r >= rowsN ? name in (m.pending.inserts[r - rowsN] ?? {}) : name in (m.pending.updates.get(r) ?? {})
    if (typeof v === 'object' && v !== null) return { text: undefined, state: 'default' }
    // A new row shows what the database will fill in
    if (v === undefined) return { text: undefined, state: all[ci].hasDefault || all[ci].identity ? 'default' : undefined }
    return { text: v, state: edited && r < rowsN ? 'edited' : undefined, clipped: !edited && clippedCells.has(`${r}:${ci}`) }
  }
  const full = async (r: number, ci: number): Promise<Cell> => {
    const c = cellAt(r, ci)
    if (!c.clipped || !d) return c.text ?? null
    if (!d.keyColumns.length) throw new Error('Only the first 1000 characters are loaded, and without a key the rest cannot be fetched. Use the SQL console.')
    const { value: v } = await req('data.cell', { conn: spec.conn, schema: spec.schema, table: spec.name, column: all[ci].name, key: keyOf(r) })
    d.rows[r][ci] = v
    clippedCells.delete(`${r}:${ci}`)
    return v
  }
  const canEdit = (r: number, ci: number) => {
    const c = all[ci]
    // Not while rows are on their way: the edit would belong to the old ones
    if (!c || c.generated || isBinary(c.type) || busy === 'Submitting…' || loading.current) return false
    return r >= rowsN ? canInsert : !readOnly && !m.pending.deletes.has(r)
  }
  const put = (r: number, ci: number, v: CellEdit) => {
    const name = all[ci].name
    if (r >= rowsN) { m.pending.inserts[r - rowsN][name] = v; return }
    const set = { ...m.pending.updates.get(r) }
    // Typing the old value back takes the change away
    if (v === d?.rows[r][ci] && !clippedCells.has(`${r}:${ci}`)) delete set[name]
    else set[name] = v
    if (Object.keys(set).length) m.pending.updates.set(r, set)
    else m.pending.updates.delete(r)
  }
  const choices = (ci: number): string[] | null => (all[ci].enumValues?.length && !/^set\(/i.test(all[ci].type) ? all[ci].enumValues : isBool(all[ci].type) ? (info.type === 'postgres' ? ['t', 'f'] : ['1', '0']) : null)

  const cells = (x: Selection) => { const b = rect(x); const out: Array<{ r: number; ci: number }> = []; for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) out.push({ r, ci: shown[c] }); return out }
  const setSelected = (x: Selection, v: CellEdit) => { for (const { r, ci } of cells(x)) if (canEdit(r, ci)) put(r, ci, v); draw() }
  const revertSelected = (x: Selection) => {
    const b = rect(x)
    for (let r = b.r1; r <= b.r2; r++) {
      m.pending.deletes.delete(r)
      const set = m.pending.updates.get(r)
      if (!set) continue
      // Taking the change away, not writing the old value: what is on screen may be only its beginning
      for (let c = b.c1; c <= b.c2; c++) delete set[all[shown[c]].name]
      if (!Object.keys(set).length) m.pending.updates.delete(r)
    }
    draw()
  }
  const addRow = (from?: number) => {
    // The rows on their way would replace the pending set this row goes into
    if (loading.current) return
    const row: Record<string, CellEdit> = {}
    if (from !== undefined) all.forEach((c, ci) => { const v = value(from, ci); if (!c.pk && !c.generated && !c.identity && v !== undefined) row[c.name] = v })
    m.pending.inserts.push(row)
    draw()
    const c = Math.max(0, shown.findIndex((ci) => !all[ci].identity && !all[ci].generated && !(all[ci].pk && all[ci].hasDefault)))
    setTimeout(() => grid.current?.select({ r: rowsN + m.pending.inserts.length - 1, c }), 0)
  }
  const cloneRow = async () => {
    if (!sel) return
    // Cut values must be whole before they go into a new row
    await attempt(async () => { for (let ci = 0; ci < all.length; ci++) if (cellAt(sel.f.r, ci).clipped) await full(sel.f.r, ci); addRow(sel.f.r) })
  }
  const deleteRows = () => {
    if (!sel || loading.current || (readOnly && sel.f.r < rowsN)) return
    const b = rect(sel)
    const rows = Array.from({ length: b.r2 - b.r1 + 1 }, (_, i) => b.r1 + i)
    const existing = rows.filter((r) => r < rowsN)
    const restore = existing.length > 0 && existing.every((r) => m.pending.deletes.has(r))
    for (const r of existing) if (restore) m.pending.deletes.delete(r); else m.pending.deletes.add(r)
    const gone = new Set(rows.filter((r) => r >= rowsN).map((r) => r - rowsN))
    m.pending.inserts = m.pending.inserts.filter((_, i) => !gone.has(i))
    draw()
  }

  // ---------- filter, sort, navigation ----------

  const eq = (ci: number, v: Cell, not = false) => { const n = ident(info.type, all[ci].name); return v === null ? `${n} IS ${not ? 'NOT ' : ''}NULL` : `${n} ${not ? '<>' : '='} ${literal(info.type, v)}` }
  const addFilter = (cond: string) => change(() => { m.where = m.where.trim() ? `(${m.where.trim()}) AND ${cond}` : cond; m.page = 0 })
  const applyWhere = (text: string) => change(() => {
    m.where = text; m.page = 0
    if (text.trim()) { const h = [text.trim(), ...whereHistory.filter((x) => x !== text.trim())].slice(0, 20); setWhereHistory(h); save(`where:${spec.conn}/${spec.schema}.${spec.name}`, h) }
  })
  const sort = (c: number, add: boolean) => change(() => {
    const name = all[shown[c]].name
    const was = m.orderBy.find((o) => o.column === name)
    const next: SortKey[] = !was ? [{ column: name, dir: 'asc' }] : was.dir === 'asc' ? [{ column: name, dir: 'desc' }] : []
    m.orderBy = add ? [...m.orderBy.filter((o) => o.column !== name), ...next] : next
    m.orderText = ''
    m.page = 0
  })
  const fkOf = (ci: number) => structure?.foreignKeys.find((f) => f.columns.includes(all[ci].name))
  const follow = async (r: number, ci: number, newTab = false) => {
    const fk = fkOf(ci)
    if (!fk) return
    const values = fk.columns.map((n) => value(r, all.findIndex((x) => x.name === n)))
    if (values.some((v) => typeof v !== 'string')) return toast('NULL points to no row')
    const where = fk.refColumns.map((n, i) => `${ident(info.type, n)} = ${literal(info.type, values[i] as string)}`).join(' AND ')
    await jump({ kind: 'table', conn: spec.conn, schema: fk.refSchema, name: fk.refTable, objectKind: 'table', where }, newTab)
  }
  const jump = async (to: TabSpec, newTab: boolean) => {
    if (newTab) return void attempt(() => openTab(to, true))
    if (!(await settle())) return
    trail.push({ ...spec, where: m.where })
    go(to)
  }
  const back = async () => { if (await settle()) { const t = trail.pop(); if (t) go(t) } }
  const referencing = (r: number): MenuItems => (structure?.referencedBy ?? []).map((x) => {
    const values = x.refColumns.map((n) => value(r, all.findIndex((c) => c.name === n)))
    return {
      label: `${x.table} (${x.columns.join(', ')})`, icon: 'table', disabled: values.some((v) => typeof v !== 'string'),
      onClick: () => jump({ kind: 'table', conn: spec.conn, schema: x.schema, name: x.table, objectKind: 'table', where: x.columns.map((n, i) => `${ident(info.type, n)} = ${literal(info.type, values[i] as string)}`).join(' AND ') }, false)
    }
  })

  // ---------- copy ----------

  const copy = (x: Selection, format: CopyFormat) => attempt(async () => {
    const b = rect(x)
    const cols = shown.slice(b.c1, b.c2 + 1)
    const rows: Cell[][] = []
    for (let r = b.r1; r <= b.r2; r++) {
      const row: Cell[] = []
      for (const ci of cols) { const c = cellAt(r, ci); row.push(c.clipped ? await full(r, ci) : c.text ?? null) }
      rows.push(row)
    }
    const text = rows.length === 1 && cols.length === 1 && format === 'tsv' ? rows[0][0] ?? '' : copyAs(format, { type: info.type, fields: cols.map((i) => all[i]), rows, schema: spec.schema, table: spec.name, keys: d?.keyColumns ?? [] })
    if (format === 'tsv') rememberCopy(text, rows)
    if (await copyText(text)) toast(`${rows.length === 1 && cols.length === 1 ? 'Value' : plural(rows.length, 'row')} copied`)
    else toast('The clipboard is not available here', 'error')
  })

  const cellMenu = (e: MouseEvent | { x: number; y: number }, x: Selection) => {
    const { r } = x.f
    const ci = shown[x.f.c]
    const v = value(r, ci)
    const plain = typeof v === 'string' || v === null
    const fk = fkOf(ci)
    const many = JSON.stringify(x.a) !== JSON.stringify(x.f)
    const short = typeof v === 'string' ? (v.length > 24 ? `${v.slice(0, 24)}…` : v) : 'NULL'
    const ok = cells(x).some((c) => canEdit(c.r, c.ci))
    const likes = typeof v === 'string' ? literal(info.type, `%${v.replace(/[|%_]/g, '|$&')}%`) : ''
    const refs = referencing(r)
    showMenu(e, [
      !many && { label: 'Edit', icon: 'edit', hint: 'Enter', disabled: !canEdit(r, ci), onClick: () => grid.current?.edit(x.f) },
      { label: 'Set NULL', disabled: !ok || !all[ci].nullable, hint: `${MOD}Alt+N`, onClick: () => setSelected(x, null) },
      { label: 'Set default', disabled: !ok, hint: `${MOD}Alt+U`, onClick: () => setSelected(x, { default: true }) },
      { label: 'Revert selected', icon: 'undo', disabled: !changes, onClick: () => revertSelected(x) },
      '-',
      { label: 'Copy', icon: 'copy', hint: `${MOD}C`, onClick: () => copy(x, 'tsv') },
      { label: 'Copy as', items: COPY_FORMATS.map(([f, label]) => ({ label, onClick: () => copy(x, f) })) },
      { label: 'Copy column name', onClick: () => attempt(() => copyText(all[ci].name)) },
      '-',
      plain && {
        label: 'Filter by', icon: 'filter', items: [
          { label: `${all[ci].name} = ${short}`, onClick: () => addFilter(eq(ci, v)) }, { label: `${all[ci].name} <> ${short}`, onClick: () => addFilter(eq(ci, v, true)) },
          typeof v === 'string' && { label: `${all[ci].name} contains ${short}`, onClick: () => addFilter(info.type === 'postgres' ? `${ident(info.type, all[ci].name)}::text ILIKE ${likes} ESCAPE '|'` : `${ident(info.type, all[ci].name)} LIKE ${likes} ESCAPE '|'`) },
          typeof v === 'string' && { label: `${all[ci].name} > ${short}`, onClick: () => addFilter(`${ident(info.type, all[ci].name)} > ${literal(info.type, v)}`) }, typeof v === 'string' && { label: `${all[ci].name} < ${short}`, onClick: () => addFilter(`${ident(info.type, all[ci].name)} < ${literal(info.type, v)}`) },
          '-', { label: `${all[ci].name} IS NULL`, onClick: () => addFilter(eq(ci, null)) }, { label: `${all[ci].name} IS NOT NULL`, onClick: () => addFilter(eq(ci, null, true)) }
        ]
      },
      fk && { label: `Go to ${fk.refTable}`, icon: 'link', hint: `${MOD}B`, onClick: () => follow(r, ci) },
      fk && { label: `Open ${fk.refTable} in a new tab`, onClick: () => follow(r, ci, true) },
      refs.length > 0 && r < rowsN && { label: 'Rows that reference this one', icon: 'fk', items: refs },
      '-',
      { label: 'Show value', icon: 'panel', onClick: () => setPane(true) }, { label: 'Show row as a form', icon: 'record', onClick: () => setRecord(true) },
      { label: 'Duplicate row', icon: 'clone', hint: `${MOD}D`, disabled: !canInsert, onClick: cloneRow }, { label: 'Delete rows', icon: 'trash', danger: true, hint: `${MOD}Del`, disabled: Boolean(readOnly), onClick: deleteRows }
    ])
  }
  const headMenu = (e: MouseEvent, c: number) => {
    const name = all[shown[c]].name
    showMenu(e, [
      { label: 'Sort ascending', onClick: () => change(() => { m.orderBy = [{ column: name, dir: 'asc' }]; m.orderText = ''; m.page = 0 }) }, { label: 'Sort descending', onClick: () => change(() => { m.orderBy = [{ column: name, dir: 'desc' }]; m.orderText = ''; m.page = 0 }) },
      m.orderBy.length > 0 && { label: 'Remove sorting', onClick: () => change(() => { m.orderBy = [] }) },
      '-', { label: `Hide ${name}`, disabled: shown.length < 2, onClick: () => { m.hidden = [...m.hidden, name]; draw() } }, { label: 'Choose columns', items: columnItems() },
      '-', { label: 'Copy name', icon: 'copy', onClick: () => attempt(() => copyText(name)) }
    ])
  }
  const columnItems = (): MenuItems => [
    { label: 'Show all', disabled: !m.hidden.length, onClick: () => { m.hidden = []; draw() } }, '-',
    ...all.map((c) => ({ label: c.name, checked: !m.hidden.includes(c.name), onClick: () => { m.hidden = m.hidden.includes(c.name) ? m.hidden.filter((x) => x !== c.name) : [...m.hidden, c.name]; draw() } }))
  ]

  const onKey = (e: KeyboardEvent, x: Selection | null): boolean => {
    const k = e.key.toLowerCase()
    const g = mod(e)
    if (g && (k === 's' || k === 'enter')) { void submit(); return true }
    if (g && k === 'f') { setSearching(true); setTimeout(() => document.getElementById('search')?.focus(), 0); return true }
    if (e.key === 'F5' || (g && k === 'r')) { void change(() => undefined); return true }
    if (e.altKey && e.key === 'Insert') { if (canInsert) addRow(); return true }
    if (!x) return false
    if (g && e.altKey && k === 'n') { setSelected(x, null); return true }
    if (g && e.altKey && k === 'u') { setSelected(x, { default: true }); return true }
    if (g && k === 'd') { if (canInsert) void cloneRow(); return true }
    if ((g && (k === 'delete' || k === 'backspace')) || (g && k === 'y')) { deleteRows(); return true }
    if (g && k === 'z') { revertSelected(x); return true }
    return false
  }

  // ---------- drawing ----------

  const columns: GridColumn[] = shown.map((ci) => {
    const c = all[ci]
    const at = m.orderBy.findIndex((o) => o.column === c.name)
    const fk = fkOf(ci)
    return {
      name: c.name, type: c.type, pk: c.pk, fk: fk ? fk.refTable : null, sort: at >= 0 ? m.orderBy[at].dir : undefined, sortIndex: m.orderBy.length > 1 ? at + 1 : undefined,
      title: [`${c.name}: ${c.type}${c.nullable ? '' : ' NOT NULL'}`, c.default && `Default: ${c.default}`, fk && `References ${fk.refTable} (${fk.refColumns.join(', ')})`, c.comment, 'Click to sort, Shift+click to add to the sorting'].filter(Boolean).join('\n')
    }
  })
  const total = d?.total ?? null
  const from = m.page * m.pageSize
  const last = total !== null ? Math.max(0, Math.ceil(total / m.pageSize) - 1) : null
  const more = total !== null ? m.page < (last as number) : rowsN === m.pageSize
  const focusCi = sel ? shown[sel.f.c] : -1
  const focusValid = sel !== null && focusCi !== undefined && sel.f.r < count

  const body = !d ? (error ? null : <Spinner />) : record ? <RecordForm r={Math.min(sel?.f.r ?? 0, Math.max(0, count - 1))} count={count} columns={all} cell={cellAt} canEdit={canEdit} full={full} choices={choices}
    onEdit={(r, ci, v) => { put(r, ci, v); draw() }} onMove={(r) => setSel({ a: { r, c: sel?.f.c ?? 0 }, f: { r, c: sel?.f.c ?? 0 } })} references={referencing} />
    : <Grid columns={columns} rowCount={count} version={version.current} cell={(r, c) => cellAt(r, shown[c])} rowState={(r) => (r >= rowsN ? 'inserted' : m.pending.deletes.has(r) ? 'deleted' : '')}
      rowLabel={(r) => (r >= rowsN ? '+' : fmt(from + r + 1))} canEdit={(r, c) => canEdit(r, shown[c])} choices={(c) => choices(shown[c])} nullable={(c) => all[shown[c]].nullable} full={(r, c) => full(r, shown[c])}
      onEdit={(list) => { for (const x of list) put(x.r, shown[x.c], x.value); draw() }} onSort={sort} onFollow={(r, c) => follow(r, shown[c])} onMenu={cellMenu} onHeadMenu={headMenu} onRow={() => setRecord(true)} onSelect={setSel} onCopy={(x) => copy(x, 'tsv')} onKey={onKey}
      widths={m.widths} onWidths={(w) => { m.widths = w; draw() }} api={(a) => { grid.current = a }} initialScroll={scroll.current} onScroll={(x) => { scroll.current = x }} />

  return <div class="view" onKeyDown={(e) => { if (mod(e) && e.key.toLowerCase() === 'o') { e.preventDefault(); goToTable(info, (t) => jump(t, false)) } }}>
    <div class="toolbar">
      {trail.length > 0 && <Btn icon="back" title="Back to the previous table" onClick={back} />}
      <Btn icon="first" title="First page" disabled={m.page === 0 || Boolean(busy)} onClick={() => change(() => { m.page = 0 })} />
      <Btn icon="prev" title="Previous page" disabled={m.page === 0 || Boolean(busy)} onClick={() => change(() => { m.page-- })} />
      <button class="btn" id="paging" title="Rows per page" onClick={(e) => showMenu(e, [
        ...PAGE_SIZES.map((n) => ({ label: `${fmt(n)} rows`, checked: n === m.pageSize, onClick: () => change(() => { m.page = Math.floor(from / n); m.pageSize = n; save('pageSize', n) }) })), '-',
        { label: 'Count all rows', disabled: total !== null, onClick: () => attempt(async () => { const x = await req('data.count', { conn: spec.conn, schema: spec.schema, table: spec.name, where: m.where, search: m.search }); if (m.data) m.data = { ...m.data, total: x.total }; draw() }) }
      ])}>{rowsN ? `${fmt(from + 1)}–${fmt(from + rowsN)}` : '0'} of {total !== null ? fmt(total) : `~${fmt(structure?.rows ?? 0)}`}</button>
      <Btn icon="next" title="Next page" disabled={!more || Boolean(busy)} onClick={() => change(() => { m.page++ })} />
      <Btn icon="last" title="Last page" disabled={!more || last === null || Boolean(busy)} onClick={() => change(() => { m.page = last as number })} />
      <Sep />
      <Btn icon="refresh" title="Reload (F5)" onClick={() => change(() => undefined)} />
      <Btn icon="add" id="addRow" title="Add row (Alt+Insert)" disabled={!canInsert || !d || Boolean(busy)} onClick={() => { setRecord(false); addRow() }} />
      <Btn icon="remove" id="deleteRow" title={`Delete selected rows (${MOD}Y)`} disabled={!sel || (Boolean(readOnly) && (sel?.f.r ?? 0) < rowsN)} onClick={deleteRows} />
      <Btn icon="undo" title="Revert all pending changes" disabled={!changes} onClick={revert} />
      <Btn icon="eye" title="Show the SQL of the pending changes" disabled={!changes} onClick={preview} />
      <Btn icon="check" id="submit" primary={changes > 0} title={`Submit (${MOD}Enter)`} disabled={!changes || Boolean(busy)} onClick={() => submit()}>{changes ? `Submit ${changes}` : undefined}</Btn>
      {readOnly && d && <span class="badge" title={readOnly}><Icon name="lock" cls="tiny" />{info.readOnly ? 'read-only' : isTable ? 'no key' : 'view'}</span>}
      <Spacer />
      <span class="crumbs ellipsis" title={`${info.label} · ${info.type} · ${info.host}:${info.port}`}><span class="muted ellipsis">{info.label} › {spec.schema} ›</span> <span class="title ellipsis">{spec.name}</span></span>
      <Sep />
      <Btn icon="search" title={`Find in all columns (${MOD}F)`} active={searching} onClick={() => { if (searching && m.search) void change(() => { m.search = ''; m.page = 0 }); setSearching(!searching) }} />
      <Btn icon="record" title="Row as a form" active={record} onClick={() => setRecord(!record)} />
      <Btn icon="panel" title="Value pane" active={pane} onClick={() => setPane(!pane)} />
      <Btn icon="edit" title="Edit table structure" disabled={!isTable} onClick={() => attempt(() => openTab({ kind: 'design', conn: spec.conn, schema: spec.schema, name: spec.name }))} />
      <Btn icon="more" title="More" onClick={(e) => showMenu(e, [
        { label: 'Show DDL', icon: 'format', onClick: () => attempt(() => openTab({ kind: 'object', conn: spec.conn, schema: spec.schema, name: spec.name, objectKind: spec.objectKind, id: spec.name })) },
        { label: 'Diagram', icon: 'diagram', disabled: !isTable, onClick: () => attempt(() => openTab({ kind: 'diagram', conn: spec.conn, schema: spec.schema, table: spec.name })) },
        { label: 'Open query in console', icon: 'console', disabled: !d, onClick: () => attempt(() => openTab({ kind: 'console', conn: spec.conn, schema: spec.schema, sql: `${d?.sql};` })) }, '-',
        { label: 'Export data…', icon: 'download', onClick: () => exportDialog(spec.conn, { type: 'table', schema: spec.schema, table: spec.name, where: m.where, search: m.search, orderBy: m.orderBy, orderText: m.orderText, columns: shown.map((i) => all[i].name) }, spec.name) },
        { label: 'Import CSV…', icon: 'upload', disabled: !canInsert, onClick: () => attempt(() => openTab({ kind: 'import', conn: spec.conn, schema: spec.schema, table: spec.name })) }, '-',
        { label: 'Go to table…', icon: 'search', hint: `${MOD}O`, onClick: () => goToTable(info, (t) => jump(t, false)) }, { label: 'Columns', icon: 'column', items: columnItems() }
      ])} />
    </div>
    <div class="filterbar">
      <label><span class="kw">WHERE</span><FilterInput id="where" value={m.where} list={whereHistory} placeholder="status = 'new' AND id > 10" onApply={applyWhere} /></label>
      <label><span class="kw">ORDER BY</span><FilterInput id="orderBy" value={m.orderText || m.orderBy.map((o) => `${o.column}${o.dir === 'desc' ? ' DESC' : ''}`).join(', ')} placeholder="created_at DESC" onApply={(t) => change(() => { m.orderText = t; m.orderBy = []; m.page = 0 })} /></label>
      {searching && <label><Icon name="search" /><FilterInput id="search" value={m.search} placeholder="Text in any column" onApply={(t) => change(() => { m.search = t; m.page = 0 })} /></label>}
    </div>
    {error && <ErrorBox text={error} onRetry={changes ? undefined : () => loadRows(waiting.current)} />}
    <Split dir="row" size={paneSize} onSize={setPaneSize}>{[body, pane && focusValid && !record && d ? <ValuePane key="v" id={`${sel.f.r}:${focusCi}:${version.current}:${JSON.stringify(value(sel.f.r, focusCi))}`} title={all[focusCi].name} type={all[focusCi].type} load={() => full(sel.f.r, focusCi)}
      canEdit={canEdit(sel.f.r, focusCi)} nullable={all[focusCi].nullable} onSave={(v) => { put(sel.f.r, focusCi, v); draw() }} onClose={() => setPane(false)} /> : null]}</Split>
    {d && !count && !busy && !error && <div class="empty grid-note">{m.where || m.search ? 'No rows match the filter' : 'The table is empty'}</div>}
    <div class="statusbar">
      {waiting.current && !busy && <span class="badge warn">unsubmitted changes wait for their rows</span>}
      <span>{busy ?? (d ? `${plural(rowsN, 'row')} in ${fmtMs(d.ms)}` : '')}</span>
      {changes > 0 && <span class="badge warn">{[m.pending.updates.size && `${m.pending.updates.size} edited`, m.pending.inserts.length && `${m.pending.inserts.length} new`, m.pending.deletes.size && `${m.pending.deletes.size} deleted`].filter(Boolean).join(', ')}</span>}
      {m.hidden.length > 0 && <button class="link" onClick={() => { m.hidden = []; draw() }}>{plural(m.hidden.length, 'hidden column')}</button>}
      <Spacer /><span>{selectionInfo(sel, columns, (r, c) => cellAt(r, shown[c]))}</span>{structure?.bytes ? <span>{fmtBytes(structure.bytes)}</span> : null}
    </div>
  </div>
}

function FilterInput({ id, value, placeholder, list, onApply }: { id: string; value: string; placeholder: string; list?: string[]; onApply: (v: string) => void }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return <>
    <input id={id} value={v} placeholder={placeholder} spellcheck={false} autocomplete="off" list={list?.length ? `${id}-list` : undefined} onInput={(e) => setV(e.currentTarget.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onApply(v) } else if (e.key === 'Escape') { setV(value) } }} />
    {list?.length ? <datalist id={`${id}-list`}>{list.map((x) => <option value={x} key={x} />)}</datalist> : null}
    {v !== value && <button class="link pad-r" title="Apply (Enter)" onClick={() => onApply(v)}>Apply</button>}
    {value && v === value && <Btn icon="close" title="Clear" onClick={() => onApply('')} />}
  </>
}

/** One row with its columns below each other. */
function RecordForm({ r, count, columns, cell, canEdit, full, choices, onEdit, onMove, references }: {
  r: number; count: number; columns: RowsAnswer['columns']; cell: (r: number, ci: number) => GridCell; canEdit: (r: number, ci: number) => boolean; full: (r: number, ci: number) => Promise<Cell>
  choices: (ci: number) => string[] | null; onEdit: (r: number, ci: number, v: CellEdit) => void; onMove: (r: number) => void; references: (r: number) => MenuItems
}) {
  const [, redraw] = useState(0)
  if (!count) return <div class="empty">No row to show</div>
  return <div class="view">
    <div class="toolbar"><Btn icon="prev" title="Previous row" disabled={r === 0} onClick={() => onMove(r - 1)} /><span>Row {r + 1} of {count}</span><Btn icon="next" title="Next row" disabled={r >= count - 1} onClick={() => onMove(r + 1)} />
      <Spacer />{references(r).length > 0 && <Btn icon="fk" onClick={(e) => showMenu(e, references(r))}>Referencing rows</Btn>}</div>
    <div class="scroll"><div class="record">
      {columns.map((c, ci) => {
        const v = cell(r, ci)
        const text = v.text ?? ''
        const ok = canEdit(r, ci)
        const pick = choices(ci)
        return [<div class="rk" key={`${c.name}k`} title={`${c.type}${c.comment ? `\n${c.comment}` : ''}`}>{c.pk && <Icon name="key" />}{c.name}<span class="muted">{c.type}</span></div>,
          <div class="rv" key={`${r}:${c.name}`}>
            <textarea class={v.state ?? ''} rows={Math.min(10, Math.max(1, text.split('\n').length))} spellcheck={false} readOnly={!ok || v.clipped} value={boxed(text)} placeholder={v.state === 'default' ? '<default>' : v.text === '' ? 'empty string' : '<null>'}
              onFocus={() => { if (v.clipped) void attempt(async () => { await full(r, ci); redraw((n) => n + 1) }) }}
              onChange={(e) => onEdit(r, ci, unboxed(e.currentTarget.value, v.text))} onKeyDown={(e) => { if (!(mod(e) && e.key === 'Enter')) e.stopPropagation() }} />
            {ok && <Btn icon="more" title={`Choose a value for ${c.name}`} onClick={(e) => showMenu(e, [...(pick ?? []).map((x) => ({ label: x, checked: v.text === x, onClick: () => onEdit(r, ci, x) })), pick && '-', { label: 'NULL', disabled: !c.nullable, onClick: () => onEdit(r, ci, null) }, { label: 'Default', onClick: () => onEdit(r, ci, { default: true }) }])} />}
          </div>]
      })}
    </div></div>
  </div>
}
