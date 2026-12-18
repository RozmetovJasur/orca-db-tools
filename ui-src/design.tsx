// Table designer ("Modify table"): edit columns, indexes, foreign keys and checks, see the SQL, run it after review.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { SqlPlan, TableDesign } from '../src/protocol'
import { designOf } from '../src/design'
import { isPg } from '../src/sqltext'
import { Btn, ErrorBox, Field, Icon, reviewAndRun, Sep, Spacer, Spinner, Split, toast, useAsync } from './components'
import { copyText, errText, plural, req } from './core'
import { dropColumn, fromDesign, restoreColumn, toDesign, toggleItem, uid, type UCol, type UFk, type UIdx, type UState } from './designstate'
import type { ViewProps } from './views'

type Tab = 'columns' | 'indexes' | 'fks' | 'checks'

const TYPES = {
  postgres: ['smallint', 'integer', 'bigint', 'numeric(10,2)', 'real', 'double precision', 'boolean', 'text', 'varchar(255)', 'char(1)', 'uuid', 'date', 'time', 'timestamp', 'timestamptz', 'interval', 'json', 'jsonb', 'bytea', 'inet', 'serial', 'bigserial'],
  mysql: ['tinyint', 'tinyint(1)', 'smallint', 'int', 'bigint', 'int unsigned', 'bigint unsigned', 'decimal(10,2)', 'float', 'double', 'varchar(255)', 'char(1)', 'text', 'mediumtext', 'longtext', 'blob', 'longblob', 'date', 'time', 'datetime', 'timestamp', 'year', 'json', "enum('a','b')"]
}
const METHODS = { postgres: ['btree', 'hash', 'gin', 'gist', 'brin', 'spgist'], mysql: ['BTREE', 'HASH', 'FULLTEXT', 'SPATIAL'] }
const ACTIONS = { postgres: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'], mysql: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL'] }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const nul = (v: string): string | null => (v === '' ? null : v)
const CHANGED = /changed elsewhere/i

function blank(pg: boolean): TableDesign {
  return {
    name: '', comment: null, engine: pg ? undefined : 'InnoDB', collation: undefined,
    columns: [{ from: null, name: 'id', type: pg ? 'bigint' : 'bigint unsigned', nullable: false, default: null, identity: pg ? 'identity by default' : 'auto_increment', comment: null }],
    primaryKey: ['id'], indexes: [], foreignKeys: [], checks: []
  }
}

/** Moves between cells with the arrow keys and Enter, like a spreadsheet; Enter in the last row adds one. */
function cellKeys(e: KeyboardEvent, field: string, row: number, rows: number, add: () => void, move?: (from: number, to: number) => void) {
  const el = e.currentTarget as HTMLElement
  const go = (r: number) => (el.closest('table') as HTMLElement).querySelector<HTMLElement>(`[data-cell="${r}:${field}"]`)?.focus()
  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && move) {
    const to = row + (e.key === 'ArrowUp' ? -1 : 1)
    if (to < 0 || to >= rows) return
    e.preventDefault(); move(row, to); setTimeout(() => go(to), 0)
  } else if (e.key === 'ArrowDown' && field !== 'type' && row < rows - 1) { e.preventDefault(); go(row + 1) }
  else if (e.key === 'ArrowUp' && field !== 'type' && row > 0) { e.preventDefault(); go(row - 1) }
  else if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault()
    if (row < rows - 1) go(row + 1)
    else { add(); setTimeout(() => go(row + 1), 0) }
  }
}

