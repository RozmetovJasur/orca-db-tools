// Compare two schemas (same server or not) and build the script that makes the target like the source.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { CompareItem, ConnInfo, DatabaseInfo, SchemaInfo } from '../src/protocol'
import { isPg } from '../src/sqltext'
import { Btn, Check, ErrorBox, Field, Icon, reviewAndRun, Select, Sep, Spacer, Split, toast, useAsync } from './components'
import { Cancelled, cancelJob, copyText, errText, openTab, plural, req, runJob } from './core'
import { diffRows } from './linediff'
import type { ViewProps } from './views'

type Side = { source: string; db: string; schema: string }
type Status = CompareItem['status']
/** Exactly what was compared: everything after the comparison (labels, SQL, the connection it runs on) comes from this, never from the pickers. */
type Ran = { src: { conn: string; schema: string; label: string }; dst: { conn: string; schema: string; label: string; readOnly: boolean; production: boolean } }
/** An item that drops or deletes something, or that the worker warned about, starts unticked. */
const risky = (i: CompareItem) => i.status === 'extra' || i.warnings.length > 0 || i.statements.some((s) => /\b(drop|truncate)\b/i.test(s))

const GROUPS: Array<[Status, string, string]> = [
  ['missing', 'Missing in target', 'will be created'],
  ['different', 'Different', 'will be altered'],
  ['extra', 'Extra in target', 'will be dropped']
]
const itemKey = (i: CompareItem) => `${i.kind}:${i.id}`
const semi = (s: string) => (/;\s*$/.test(s) ? s : `${s};`)

/** Splits a connection key into its source and database: "@id#db". */
function parts(conn: string | undefined): { source: string; db: string } {
  const at = (conn ?? '').indexOf('#')
  return at < 0 ? { source: conn ?? '', db: '' } : { source: conn!.slice(0, at), db: conn!.slice(at + 1) }
}
const connOf = (s: Side, current: string) => (s.db && s.db !== current ? `${s.source}#${s.db}` : s.source)

/** One side: where the schema lives. Tells the parent the connection and what it is. */
function Picker({ role, side, onChange, onInfo, sources, tone }: {
  role: string; side: Side; onChange: (s: Side) => void; onInfo: (i: ConnInfo | null, conn: string) => void; sources: Array<[string, string, boolean]>; tone: 'source' | 'target'
}) {
  const base = useAsync(() => (side.source ? req('conn.info', { conn: side.source }) : Promise.resolve(null)), [side.source])
  const pg = base.data ? isPg(base.data.type) : false
  const dbs = useAsync<DatabaseInfo[]>(() => (side.source && pg ? req('meta.databases', { conn: side.source }) : Promise.resolve([])), [side.source, pg])
  const current = dbs.data?.find((d) => d.current)?.name ?? ''
  const conn = side.source ? connOf(side, current) : ''
  const info = useAsync(() => (conn && base.data ? req('conn.info', { conn }) : Promise.resolve(null)), [conn, Boolean(base.data)])
  const schemas = useAsync<SchemaInfo[]>(() => (conn && base.data ? req('meta.schemas', { conn }) : Promise.resolve([])), [conn, Boolean(base.data)])
  useEffect(() => { onInfo(info.data ?? base.data, conn) }, [info.data, base.data, conn])
  // A schema that does not exist here is replaced by this database's own
  useEffect(() => {
    const list = schemas.data
    if (!list?.length || list.some((s) => s.name === side.schema)) return
    onChange({ ...side, schema: (list.find((s) => s.isDefault) ?? list.find((s) => !s.system) ?? list[0]).name })
  }, [schemas.data])
  const err = base.error ?? dbs.error ?? schemas.error
  return <div class={`cp-side ${tone}`}>
    <div class="cp-role"><span class="title">{role}</span>
      <span class="muted">{tone === 'target' ? 'this side is changed' : 'read only, the model'}</span></div>
    <div class="cp-fields">
      <Field label="Connection"><Select value={side.source} title={`${role} connection`} options={[['', 'Choose…'], ...sources.map(([k, l]) => [k, l] as [string, string])]} onChange={(source) => onChange({ source, db: '', schema: '' })} /></Field>
      {pg && <Field label="Database"><Select value={side.db || current} title={`${role} database`} options={(dbs.data ?? []).map((d) => [d.name, d.name] as [string, string])} onChange={(db) => onChange({ ...side, db, schema: '' })} /></Field>}
      <Field label="Schema"><Select value={side.schema} title={`${role} schema`} options={(schemas.data ?? []).map((s) => [s.name, s.name] as [string, string])} onChange={(schema) => onChange({ ...side, schema })} /></Field>
    </div>
    {info.data && <div class="cp-where muted ellipsis" title={`${info.data.label} ${info.data.host}:${info.data.port}`}>{info.data.type} {info.data.version} · {info.data.host}{info.data.production && <b class="cp-prod"> PRODUCTION</b>}{info.data.readOnly && <> · <Icon name="lock" /> read-only</>}</div>}
    {err && <div class="cp-err">{err}</div>}
  </div>
}

