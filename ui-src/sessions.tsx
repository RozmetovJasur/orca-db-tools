// Server sessions: who is connected, what they run, who blocks whom; cancel or terminate.
import { useEffect, useRef, useState } from 'preact/hooks'
import type { SessionInfo } from '../src/protocol'
import { Btn, Check, confirmDialog, ErrorBox, Select, Sep, Spacer, Spinner, toast } from './components'
import { errText, plural, req } from './core'
import type { ViewProps } from './views'

const fmtDur = (s: number | null) => (s === null ? '' : s < 1 ? '<1 s' : s < 60 ? `${Math.floor(s)} s` : s < 3600 ? `${Math.floor(s / 60)} m ${Math.floor(s % 60)} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m`)
type SortKey = 'id' | 'state' | 'user' | 'database' | 'seconds'

export function SessionsView({ spec, info, saved, remember }: ViewProps<'sessions'>) {
  const [rows, setRows] = useState<SessionInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [every, setEvery] = useState<string>((saved?.every as string) ?? '5')
  const [active, setActive] = useState(Boolean(saved?.active))
  const [sel, setSel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'seconds', dir: -1 })
  const [at, setAt] = useState<Date | null>(null)
  const inflight = useRef(false)

  const refresh = async () => {
    if (inflight.current) return
    inflight.current = true; setBusy(true)
    try { setRows(await req('admin.sessions', { conn: spec.conn })); setError(null); setAt(new Date()) } catch (e) { setError(errText(e)) } finally { inflight.current = false; setBusy(false) }
  }
  useEffect(() => { void refresh() }, [spec.conn])
  useEffect(() => { remember({ every, active }) }, [every, active])
  // Polling pauses while the tab is hidden, and catches up when it is shown again
  useEffect(() => {
    const ms = Number(every) * 1000
    if (!ms) return
    const tick = () => { if (document.visibilityState === 'visible') void refresh() }
    const t = setInterval(tick, ms)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick) }
  }, [every, spec.conn])

  const shown = (rows ?? []).filter((r) => !active || r.state === 'active').sort((a, b) => {
    const x = a[sort.key] ?? ''
    const y = b[sort.key] ?? ''
    return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sort.dir
  })
  const cur = rows?.find((r) => r.id === sel) ?? null
  const kill = async (r: SessionInfo, mode: 'cancel' | 'terminate') => {
    const what = mode === 'cancel' ? 'Cancel the running query' : 'Terminate the session'
    const ok = await confirmDialog(what, <>
      <p>{mode === 'cancel' ? 'The current query of' : 'The whole connection of'} session <b>{r.id}</b> ({r.user}{r.client ? `, ${r.client}` : ''}) {mode === 'cancel' ? 'is stopped; the connection stays.' : 'is closed, and an open transaction is rolled back.'}</p>
      {r.query && <pre class="sql-preview">{r.query.slice(0, 600)}</pre>}
    </>, mode === 'cancel' ? 'Cancel query' : 'Terminate', true)
    if (!ok) return
    try { await req('admin.kill', { conn: spec.conn, id: r.id, mode }); toast(mode === 'cancel' ? `Query of session ${r.id} cancelled` : `Session ${r.id} terminated`); await refresh() } catch (e) { toast(errText(e), 'error') }
  }
  const th = (k: SortKey, label: string) => <th aria-sort={sort.key === k ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}><button type="button" class="ss-sort" onClick={() => setSort({ key: k, dir: sort.key === k ? (-sort.dir as 1 | -1) : 1 })}>{label}{sort.key === k ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}</button></th>
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const i = shown.findIndex((r) => r.id === sel)
    const n = shown[Math.max(0, Math.min(shown.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]
    if (n) { setSel(n.id); document.getElementById(`ss-${n.id}`)?.scrollIntoView({ block: 'nearest' }) }
  }

  return <div class="view">
    <div class="toolbar">
      <Btn icon="refresh" title="Refresh now" onClick={refresh} />
      <Select value={every} title="Refresh automatically" options={[['0', 'Refresh: off'], ['2', 'Every 2 s'], ['5', 'Every 5 s'], ['10', 'Every 10 s']]} onChange={setEvery} />
      <Check label="Active only" checked={active} onChange={setActive} />
      <Sep />
      <Btn icon="stop" danger disabled={!cur || cur.self || !cur.query} title={cur?.self ? 'This is the session of DB Tools itself' : 'Stop the running query, keep the connection'} onClick={() => cur && kill(cur, 'cancel')}>Cancel query</Btn>
      <Btn icon="close" danger disabled={!cur || cur.self} title={cur?.self ? 'This is the session of DB Tools itself' : 'Close the connection'} onClick={() => cur && kill(cur, 'terminate')}>Terminate</Btn>
      <Spacer />{busy && <span class="spinner" />}<span class="muted">{info.label}</span>
    </div>
    {error && <ErrorBox text={error} onRetry={refresh} />}
    {!rows && !error ? <Spinner text="Reading sessions…" /> : <div class="scroll" tabIndex={0} onKeyDown={onKey} aria-label="Sessions. Arrow keys select a row">
      <table class="list-table ss-table">
        <thead><tr>{th('id', 'ID')}{th('state', 'State')}{th('user', 'User')}{th('database', 'Database')}<th>Client</th>{th('seconds', 'Duration')}<th>Wait</th><th>Blocked by</th><th>Query</th></tr></thead>
        <tbody>{shown.map((r) => <tr key={r.id} id={`ss-${r.id}`} class={`${sel === r.id ? 'selected' : ''} ${r.blockedBy ? 'ss-blocked' : ''} ${r.self ? 'ss-self' : ''}`} onClick={() => setSel(r.id)}>
          <td class="mono">{r.id}{r.self && <span class="badge" title="The connection DB Tools uses for this view"> you</span>}</td>
          <td><span class={`ss-state ${r.state === 'active' ? 'on' : ''}`}>{r.state ?? ''}</span></td>
          <td>{r.user}</td><td>{r.database ?? ''}</td><td class="ellipsis ss-client" title={r.application ?? ''}>{r.client ?? ''}{r.application ? ` · ${r.application}` : ''}</td>
          <td class="ss-num">{fmtDur(r.seconds)}</td><td class="muted">{r.wait ?? ''}</td>
          <td class="mono">{r.blockedBy ? <button type="button" class="link" onClick={(e) => { e.stopPropagation(); setSel(r.blockedBy) }}>{r.blockedBy}</button> : ''}</td>
          <td class="ss-query mono ellipsis">{r.query?.replace(/\s+/g, ' ') ?? ''}</td>
        </tr>)}</tbody>
      </table>
      {!shown.length && <div class="empty">{active ? 'No session is running a query right now.' : 'No sessions.'}</div>}
    </div>}
    {cur?.query && <div class="ss-full"><div class="ss-full-head"><span class="title">Query of session {cur.id}</span><Spacer /><Btn icon="close" title="Hide" onClick={() => setSel(null)} /></div><pre>{cur.query}</pre></div>}
    <div class="statusbar"><span>{plural(shown.length, 'session')}{rows && shown.length !== rows.length ? ` of ${rows.length}` : ''}</span>{rows && <span>{rows.filter((r) => r.blockedBy).length} blocked</span>}{at && <span>updated {at.toLocaleTimeString()}</span>}<span>{Number(every) ? `refreshing every ${every} s` : 'not refreshing'}</span></div>
  </div>
}
