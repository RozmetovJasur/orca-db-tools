// Search the data: one text, every text-like column of every table of a schema.
import { useMemo, useRef, useState } from 'preact/hooks'
import type { RowKey, SearchHit } from '../src/protocol'
import { ident, literal } from '../src/sqltext'
import { Btn, Check, ErrorBox, Icon, useAsync } from './components'
import { Cancelled, cancelJob, errText, fmt, openTab, plural, req, runJob } from './core'
import type { ViewProps } from './views'

type Result = { hits: SearchHit[]; skipped: string[] }
const SHOW = 200

/** The filter that finds the row of a hit: its key, else the column's value. */
export function whereOf(type: Parameters<typeof ident>[0], h: SearchHit): string {
  const keyed = Object.entries(h.key)
  const eq = (c: string, v: string | null) => (v === null ? `${ident(type, c)} IS NULL` : `${ident(type, c)} = ${literal(type, v)}`)
  return keyed.length ? keyed.map(([c, v]) => eq(c, v)).join(' AND ') : eq(h.column, h.value)
}
const keyText = (k: RowKey) => Object.entries(k).map(([c, v]) => `${c} = ${v ?? 'NULL'}`).join(', ')

/** The value cut around the first match, the match marked. */
function Marked({ value, text, cs, exact }: { value: string; text: string; cs: boolean; exact: boolean }) {
  const at = exact ? 0 : (cs ? value : value.toLowerCase()).indexOf(cs ? text : text.toLowerCase())
  if (at < 0) return <span>{value.slice(0, 200)}</span>
  const from = Math.max(0, at - 60)
  const end = Math.min(value.length, at + text.length + 120)
  return <span>{from > 0 && '…'}{value.slice(from, at)}<mark>{value.slice(at, at + text.length)}</mark>{value.slice(at + text.length, end)}{end < value.length && '…'}</span>
}