type Opt = [string, string]
/** An ordered multi-pick: chips in order, a select to add one more. Values are ids (or names); `options` give each its label. */
function ColPicker({ value, options, onChange, title }: { value: string[]; options: Opt[]; onChange: (v: string[]) => void; title: string }) {
  const label = new Map(options)
  const shown = value.filter((v) => label.has(v))
  const rest = options.filter(([v]) => !value.includes(v))
  return <div class="dz-chips">
    {shown.map((c, i) => <span class="dz-chip" key={c}>
      {i > 0 && <button type="button" class="dz-chip-btn" title={`Move ${label.get(c)} earlier`} aria-label={`Move ${label.get(c)} earlier`} onClick={() => { const v = [...value]; const k = v.indexOf(c); [v[k - 1], v[k]] = [v[k], v[k - 1]]; onChange(v) }}>‹</button>}
      <span class="mono">{label.get(c)}</span>
      <button type="button" class="dz-chip-btn" title={`Remove ${label.get(c)}`} aria-label={`Remove ${label.get(c)}`} onClick={() => onChange(value.filter((x) => x !== c))}>×</button>
    </span>)}
    <select class="dz-add" aria-label={title} title={title} value="" onChange={(e) => { if (e.currentTarget.value) onChange([...value, e.currentTarget.value]) }}>
      <option value="">{shown.length ? '+' : `+ ${title}`}</option>{rest.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  </div>
}

export function DesignView({ spec, info, saved, remember, go }: ViewProps<'design'>) {
  const pg = isPg(info.type)
  const dialect = pg ? 'postgres' : 'mysql'
  const isNew = spec.name === null
  const meta = useAsync(() => (spec.name ? req('meta.table', { conn: spec.conn, schema: spec.schema, table: spec.name }) : Promise.resolve(null)), [spec.conn, spec.schema, spec.name])
  // `base` is the table as this editor first saw it; a restored editor keeps its old one, so a change made elsewhere meanwhile is noticed
  const savedBase = saved?.base as TableDesign | null | undefined
  const base = useMemo<TableDesign | null>(() => (savedBase !== undefined ? savedBase : meta.data ? designOf(meta.data) : isNew ? null : null), [meta.data, savedBase])
  const baseline = base ?? blank(pg)
  const ready = isNew || Boolean(base)
  const [u, setU] = useState<UState | null>(null)
  const [tab, setTab] = useState<Tab>((saved?.tab as Tab) ?? 'columns')
  const [split, setSplit] = useState(Number(saved?.split) || 32)

  useEffect(() => {
    if (!ready || u) return
    const s = saved?.state as UState | undefined
    setU(s && Array.isArray(s.columns) ? s : fromDesign(baseline, spec.schema, spec.name))
  }, [ready])
  useEffect(() => { if (u && ready) remember({ state: u, base, tab, split }) }, [u, tab, split, ready])

  const schemas = useAsync(() => req('meta.schemas', { conn: spec.conn }), [spec.conn])
  const design = useMemo(() => (u ? toDesign(u) : null), [u])
  const ro = info.readOnly
  const base0 = useMemo(() => toDesign(fromDesign(baseline, spec.schema, spec.name)), [ready])
  const dirty = Boolean(design && !same(design, base0))

  // The SQL preview: asked 300 ms after the last change; an answer to an older design is dropped
  const [plan, setPlan] = useState<SqlPlan | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const ask = useRef(0)
  useEffect(() => {
    if (!design || !ready) return
    const n = ++ask.current
    if (isNew && !design.name.trim()) { setPlan(null); setPlanError('Enter a table name'); return }
    const t = setTimeout(() => {
      req('ddl.design', { conn: spec.conn, schema: spec.schema, original: spec.name, base, design }).then(
        (p) => { if (n === ask.current) { setPlan(p); setPlanError(null) } },
        (e) => { if (n === ask.current) { setPlan(null); setPlanError(errText(e)) } })
    }, 300)
    return () => clearTimeout(t)
  }, [design, ready])

  if (meta.error && !meta.data) return <div class="view"><ErrorBox text={meta.error} onRetry={meta.reload} /></div>
  if (!u || !design) return <Spinner text="Reading the table…" />

  const pickCols = u.columns.filter((c) => !c.dropped)
  const colOpts: Opt[] = pickCols.map((c) => [c.id, c.name || '(unnamed)'])
  const set = (patch: Partial<UState>) => setU({ ...u, ...patch })
  const setCol = (id: string, patch: Partial<UCol>) => set({ columns: u.columns.map((c) => (c.id === id ? { ...c, ...patch } : c)) })
  const addCol = () => {
    let n = u.columns.length + 1
    while (u.columns.some((c) => c.name === `column_${n}`)) n++
    set({ columns: [...u.columns, { id: uid(), from: null, name: `column_${n}`, type: pg ? 'text' : 'varchar(255)', nullable: true, default: null, identity: null, comment: null }] })
    // Ready to type the name
    const row = u.columns.length
    setTimeout(() => { const el = document.querySelector<HTMLInputElement>(`[data-cell="${row}:name"]`); el?.focus(); el?.select() }, 30)
  }
  const moveCol = (from: number, to: number) => { const columns = [...u.columns]; columns.splice(to, 0, ...columns.splice(from, 1)); set({ columns }) }
  const togglePk = (id: string, on: boolean) => set({ primaryKey: on ? [...u.primaryKey, id] : u.primaryKey.filter((x) => x !== id), columns: on ? u.columns.map((c) => (c.id === id ? { ...c, nullable: false } : c)) : u.columns })
  const tint = (changed: boolean, fresh: boolean) => (fresh ? 'dz-new' : changed ? 'dz-edit' : '')
  const nowCol = (from: string | null) => (from === null ? undefined : design.columns.find((c) => c.from === from))
  const was = <T extends { from: string | null }>(list: T[], from: string | null) => (from === null ? undefined : list.find((x) => x.from === from))
  const undo = (what: () => void) => <Btn icon="undo" title="Undo the removal" onClick={what}>Undo</Btn>

  const run = async () => {
    if (isNew && !design.name.trim()) { setTab('columns'); toast('Enter a table name first', 'error'); return }
    let p: SqlPlan
    try { p = await req('ddl.design', { conn: spec.conn, schema: spec.schema, original: spec.name, base, design }) } catch (e) { setPlanError(errText(e)); return }
    const danger = p.statements.some((s) => /\b(drop|truncate)\b/i.test(s))
    if (await reviewAndRun(isNew ? `Create table ${design.name}` : `Modify table ${spec.name}`, spec.conn, p, { ok: isNew ? 'Create' : 'Execute', danger, schema: spec.schema, readOnly: ro })) {
      toast(isNew ? `Table ${design.name} created` : 'Table changed')
      // The view is shown again from the server: new name, new keys, nothing stale
      go({ kind: 'design', conn: spec.conn, schema: spec.schema, name: design.name })
    }
  }
  const live = <T extends { dropped?: boolean }>(l: T[]) => l.filter((x) => !x.dropped).length
  const counts = { columns: live(u.columns), indexes: live(u.indexes) + (u.primaryKey.length ? 1 : 0), fks: live(u.foreignKeys), checks: live(u.checks) }
  const tabs: Array<[Tab, string]> = [['columns', 'Columns'], ['indexes', 'Keys & indexes'], ['fks', 'Foreign keys'], ['checks', 'Checks']]
  const emptyMsg = (what: string, add: () => void) => <div class="empty">No {what}. <button type="button" class="link" onClick={add}>Add one</button></div>
  const allNew = u.columns.every((c) => c.from === null)

  const columnsTable = <table class="list-table dz-table">
    <thead><tr><th class="dz-n">#</th><th>Name</th><th>Type</th><th class="dz-c" title="Not null">Not null</th><th class="dz-c" title="Primary key">PK</th><th class="dz-c" title={pg ? 'Identity column' : 'AUTO_INCREMENT'}>{pg ? 'Identity' : 'Auto inc.'}</th><th>Default</th><th>Comment</th><th class="dz-act" /></tr></thead>
    <tbody>{u.columns.map((c, i) => {
      if (c.dropped) return <tr key={c.id} class="dz-drop"><td class="dz-n muted">{i + 1}</td><td class="mono">{c.name}</td><td class="mono">{c.type}</td><td colSpan={5} class="muted">will be dropped</td><td class="dz-act">{undo(() => setU(restoreColumn(u, c.id)))}</td></tr>
      const b = was(baseline.columns, c.from)
      const n = nowCol(c.from)
      const isPk = u.primaryKey.includes(c.id)
      const wasPk = b ? baseline.primaryKey.includes(b.name) : false
      const row = (f: string) => ({ 'data-cell': `${i}:${f}`, onKeyDown: (e: KeyboardEvent) => cellKeys(e, f, i, u.columns.length, addCol, isNew && allNew ? moveCol : undefined) })
      return <tr key={c.id} class={tint(Boolean(b && n) && (!same(b, n) || wasPk !== isPk), !b)}>
        <td class="dz-n muted">{i + 1}</td>
        <td><input class="mono" value={c.name} spellcheck={false} aria-label={`Name of column ${i + 1}`} onInput={(e) => setCol(c.id, { name: e.currentTarget.value })} {...row('name')} /></td>
        <td><input class="mono" list="dz-types" value={c.type} spellcheck={false} aria-label={`Type of ${c.name}`} onInput={(e) => setCol(c.id, { type: e.currentTarget.value })} {...row('type')} /></td>
        <td class="dz-c"><input type="checkbox" aria-label={`${c.name} not null`} checked={!c.nullable || isPk} disabled={isPk} onChange={(e) => setCol(c.id, { nullable: !e.currentTarget.checked })} /></td>
        <td class="dz-c"><input type="checkbox" aria-label={`${c.name} primary key`} checked={isPk} onChange={(e) => togglePk(c.id, e.currentTarget.checked)} /></td>
        <td class="dz-c"><input type="checkbox" aria-label={`${c.name} ${pg ? 'identity' : 'auto increment'}`} checked={Boolean(c.identity)} onChange={(e) => setCol(c.id, { identity: e.currentTarget.checked ? (pg ? 'identity by default' : 'auto_increment') : null })} /></td>
        <td><input class="mono" value={c.default ?? ''} spellcheck={false} placeholder="none" aria-label={`Default of ${c.name}`} onInput={(e) => setCol(c.id, { default: nul(e.currentTarget.value) })} {...row('default')} /></td>
        <td><input value={c.comment ?? ''} aria-label={`Comment of ${c.name}`} onInput={(e) => setCol(c.id, { comment: nul(e.currentTarget.value) })} {...row('comment')} /></td>
        <td class="dz-act">
          {isNew && allNew && <><Btn icon="chevron" title="Move up (Alt+Up)" disabled={i === 0} onClick={() => moveCol(i, i - 1)} /><Btn icon="chevron" title="Move down (Alt+Down)" disabled={i === u.columns.length - 1} onClick={() => moveCol(i, i + 1)} /></>}
          <Btn icon="trash" title={`Delete column ${c.name}`} onClick={() => setU(dropColumn(u, c.id))} />
        </td>
      </tr>
    })}</tbody>
  </table>

  const addIndex = () => set({ indexes: [...u.indexes, { id: uid(), from: null, name: '', columns: [], unique: false, method: null }] })
  const setIdx = (id: string, p: Partial<UIdx>) => set({ indexes: u.indexes.map((x) => (x.id === id ? { ...x, ...p } : x)) })
  const indexesTab = <>
    <div class="section-title dz-pad">Primary key</div>
    <div class="dz-pad"><ColPicker value={u.primaryKey} options={colOpts} title="Add column" onChange={(primaryKey) => set({ primaryKey, columns: u.columns.map((c) => (primaryKey.includes(c.id) ? { ...c, nullable: false } : c)) })} />
      {!u.primaryKey.length && <span class="muted"> No primary key: rows cannot be edited in the table view.</span>}</div>
    <div class="section-title dz-pad">Indexes</div>
    {u.indexes.length ? <table class="list-table dz-table">
      <thead><tr><th>Name</th><th>Columns</th><th class="dz-c">Unique</th><th>Method</th><th class="dz-act" /></tr></thead>
      <tbody>{u.indexes.map((x) => {
        if (x.dropped) return <tr key={x.id} class="dz-drop"><td class="mono">{x.name}</td><td class="muted" colSpan={3}>will be dropped</td><td class="dz-act">{undo(() => setU(toggleItem(u, 'indexes', x.id)))}</td></tr>
        const b = was(baseline.indexes, x.from)
        const n = was(design.indexes, x.from)
        return <tr key={x.id} class={tint(Boolean(b && n) && !same(b, n), !b)}>
          <td><input class="mono" value={x.name} placeholder={`${design.name || 'table'}_idx`} spellcheck={false} aria-label="Index name" onInput={(e) => setIdx(x.id, { name: e.currentTarget.value })} /></td>
          <td><ColPicker value={x.columns} options={colOpts} title="Add column" onChange={(columns) => setIdx(x.id, { columns })} /></td>
          <td class="dz-c"><input type="checkbox" aria-label={`${x.name} unique`} checked={x.unique} onChange={(e) => setIdx(x.id, { unique: e.currentTarget.checked })} /></td>
          <td><select aria-label="Index method" value={x.method ?? ''} onChange={(e) => setIdx(x.id, { method: nul(e.currentTarget.value) })}><option value="">default</option>{[...new Set([...METHODS[dialect], ...(x.method ? [x.method] : [])])].map((m) => <option key={m}>{m}</option>)}</select></td>
          <td class="dz-act"><Btn icon="trash" title="Delete index" onClick={() => setU(toggleItem(u, 'indexes', x.id))} /></td>
        </tr>
      })}</tbody>
    </table> : emptyMsg('indexes', addIndex)}
  </>

  const addFk = () => set({ foreignKeys: [...u.foreignKeys, { id: uid(), from: null, name: '', columns: [], refSchema: spec.schema, refTable: '', refColumns: [], onUpdate: null, onDelete: null, self: false }] })
  const setFk = (id: string, p: Partial<UFk>) => set({ foreignKeys: u.foreignKeys.map((x) => (x.id === id ? { ...x, ...p } : x)) })
  const fksTab = u.foreignKeys.length ? <table class="list-table dz-table">
    <thead><tr><th>Name</th><th>Columns</th><th>Target schema</th><th>Target table</th><th>Target columns</th><th>On delete</th><th>On update</th><th class="dz-act" /></tr></thead>
    <tbody>{u.foreignKeys.map((x) => {
      if (x.dropped) return <tr key={x.id} class="dz-drop"><td class="mono">{x.name}</td><td class="muted" colSpan={6}>will be dropped</td><td class="dz-act">{undo(() => setU(toggleItem(u, 'foreignKeys', x.id)))}</td></tr>
      const b = was(baseline.foreignKeys, x.from)
      const n = was(design.foreignKeys, x.from)
      const act = (v: string | null) => [...new Set([...ACTIONS[dialect], ...(v ? [v.toUpperCase()] : [])])]
      return <tr key={x.id} class={tint(Boolean(b && n) && !same(b, n), !b)}>
        <td><input class="mono" value={x.name} placeholder={`${design.name || 'table'}_fk`} spellcheck={false} aria-label="Foreign key name" onInput={(e) => setFk(x.id, { name: e.currentTarget.value })} /></td>
        <td><ColPicker value={x.columns} options={colOpts} title="Add column" onChange={(columns) => setFk(x.id, { columns })} /></td>
        <td><select aria-label="Target schema" value={x.refSchema} onChange={(e) => setFk(x.id, { refSchema: e.currentTarget.value, refTable: '', refColumns: [], self: false })}>{[...new Set([spec.schema, x.refSchema, ...(schemas.data ?? []).map((s) => s.name)])].map((s) => <option key={s}>{s}</option>)}</select></td>
        <td><TargetTable conn={spec.conn} schema={x.refSchema} value={x.self ? u.name : x.refTable} self={x.refSchema === spec.schema && u.name ? u.name : null}
          onChange={(t) => setFk(x.id, { refTable: t, refColumns: [], self: x.refSchema === spec.schema && t === u.name })} /></td>
        <td>{x.self ? <ColPicker value={x.refColumns} options={colOpts} title="Add column" onChange={(refColumns) => setFk(x.id, { refColumns })} /> : <TargetColumns conn={spec.conn} fk={x} onChange={(refColumns) => setFk(x.id, { refColumns })} />}</td>
        <td><select aria-label="On delete" value={x.onDelete?.toUpperCase() ?? ''} onChange={(e) => setFk(x.id, { onDelete: nul(e.currentTarget.value) })}><option value="">default</option>{act(x.onDelete).map((a) => <option key={a}>{a}</option>)}</select></td>
        <td><select aria-label="On update" value={x.onUpdate?.toUpperCase() ?? ''} onChange={(e) => setFk(x.id, { onUpdate: nul(e.currentTarget.value) })}><option value="">default</option>{act(x.onUpdate).map((a) => <option key={a}>{a}</option>)}</select></td>
        <td class="dz-act"><Btn icon="trash" title="Delete foreign key" onClick={() => setU(toggleItem(u, 'foreignKeys', x.id))} /></td>
      </tr>
    })}</tbody>
  </table> : emptyMsg('foreign keys', addFk)

  const addCheck = () => set({ checks: [...u.checks, { id: uid(), from: null, name: '', expression: '' }] })
  const setChk = (id: string, p: Partial<(typeof u.checks)[number]>) => set({ checks: u.checks.map((x) => (x.id === id ? { ...x, ...p } : x)) })
  const checksTab = u.checks.length ? <table class="list-table dz-table">
    <thead><tr><th>Name</th><th>Expression</th><th class="dz-act" /></tr></thead>
    <tbody>{u.checks.map((x) => {
      if (x.dropped) return <tr key={x.id} class="dz-drop"><td class="mono">{x.name}</td><td class="muted">will be dropped</td><td class="dz-act">{undo(() => setU(toggleItem(u, 'checks', x.id)))}</td></tr>
      const b = was(baseline.checks, x.from)
      const n = was(design.checks, x.from)
      return <tr key={x.id} class={tint(Boolean(b && n) && !same(b, n), !b)}>
        <td><input class="mono" value={x.name} placeholder={`${design.name || 'table'}_check`} spellcheck={false} aria-label="Check name" onInput={(e) => setChk(x.id, { name: e.currentTarget.value })} /></td>
        <td class="dz-wide"><input class="mono" value={x.expression} placeholder="price > 0" spellcheck={false} aria-label="Check expression" onInput={(e) => setChk(x.id, { expression: e.currentTarget.value })} /></td>
        <td class="dz-act"><Btn icon="trash" title="Delete check" onClick={() => setU(toggleItem(u, 'checks', x.id))} /></td>
      </tr>
    })}</tbody>
  </table> : emptyMsg('checks', addCheck)

  const adders: Record<Tab, [string, () => void]> = { columns: ['Add column', addCol], indexes: ['Add index', addIndex], fks: ['Add foreign key', addFk], checks: ['Add check', addCheck] }
  const sql = plan?.statements.map((s) => (/;\s*$/.test(s) ? s : `${s};`)).join('\n') ?? ''
  const changeCount = plan?.statements.length ?? 0
  const changedElsewhere = Boolean(planError && CHANGED.test(planError))
  const reload = () => go({ kind: 'design', conn: spec.conn, schema: spec.schema, name: spec.name })

  return <div class="view">
    <div class="toolbar">
      <Btn icon="play" primary title={ro ? 'Read-only connection' : isNew && !design.name.trim() ? 'Enter a table name first' : 'Review the SQL and execute it'} disabled={ro || (!dirty && !isNew) || (isNew && !design.name.trim()) || Boolean(planError && !isNew)} onClick={run}>{isNew ? 'Create…' : 'Execute…'}</Btn>
      <Btn icon="undo" title="Discard all changes" disabled={!dirty} onClick={() => setU(fromDesign(baseline, spec.schema, spec.name))}>Revert</Btn>
      <Sep />
      <Btn icon="add" title={adders[tab][0]} onClick={adders[tab][1]}>{adders[tab][0]}</Btn>
      {!isNew && <Btn icon="refresh" title="Reload the table from the database, dropping your edits" onClick={reload} />}
      <Spacer />
      {ro && <span class="badge warn"><Icon name="lock" /> read-only connection</span>}
      <span class="muted">{isNew ? `New table in ${spec.schema}` : `${spec.schema}.${spec.name}`}</span>
    </div>
    {changedElsewhere && <div class="warning dz-changed"><Icon name="warn" /><span>This table was changed elsewhere since you opened it here.</span><Spacer /><Btn icon="refresh" onClick={reload}>Reload</Btn></div>}
    <div class="dz-head">
      <Field label="Table name"><input class="mono" value={u.name} spellcheck={false} placeholder="table_name" autofocus={isNew} onInput={(e) => set({ name: e.currentTarget.value })} /></Field>
      <Field label="Comment"><input value={u.comment ?? ''} onInput={(e) => set({ comment: nul(e.currentTarget.value) })} /></Field>
      {!pg && <Field label="Engine"><input class="mono" list="dz-engines" value={u.engine ?? ''} onInput={(e) => set({ engine: nul(e.currentTarget.value) })} /></Field>}
      {!pg && <Field label="Collation"><input class="mono" value={u.collation ?? ''} placeholder="server default" onInput={(e) => set({ collation: nul(e.currentTarget.value) })} /></Field>}
    </div>
    <div class="tabs" role="tablist">{tabs.map(([k, l]) => <button type="button" role="tab" aria-selected={tab === k} class={`tab ${tab === k ? 'active' : ''}`} key={k} onClick={() => setTab(k)}>{l} <span class="badge">{counts[k]}</span></button>)}</div>
    <Split dir="column" size={split} onSize={setSplit}>
      <div class="scroll" role="tabpanel">{tab === 'columns' ? columnsTable : tab === 'indexes' ? indexesTab : tab === 'fks' ? fksTab : checksTab}</div>
      <div class="dz-preview">
        <div class="dz-preview-head"><span class="title">SQL preview</span><span class="muted">{planError ? '' : changeCount ? plural(changeCount, 'statement') : 'no changes'}</span><Spacer />
          <Btn icon="copy" title="Copy the SQL" disabled={!sql} onClick={async () => { if (await copyText(sql)) toast('SQL copied') }} /></div>
        {planError ? <div class="dz-quiet">{planError}{changedElsewhere && <> <button type="button" class="link" onClick={reload}>Reload</button></>}</div> : <pre class="dz-sql">{sql || '-- Nothing to change yet'}</pre>}
        {plan?.warnings.map((w, i) => <div class="dz-warn" key={i}><Icon name="warn" /> {w}</div>)}
      </div>
    </Split>
    <datalist id="dz-types">{TYPES[dialect].map((t) => <option key={t} value={t} />)}</datalist>
    <datalist id="dz-engines">{['InnoDB', 'MyISAM', 'MEMORY', 'Aria'].map((t) => <option key={t} value={t} />)}</datalist>
  </div>
}

function TargetTable({ conn, schema, value, self, onChange }: { conn: string; schema: string; value: string; self: string | null; onChange: (v: string) => void }) {
  const objs = useAsync(() => req('meta.objects', { conn, schema }), [conn, schema])
  const names = [...new Set([...(objs.data ?? []).filter((o) => o.kind === 'table').map((o) => o.name), ...(self ? [self] : []), ...(value ? [value] : [])])].filter(Boolean)
  return <select aria-label="Target table" value={value} onChange={(e) => onChange(e.currentTarget.value)}><option value="">{objs.loading ? 'loading…' : 'choose…'}</option>{names.map((n) => <option key={n}>{n}</option>)}</select>
}
function TargetColumns({ conn, fk, onChange }: { conn: string; fk: UFk; onChange: (v: string[]) => void }) {
  const t = useAsync(() => (fk.refTable ? req('meta.table', { conn, schema: fk.refSchema, table: fk.refTable }) : Promise.resolve(null)), [conn, fk.refSchema, fk.refTable])
  if (!fk.refTable) return <span class="muted">choose a table</span>
  const cols: Opt[] = (t.data?.columns ?? []).map((c) => [c.name, c.name])
  // Names that the table no longer has stay visible, so a stale key can be seen and fixed
  for (const c of fk.refColumns) if (!cols.some((x) => x[0] === c)) cols.push([c, c])
  return <ColPicker value={fk.refColumns} options={cols} title="Add column" onChange={onChange} />
}