export function CompareView({ spec, saved, remember }: ViewProps<'compare'>) {
  const sources = useAsync(() => req('sources.list'), [])
  const init = (s: { conn: string; schema: string } | null | undefined, k: string): Side => {
    const sv = saved?.[k] as Side | undefined
    return sv ?? { ...parts(s?.conn), schema: s?.schema ?? '' }
  }
  const [src, setSrc] = useState<Side>(() => init(spec.source, 'src'))
  const [dst, setDst] = useState<Side>(() => init(spec.target, 'dst'))
  const [srcInfo, setSrcInfo] = useState<{ info: ConnInfo | null; conn: string }>({ info: null, conn: '' })
  const [dstInfo, setDstInfo] = useState<{ info: ConnInfo | null; conn: string }>({ info: null, conn: '' })
  const [items, setItems] = useState<CompareItem[] | null>((saved?.items as CompareItem[]) ?? null)
  const [checked, setChecked] = useState<Set<string>>(new Set((saved?.checked as string[]) ?? []))
  const [sel, setSel] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [script, setScript] = useState(Boolean(saved?.script ?? true))
  const [split, setSplit] = useState(Number(saved?.split) || 30)
  const job = useRef<string | null>(null)
  const [ran, setRan] = useState<Ran | null>((saved?.ran as Ran) ?? null)

  useEffect(() => { remember({ src, dst, items, checked: [...checked], script, split, ran }) }, [src, dst, items, checked, script, split, ran])

  const list = (sources.data ? [
    ...sources.data.projects.map((p) => [p.name, `${p.label}${p.status !== 'running' ? ` (${p.status})` : ''}`, true] as [string, string, boolean]),
    ...sources.data.profiles.map((p) => [`@${p.id}`, p.name, true] as [string, string, boolean])
  ] : [])
  const same = Boolean(srcInfo.conn && srcInfo.conn === dstInfo.conn && src.schema === dst.schema)
  const ready = Boolean(srcInfo.conn && dstInfo.conn && src.schema && dst.schema && !same)

  const pickersNow = (): Ran => ({
    src: { conn: srcInfo.conn, schema: src.schema, label: srcInfo.info?.label ?? srcInfo.conn },
    dst: { conn: dstInfo.conn, schema: dst.schema, label: dstInfo.info?.label ?? dstInfo.conn, readOnly: Boolean(dstInfo.info?.readOnly), production: Boolean(dstInfo.info?.production) }
  })
  const compare = async (again?: Ran) => {
    const r = again ?? pickersNow()
    setBusy('Starting…'); setError(null); setItems(null); setSel(null)
    try {
      const res = await runJob<CompareItem[]>(
        req('compare.start', { source: { conn: r.src.conn, schema: r.src.schema }, target: { conn: r.dst.conn, schema: r.dst.schema } }),
        (s) => setBusy(s.total ? `${s.message || 'Comparing'} (${s.done} of ${s.total})` : s.message || 'Comparing…'), (id) => { job.current = id })
      setItems(res)
      setRan(r)
      // Creating and altering is the usual wish; dropping must be asked for
      setChecked(new Set(res.filter((i) => !risky(i)).map(itemKey)))
      setSel(res[0] ? itemKey(res[0]) : null)
    } catch (e) { if (!(e instanceof Cancelled)) setError(errText(e)) } finally { setBusy(null); job.current = null }
  }
  const swap = () => { const s = src; setSrc(dst); setDst(s); setItems(null); setChecked(new Set()) }

  const byGroup = useMemo(() => GROUPS.map(([st, label, what]) => ({ st, label, what, rows: (items ?? []).filter((i) => i.status === st) })), [items])
  const picked = useMemo(() => byGroup.flatMap((g) => g.rows).filter((i) => checked.has(itemKey(i))), [byGroup, checked])
  const statements = picked.flatMap((i) => i.statements)
  const sql = statements.map(semi).join('\n')
  const drops = picked.some(risky)
  // The pickers may have moved on since the comparison; the result then belongs to something else
  const stale = Boolean(items && ran && (ran.src.conn !== srcInfo.conn || ran.src.schema !== src.schema || ran.dst.conn !== dstInfo.conn || ran.dst.schema !== dst.schema))
  const ro = Boolean(ran?.dst.readOnly)
  const toggle = (k: string, on: boolean) => setChecked((c) => { const n = new Set(c); if (on) n.add(k); else n.delete(k); return n })
  const current = items?.find((i) => itemKey(i) === sel) ?? null
  const targetName = ran ? `${ran.dst.label} / ${ran.dst.schema}` : ''
  const sourceName = ran ? `${ran.src.label} / ${ran.src.schema}` : ''

  const execute = async () => {
    if (!ran || stale) return
    const r = ran
    const warnings = [`This runs on the TARGET: ${targetName}${r.dst.production ? ' (production)' : ''}. The source is not touched.`,
      ...(drops ? ['The script drops or deletes things. This cannot be undone.'] : []), ...picked.flatMap((i) => i.warnings.map((w) => `${i.name}: ${w}`))]
    const ok = await reviewAndRun(`Change ${targetName}`, r.dst.conn, { statements, warnings }, { ok: 'Execute on target', danger: drops || r.dst.production, schema: r.dst.schema, readOnly: r.dst.readOnly })
    if (ok) { toast(`${plural(statements.length, 'statement')} executed on ${targetName}`); void compare(r) }
  }
  const console_ = () => void openTab({ kind: 'console', conn: (ran as Ran).dst.conn, schema: (ran as Ran).dst.schema, sql }, true).catch((e) => toast(errText(e), 'error'))

  const detail = current && (() => {
    const rows = current.sourceDdl || current.targetDdl ? diffRows(current.targetDdl ?? '', current.sourceDdl ?? '') : []
    return <div class="cp-detail">
      <div class="cp-detail-head"><Icon name={current.kind === 'table' ? 'table' : current.kind === 'view' ? 'view' : current.kind === 'function' || current.kind === 'procedure' ? 'function' : current.kind === 'sequence' ? 'sequence' : 'type'} />
        <span class="title mono">{current.name}</span><span class="badge">{current.kind}</span><span class={`cp-tag ${current.status}`}>{GROUPS.find((g) => g[0] === current.status)?.[1]}</span></div>
      {current.warnings.length > 0 && <div class="cp-warns">{current.warnings.map((w, i) => <div class="warning" key={i}><Icon name="warn" /> {w}</div>)}</div>}
      {current.details.length > 0 && <ul class="cp-details">{current.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
      {current.statements.length > 0 && <><div class="section-title">Statements for the target</div><pre class="cp-stmts">{current.statements.map(semi).join('\n')}</pre></>}
      {rows.length > 0 && <>
        <div class="section-title">DDL: target (left) against source (right)</div>
        <div class="cp-diff" role="table">
          <div class="cp-diff-head"><span>Target: {targetName}</span><span>Source: {sourceName}</span></div>
          {rows.map((r, i) => <div class={`cp-row ${r.kind}`} key={i}><pre class="l">{r.l ?? ' '}</pre><pre class="r">{r.r ?? ' '}</pre></div>)}
        </div>
      </>}
    </div>
  })()

  return <div class="view">
    <div class="cp-top">
      <Picker role="Source" tone="source" side={src} sources={list} onChange={setSrc} onInfo={(info, conn) => setSrcInfo({ info, conn })} />
      <div class="cp-mid"><Btn title="Swap source and target" onClick={swap}>⇄</Btn><span class="muted">source → target</span></div>
      <Picker role="Target" tone="target" side={dst} sources={list} onChange={setDst} onInfo={(info, conn) => setDstInfo({ info, conn })} />
    </div>
    <div class="toolbar">
      {busy ? <Btn icon="stop" danger onClick={() => job.current && void cancelJob(job.current)}>Cancel</Btn> : <Btn icon="play" primary disabled={!ready} onClick={() => void compare()} title={same ? 'Source and target are the same schema' : undefined}>Compare</Btn>}
      {busy && <span class="muted"><span class="spinner" /> {busy}</span>}
      {same && <span class="cp-warnline"><Icon name="warn" /> Source and target are the same schema.</span>}
      {stale && !busy && <span class="cp-warnline"><Icon name="warn" /> This result is for {sourceName} to {targetName}, not for the pickers above. Compare again.</span>}
      <Spacer />
      {items && <>
        <Btn icon="format" active={script} title="Show the migration script" onClick={() => setScript(!script)}>Migration script</Btn>
        <Sep />
        <Btn icon="copy" disabled={!sql || stale} title="Copy the script" onClick={async () => { if (await copyText(sql)) toast('Script copied') }}>Copy</Btn>
        <Btn icon="console" disabled={!sql || stale} title={`Open the script in a console on ${targetName}`} onClick={console_}>Open in console</Btn>
        <Btn icon="play" danger={drops} primary={!drops} disabled={!statements.length || ro || stale || Boolean(busy)} title={ro ? 'The target connection is read-only' : `Changes ${targetName}, after you review the SQL`} onClick={execute}>Execute on target…</Btn>
      </>}
    </div>
    {error && <ErrorBox text={error} onRetry={() => void compare()} />}
    {!items && !busy && !error && <div class="empty">Choose a source and a target, then press Compare.<br />Differences are listed as seen from the target: what it lacks, where it differs and what it has extra.</div>}
    {items && !items.length && <div class="empty">The schemas are identical. Nothing to change in {targetName}.</div>}
    {items && items.length > 0 && (() => { const main = <div class="cp-main">
        <div class="cp-list scroll" role="listbox" aria-label="Differences">
          {byGroup.filter((g) => g.rows.length).map((g) => {
            const all = g.rows.every((r) => checked.has(itemKey(r)))
            return <div key={g.st}>
              <div class={`cp-group ${g.st}`}><Check label={<><b>{g.label}</b> <span class="muted">{g.rows.length} · {g.what}</span></>} checked={all} onChange={(on) => setChecked((c) => { const n = new Set(c); for (const r of g.rows) on ? n.add(itemKey(r)) : n.delete(itemKey(r)); return n })} /></div>
              {g.rows.map((i) => <div key={itemKey(i)} role="option" aria-selected={sel === itemKey(i)} tabIndex={0} class={`cp-item ${sel === itemKey(i) ? 'selected' : ''}`} onClick={() => setSel(itemKey(i))}
                onKeyDown={(e) => { if (e.key === ' ') { e.preventDefault(); toggle(itemKey(i), !checked.has(itemKey(i))) } }}>
                <input type="checkbox" aria-label={`Include ${i.name}`} checked={checked.has(itemKey(i))} onClick={(e) => e.stopPropagation()} onChange={(e) => toggle(itemKey(i), e.currentTarget.checked)} />
                <span class="ellipsis mono">{i.name}</span>{risky(i) && <span class="cp-risk" title={i.warnings[0] ?? 'Drops or deletes something'}><Icon name="warn" /></span>}<span class="badge">{i.kind}</span>
              </div>)}
            </div>
          })}
        </div>
        <div class="cp-right scroll">{detail || <div class="empty">Select an item to see what differs.</div>}</div>
      </div>
      const scriptPane = <div class="cp-script">
        <div class="cp-script-head"><span class="title">Migration script</span><span class="muted">{plural(picked.length, 'item')} · {plural(statements.length, 'statement')} · runs on <b>{targetName}</b></span>
          {drops && <span class="cp-warnline"><Icon name="warn" /> drops objects</span>}</div>
        <pre class="cp-sql">{sql || '-- Tick the items to include'}</pre>
      </div>
      return script ? <Split dir="column" size={split} onSize={setSplit}>{[main, scriptPane]}</Split> : main })()}
    <div class="statusbar">{items ? <><span>{plural(items.length, 'difference')}</span><span>{plural(picked.length, 'item')} selected</span></> : <span>Ready</span>}</div>
  </div>
}