export function SearchView({ spec, info, saved, remember }: ViewProps<'search'>) {
  const [text, setText] = useState((saved?.text as string) ?? '')
  const [cs, setCs] = useState(Boolean(saved?.cs))
  const [exact, setExact] = useState(Boolean(saved?.exact))
  const [only, setOnly] = useState<string[]>((saved?.only as string[]) ?? [])
  const [pick, setPick] = useState(false)
  const [filter, setFilter] = useState('')
  const [res, setRes] = useState<(Result & { text: string; cs: boolean; exact: boolean }) | null>((saved?.cache as never) ?? null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [more, setMore] = useState<Record<string, number>>({})
  const [skippedOpen, setSkippedOpen] = useState(false)
  const job = useRef<string | null>(null)
  const cache = useRef(res)
  const objs = useAsync(() => req('meta.objects', { conn: spec.conn, schema: spec.schema }), [spec.conn, spec.schema])
  const tables = (objs.data ?? []).filter((o) => o.kind === 'table').map((o) => o.name)

  const keep = (patch: Record<string, unknown>) => remember({ text, cs, exact, only, cache: cache.current, ...patch })
  const run = async () => {
    const q = text
    if (!q) return
    setBusy('Starting…'); setError(null); setRes(null); setOpen({}); setMore({})
    try {
      const r = await runJob<Result>(
        req('search.start', { conn: spec.conn, schema: spec.schema, text: q, tables: only.length ? only : undefined, caseSensitive: cs, exact }),
        (s) => setBusy(`${s.message || 'Searching'}${s.total ? ` (${s.done} of ${s.total} tables)` : ''}`), (id) => { job.current = id })
      const full = { ...r, text: q, cs, exact }
      setRes(full)
      cache.current = full
      keep({ cache: full })
      setOpen(Object.fromEntries([...new Set(r.hits.map((h) => h.table))].slice(0, 6).map((t) => [t, true])))
    } catch (e) { if (!(e instanceof Cancelled)) setError(errText(e)) } finally { setBusy(null); job.current = null }
  }

  const groups = useMemo(() => {
    const m = new Map<string, SearchHit[]>()
    for (const h of res?.hits ?? []) (m.get(h.table) ?? m.set(h.table, []).get(h.table) as SearchHit[]).push(h)
    return [...m.entries()]
  }, [res])
  const go = (h: SearchHit) => void openTab({ kind: 'table', conn: spec.conn, schema: spec.schema, name: h.table, objectKind: 'table', where: whereOf(info.type, h) }, true).catch((e) => setError(errText(e)))
  const shownTables = tables.filter((t) => t.toLowerCase().includes(filter.toLowerCase()))

  return <div class="view">
    <form class="toolbar sr-form" onSubmit={(e) => { e.preventDefault(); if (!busy) void run() }}>
      <Icon name="search" />
      <input class="sr-text" type="search" value={text} autofocus placeholder={`Text to find in ${spec.schema}`} aria-label="Text to find" spellcheck={false}
        onInput={(e) => { setText(e.currentTarget.value); keep({ text: e.currentTarget.value }) }} />
      <Check label="Case sensitive" checked={cs} onChange={(v) => { setCs(v); keep({ cs: v }) }} />
      <Check label="Whole value" checked={exact} onChange={(v) => { setExact(v); keep({ exact: v }) }} />
      <Btn icon="table" active={pick || only.length > 0} title="Limit the search to some tables" onClick={() => setPick(!pick)}>{only.length ? plural(only.length, 'table') : 'All tables'}</Btn>
      {busy ? <Btn icon="stop" danger onClick={() => job.current && void cancelJob(job.current)}>Cancel</Btn> : <button class="btn primary" disabled={!text}>Search</button>}
    </form>
    {pick && <div class="sr-pick">
      <div class="sr-pick-head">
        <input value={filter} placeholder="Filter tables" aria-label="Filter the table list" onInput={(e) => setFilter(e.currentTarget.value)} />
        <Btn onClick={() => { setOnly([]); keep({ only: [] }) }} disabled={!only.length}>All tables</Btn>
        <Btn onClick={() => { const v = [...new Set([...only, ...shownTables])]; setOnly(v); keep({ only: v }) }}>Select shown</Btn>
        <Btn icon="close" title="Close" onClick={() => setPick(false)} />
      </div>
      <div class="sr-pick-list">{objs.loading && !objs.data ? <span class="muted">Loading…</span> : shownTables.map((t) =>
        <Check key={t} label={t} checked={only.includes(t)} onChange={(on) => { const v = on ? [...only, t] : only.filter((x) => x !== t); setOnly(v); keep({ only: v }) }} />)}
        {!shownTables.length && !objs.loading && <span class="muted">No table matches.</span>}</div>
    </div>}
    {busy && <div class="sr-busy"><span class="spinner" /> {busy}</div>}
    {error && <ErrorBox text={error} onRetry={run} />}
    <div class="scroll sr-results">
      {!res && !busy && !error && <div class="empty">Type a text and press Enter. Every text, number and enum column of {only.length ? plural(only.length, 'table') : 'every table'} in {spec.schema} is searched.<br />Large tables take a while; Cancel keeps nothing half-done.</div>}
      {res && !res.hits.length && !busy && <div class="empty">No row contains “{res.text}”{res.exact ? ' as a whole value' : ''}.</div>}
      {groups.map(([table, hits]) => {
        const on = open[table] ?? false
        const n = more[table] ?? SHOW
        return <div key={table} class="sr-group">
          <button type="button" class="sr-group-head" aria-expanded={on} onClick={() => setOpen({ ...open, [table]: !on })}>
            <Icon name="chevron" cls={on ? 'rot-d' : ''} /><Icon name="table" /><span class="title mono">{table}</span><span class="badge">{plural(hits.length, 'hit')}</span>
          </button>
          {on && <table class="list-table sr-table">
            <colgroup><col style={{ width: '16%' }} /><col style={{ width: '56%' }} /><col style={{ width: '28%' }} /></colgroup><thead><tr><th>Column</th><th>Value</th><th>Row</th></tr></thead>
            <tbody>{hits.slice(0, n).map((h, i) => <tr key={i} tabIndex={0} class="sr-hit" title="Open this row in the table" onClick={() => go(h)} onKeyDown={(e) => { if (e.key === 'Enter') go(h) }}>
              <td class="mono">{h.column}</td><td class="sr-val"><Marked value={h.value} text={res?.text ?? ''} cs={res?.cs ?? false} exact={res?.exact ?? false} /></td>
              <td class="muted mono ellipsis sr-key">{keyText(h.key) || 'no key: filters by the value'}</td>
            </tr>)}</tbody>
          </table>}
          {on && hits.length > n && <div class="sr-more"><button type="button" class="link" onClick={() => setMore({ ...more, [table]: n + 500 })}>Show {fmt(Math.min(500, hits.length - n))} more of {fmt(hits.length - n)}</button></div>}
        </div>
      })}
      {res && res.skipped.length > 0 && <div class="sr-skipped">
        <button type="button" class="sr-group-head" aria-expanded={skippedOpen} onClick={() => setSkippedOpen(!skippedOpen)}><Icon name="chevron" cls={skippedOpen ? 'rot-d' : ''} /><Icon name="warn" /><span class="title">Not searched</span><span class="badge warn">{res.skipped.length}</span></button>
        {skippedOpen && <ul>{res.skipped.map((s, i) => <li key={i} class="mono">{s}</li>)}</ul>}
      </div>}
    </div>
    <div class="statusbar">{res ? <><span>{plural(res.hits.length, 'hit')} in {plural(groups.length, 'table')}</span>{res.skipped.length > 0 && <span>{res.skipped.length} not searched</span>}{res.hits.length >= 1000 && <span>The search may stop at its limit. Narrow the text or the tables.</span>}</> : <span>{spec.schema}</span>}</div>
  </div>
}
