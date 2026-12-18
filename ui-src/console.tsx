// SQL console: editor on top, results below. One database session per tab, so transactions,
// temporary tables and SET last between runs.
import { format } from 'sql-formatter'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { Cell, Field, JobStatus, PlanNode, StatementResult, TxMode } from '../src/protocol'
import { bindParameters, parametersOf, riskOf, splitStatements } from '../src/sqltext'
import { attempt, Btn, Check, confirmDialog, dialog, ErrorBox, Icon, Select, Sep, showMenu, Spacer, Spinner, Split, toast } from './components'
import { cancelJob, Cancelled, copyText, errText, fmt, fmtMs, followJob, load, MOD, mod, openTab, plural, req, runJob, save } from './core'
import { COPY_FORMATS, copyAs, rememberCopy, type CopyFormat } from './copyas'
import { goToTable } from './explorer'
import { exportDialog } from './export'
import { Grid, rect, selectionInfo, type Selection } from './grid'
import { SqlEditor, type Completion, type SqlEditorApi } from './sql-editor'
import { ValuePane } from './value'
import type { ViewProps } from './views'

type ResultTab = { id: string; title: string; sql: string; fields: Field[]; rows: Cell[][]; clipped: Set<string>; truncated: boolean; ms: number; pinned: boolean }
type PlanTab = { id: string; title: string; plan: PlanNode | null; text: string; pinned: boolean }
type LogEntry = { at: number; sql: string; ok: boolean; text: string; notices: string[] }
type Saved = { running?: { job: string; sql: string; from: number; marked: boolean }; text?: string; mode?: TxMode; schema?: string | null; limit?: number; size?: number; active?: string; pane?: boolean; cache?: { tabs: Array<ResultTab | PlanTab>; log: LogEntry[] } }

const LIMITS: Array<[string, string]> = [['100', '100 rows'], ['500', '500 rows'], ['1000', '1 000 rows'], ['5000', '5 000 rows'], ['50000', '50 000 rows']]
const isPlan = (t: ResultTab | PlanTab): t is PlanTab => 'plan' in t
/** "select * from t where …": data that can be edited as a table. */
const SIMPLE = /^\s*select\s+\*\s+from\s+((?:["`]?[\w$]+["`]?\.)?["`]?[\w$]+["`]?)\s*(?:where\s+([\s\S]+?))?\s*(?:order\s+by\s+[\w\s,."`]+?)?\s*(?:limit\s+\d+(?:\s+offset\s+\d+)?)?\s*;?\s*$/i

export function ConsoleView({ spec, info, tab, saved, request: asked, remember }: ViewProps<'console'>) {
  const s = (saved ?? {}) as Saved
  // A new request brings its own SQL; it goes below what the console already holds
  const request = asked && spec.sql && !(s.text ?? '').includes(spec.sql.trim()) ? spec.sql.trim() : null
  const initial = [s.text?.trimEnd(), request].filter(Boolean).join('\n\n') || (asked ? spec.sql ?? '' : '')
  const text = useRef(initial)
  const editor = useRef<SqlEditorApi | null>(null)
  const [mode, setMode] = useState<TxMode>(s.mode ?? 'auto')
  const [schema, setSchema] = useState<string>((asked ? spec.schema ?? s.schema : s.schema ?? spec.schema) ?? info.defaultSchema)
  const [limit, setLimit] = useState(String(s.limit ?? 500))
  const [size, setSize] = useState(s.size ?? 55)
  const [tabs, setTabs] = useState<Array<ResultTab | PlanTab>>(s.cache?.tabs ?? [])
  const [log, setLog] = useState<LogEntry[]>(s.cache?.log ?? [])
  const [active, setActive] = useState(s.active ?? 'log')
  const [pane, setPane] = useState(Boolean(s.pane))
  const [inTx, setInTx] = useState(false)
  const [run, setRun] = useState<{ job: string | null; since: number; status: JobStatus | null } | null>(null)
  const [completion, setCompletion] = useState<Completion | null>(null)
  const [schemas, setSchemas] = useState<string[]>([schema].filter(Boolean))
  const [history, setHistory] = useState<string[]>([])
  const params = useRef<Record<string, { value: string; raw: boolean }>>({})
  const counter = useRef(tabs.length)
  const running = useRef(false)
  // The run in progress, so that a reloaded page finds its result again
  const active_ = useRef<Saved['running']>(undefined)

  const keep = () => remember({
    running: active_.current, text: text.current, mode, schema, limit: Number(limit), size, active, pane,
    // Results stay in the worker's memory while Orca reloads the page; very large ones are run again
    cache: tabs.reduce((n, t) => n + (isPlan(t) ? 1 : t.rows.length * t.fields.length), 0) < 60_000 && JSON.stringify(tabs).length < 700_000 ? { tabs, log: log.slice(-50) } : { tabs: [], log: log.slice(-50) }
  })
  const keepRef = useRef(keep)
  keepRef.current = keep
  useEffect(keep, [mode, schema, limit, size, active, pane, tabs, log])
  const loadCompletion = () => { req('meta.completion', { conn: spec.conn }).then(setCompletion, () => undefined) }
  useEffect(() => {
    loadCompletion()
    req('meta.schemas', { conn: spec.conn }).then((l) => setSchemas(l.filter((x) => !x.system || x.name === schema).map((x) => x.name)), () => undefined)
    req('console.state', { tab }).then((x) => setInTx(x.inTransaction), () => undefined)
    load<string[]>(`history:${spec.conn}`, []).then(setHistory)
    editor.current?.focus()
    if (s.running) void follow(s.running)
  }, [])

  const askParameters = async (sql: string): Promise<string | null> => {
    const names = parametersOf(sql, info.type)
    if (!names.length) return sql
    const v = await dialog<Record<string, { value: string; raw: boolean }>>('Parameters', (close) => <ParameterForm names={names} last={params.current} close={close} />)
    if (!v) return null
    params.current = { ...params.current, ...v }
    return bindParameters(sql, info.type, v)
  }

  const execute = async (sql: string, from: number, cap = Number(limit)) => {
    if (running.current) return
    const list = splitStatements(sql, info.type)
    if (!list.length) return
    const risks = [...new Set(list.map((x) => riskOf(x.sql, info.type)).filter(Boolean))]
    if ((risks.length || (info.production && mode === 'auto' && list.some((x) => !/^[\s(]*(select|with|show|explain|describe|desc|values|table|use|set)\b/i.test(x.sql))))
      && !(await confirmDialog(info.production ? `Run on PRODUCTION (${info.label})?` : 'Run this statement?', <><div>{risks.length ? `Contains: ${risks.join(', ')}.` : 'This changes data on a production database.'} {mode === 'manual' ? 'It stays in the open transaction until you commit.' : 'It takes effect at once and cannot be undone.'}</div><pre class="sql-preview">{sql.slice(0, 3000)}</pre></>, 'Run', true))) return
    running.current = true
    const bound = await askParameters(sql)
    if (bound === null) { running.current = false; return }
    setRun({ job: null, since: Date.now(), status: null })
    try {
      const { jobId } = await req('console.run', { conn: spec.conn, tab, sql: bound, from, schema: schema || null, mode, limit: cap })
      const h = [sql.trim(), ...history.filter((x) => x !== sql.trim())].slice(0, 100)
      // Orca refuses large values: the newest entries that fit
      while (JSON.stringify(h).length > 50_000) h.pop()
      setHistory(h)
      save(`history:${spec.conn}`, h)
      await follow({ job: jobId, sql: bound, from, marked: bound === sql })
    } catch (e) {
      setLog((l) => [...l, { at: Date.now(), sql, ok: false, text: errText(e), notices: [] }]); setActive('log')
      req('console.state', { tab }).then((x) => setInTx(x.inTransaction), () => undefined)
      running.current = false
      setRun(null)
    }
  }
  /** Waits for a run and shows what it gave, also after the page was reloaded meanwhile. */
  const follow = async (r0: NonNullable<Saved['running']>) => {
    running.current = true
    active_.current = r0
    keepRef.current()
    setRun({ job: r0.job, since: Date.now(), status: null })
    type Answer = { results: StatementResult[]; inTransaction: boolean; schema: string | null }
    try {
      const a = await followJob<Answer>(r0.job, (status) => setRun((r) => r && { ...r, status })).catch((e) => {
        // Stopped: what ran before has taken effect and must show
        if (e instanceof Cancelled && e.result) return e.result as Answer
        throw e
      })
      setInTx(a.inTransaction)
      if (a.schema && a.schema !== schema) { setSchema(a.schema); setSchemas((l) => (l.includes(a.schema as string) ? l : [...l, a.schema as string])) }
      const made: ResultTab[] = []
      const entries: LogEntry[] = []
      for (const r of a.results) {
        entries.push({
          at: Date.now(), sql: r.sql, ok: r.kind !== 'error', notices: r.notices,
          text: r.kind === 'rows' ? `${plural(r.rowCount, 'row')}${r.truncated ? ' (more available)' : ''} in ${fmtMs(r.ms)}` : r.kind === 'command' ? `${r.command}${r.rowCount === null ? '' : `: ${plural(r.rowCount, 'row')} affected`} in ${fmtMs(r.ms)}` : [r.message, r.hint && `Hint: ${r.hint}`].filter(Boolean).join('\n')
        })
        if (r.kind === 'rows') made.push(await fetchResult(r, ++counter.current))
        // Parameters shift offsets, so the mark is only right without them
        if (r.kind === 'error' && r0.marked) editor.current?.markError(r.from + (r.position ?? 0))
      }
      setLog((l) => [...l, ...entries].slice(-300))
      setTabs((t) => [...t.filter((x) => x.pinned), ...made])
      setActive(a.results.some((r) => r.kind === 'error') || !made.length ? 'log' : made[0].id)
      if (a.results.some((x) => /^\s*(create|alter|drop|rename)\b/i.test(x.sql))) loadCompletion()
    } catch (e) {
      if (!(e instanceof Cancelled)) { setLog((l) => [...l, { at: Date.now(), sql: r0.sql, ok: false, text: errText(e), notices: [] }]); setActive('log') }
      req('console.state', { tab }).then((x) => setInTx(x.inTransaction), () => undefined)
    } finally {
      running.current = false
      active_.current = undefined
      setRun(null)
      keepRef.current()
    }
  }
  const fetchResult = async (r: Extract<StatementResult, { kind: 'rows' }>, n: number): Promise<ResultTab> => {
    const rows: Cell[][] = []
    const clipped = new Set<string>()
    while (rows.length < r.rowCount) {
      const a = await req('console.rows', { resultId: r.resultId, offset: rows.length, limit: 5000 })
      if (!a.rows.length) break
      for (const [x, c] of a.clipped) clipped.add(`${x + rows.length}:${c}`)
      rows.push(...a.rows)
    }
    const table = /\bfrom\s+["`]?(?:[\w$]+["`]?\.["`]?)?([\w$]+)/i.exec(r.sql)?.[1]
    return { id: r.resultId, title: table ?? `Result ${n}`, sql: r.sql, fields: r.fields, rows, clipped, truncated: r.truncated, ms: r.ms, pinned: false }
  }
  const explain = async (analyze: boolean) => {
    const c = editor.current?.current()
    if (!c || running.current) return
    running.current = true
    const bound = await askParameters(c.sql)
    if (bound === null) { running.current = false; return }
    setRun({ job: null, since: Date.now(), status: null })
    try {
      const a = await runJob<{ plan: PlanNode | null; text: string }>(req('console.explain', { conn: spec.conn, tab, sql: bound, schema: schema || null, analyze }), undefined, (job) => setRun((r) => r && { ...r, job }))
      const t: PlanTab = { id: `plan${Date.now()}`, title: analyze ? 'Plan (actual)' : 'Plan', ...a, pinned: false }
      setTabs((x) => [...x.filter((y) => y.pinned || !isPlan(y)), t])
      setActive(t.id)
    } catch (e) {
      if (!(e instanceof Cancelled)) { setLog((l) => [...l, { at: Date.now(), sql: `EXPLAIN ${c.sql}`, ok: false, text: errText(e), notices: [] }]); setActive('log') }
    } finally { running.current = false; setRun(null) }
  }
  const runCurrent = () => { const c = editor.current?.current(); if (c) void execute(c.sql, c.from) }
  const runAll = () => { void execute(editor.current?.getText() ?? '', 0) }
  const endTx = (action: 'commit' | 'rollback') => attempt(async () => {
    try { setInTx((await req('console.transaction', { tab, action })).inTransaction) } catch (e) { setInTx((await req('console.state', { tab })).inTransaction); throw e }
    setLog((l) => [...l, { at: Date.now(), sql: action.toUpperCase(), ok: true, text: action === 'commit' ? 'Committed' : 'Rolled back', notices: [] }])
    toast(action === 'commit' ? 'Committed' : 'Rolled back')
  })
  const changeMode = (m: TxMode) => {
    if (m === 'auto' && inTx) return toast('Commit or roll back the open transaction first', 'error')
    setMode(m)
  }
  const reformat = () => attempt(() => {
    const e = editor.current
    if (!e) return
    const opts = { language: info.type === 'postgres' ? 'postgresql' : info.type, keywordCase: 'upper' } as const
    const part = e.selection()
    if (part) e.insert(format(part.sql, opts))
    else e.setText(format(e.getText(), opts))
  })
  const close = (id: string) => { setTabs((t) => t.filter((x) => x.id !== id)); if (active === id) setActive('log') }
  const current = tabs.find((t) => t.id === active)

  return <div class="view" onKeyDown={(e) => {
    if (mod(e) && e.altKey && e.key.toLowerCase() === 'l') { e.preventDefault(); reformat() }
    if (mod(e) && e.key.toLowerCase() === 'o') { e.preventDefault(); goToTable(info, (t) => attempt(() => openTab(t))) }
    if (mod(e) && e.key === 'F2' && run?.job) void cancelJob(run.job)
  }}>
    <div class="toolbar">
      <Btn icon="play" id="run" primary title={`Run the selection or the statement under the caret (${MOD}Enter)`} disabled={Boolean(run)} onClick={runCurrent} />
      <Btn icon="playAll" id="runAll" title={`Run everything (${MOD}Shift+Enter)`} disabled={Boolean(run)} onClick={runAll} />
      <Btn icon="stop" id="cancel" danger title="Stop the running statement" disabled={!run?.job} onClick={() => run?.job && cancelJob(run.job)} />
      <Btn icon="explain" title="Explain plan" disabled={Boolean(run)} onClick={(e) => showMenu(e, [{ label: 'Explain plan', onClick: () => explain(false) }, { label: 'Explain and run (actual times)', hint: info.type === 'postgres' ? 'changes are undone' : 'SELECT only', onClick: () => explain(true) }])} />
      <Sep />
      <Select id="txMode" title="Transaction mode" value={mode} options={[['auto', 'Tx: auto'], ['manual', 'Tx: manual']]} onChange={changeMode} />
      <Btn icon="check" id="commit" title="Commit" disabled={!inTx || Boolean(run)} onClick={() => endTx('commit')} />
      <Btn icon="undo" id="rollback" title="Roll back" disabled={!inTx || Boolean(run)} onClick={() => endTx('rollback')} />
      {inTx && <span class="badge warn" id="inTx">transaction open</span>}
      <Sep />
      <Btn icon="history" title="Query history" onClick={() => historyDialog(history, (q) => { const e = editor.current; if (!e) return; const t = e.getText().trimEnd(); e.setText(t ? `${t}\n\n${q}` : q); e.focus() })} />
      <Btn icon="format" title={`Reformat SQL (${MOD}Alt+L)`} onClick={reformat} />
      <Btn icon="add" title="New console" onClick={() => attempt(() => openTab({ kind: 'console', conn: spec.conn, schema }, true))} />
      <Spacer />
      <span class="crumbs ellipsis"><Icon name="database" /><span class="ellipsis" title={`${info.type} ${info.version} · ${info.user}@${info.host}:${info.port}`}>{info.label}</span>{info.readOnly && <span class="badge">read-only</span>}</span>
      <Select id="schema" title={info.type === 'postgres' ? 'Default schema' : 'Default database'} value={schema} options={schemas.map((x) => [x, x])} onChange={setSchema} />
      <Select title="Rows to fetch" value={limit} options={LIMITS} onChange={setLimit} />
    </div>
    <Split dir="column" size={size} onSize={setSize}>{[
      <SqlEditor key="e" type={info.type} value={initial} completion={completion} defaultSchema={schema} showStatement placeholder={`SELECT …   (${MOD}Enter runs the statement under the caret)`}
        onChange={(t) => { text.current = t; keepRef.current() }} onRun={(x) => execute(x.sql, x.from)} onRunAll={runAll} api={(a) => { editor.current = a }} />,
      <div class="view" key="r">
        <div class="tabs" role="tablist">
          <button class={`tab ${active === 'log' ? 'active' : ''}`} role="tab" onClick={() => setActive('log')}><Icon name="console" />Output</button>
          {tabs.map((t) => <div key={t.id} class={`tab ${active === t.id ? 'active' : ''}`} role="tab" tabIndex={0} title={isPlan(t) ? t.title : t.sql.slice(0, 500)} onClick={() => setActive(t.id)} onKeyDown={(e) => { if (e.key === 'Enter') setActive(t.id) }}
            onContextMenu={(e) => showMenu(e, [{ label: t.pinned ? 'Unpin' : 'Pin', icon: 'pin', onClick: () => setTabs((l) => l.map((x) => (x.id === t.id ? { ...x, pinned: !x.pinned } : x))) }, { label: 'Close', icon: 'close', onClick: () => close(t.id) }, { label: 'Close others', onClick: () => setTabs([t]) }])}>
            <Icon name={t.pinned ? 'pin' : isPlan(t) ? 'explain' : 'table'} />{t.title}<button class="link" title="Close" onClick={(e) => { e.stopPropagation(); close(t.id) }}><Icon name="close" /></button>
          </div>)}
        </div>
        {run ? <Running since={run.since} status={run.status} onCancel={() => run.job && cancelJob(run.job)} />
          : !current ? <Output log={log} onSql={(q) => { editor.current?.insert(q) }} />
            : isPlan(current) ? <PlanView t={current} />
              : <ResultView key={current.id} t={current} info={info} conn={spec.conn} schema={schema} pane={pane} setPane={setPane} onMore={() => { const next = LIMITS.find(([n]) => Number(n) > current.rows.length); if (next) { setLimit(next[0]); void execute(current.sql, 0, Number(next[0])) } }} />}
      </div>
    ]}</Split>
  </div>
}

function Running({ since, status, onCancel }: { since: number; status: JobStatus | null; onCancel: () => void }) {
  const [, tick] = useState(0)
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 200); return () => clearInterval(t) }, [])
  const ms = Date.now() - since
  return <div class="empty"><span class="spinner" /> Running{ms > 900 ? ` · ${fmtMs(ms)}` : '…'}{status && (status.total ?? 0) > 1 ? ` · statement ${status.done + 1} of ${status.total}` : ''}{ms > 900 && <> <button class="link" onClick={onCancel}>Stop</button></>}</div>
}

function Output({ log, onSql }: { log: LogEntry[]; onSql: (q: string) => void }) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [log.length])
  if (!log.length) return <div class="empty">Results and messages show here</div>
  return <div class="scroll log">{log.map((l, i) => <div class="entry" key={i}>
    <div class="sql" onDblClick={() => onSql(l.sql)}>{new Date(l.at).toLocaleTimeString()}  {l.sql.length > 600 ? `${l.sql.slice(0, 600)}…` : l.sql}</div>
    {l.notices.map((n) => <div class="muted">{n}</div>)}<div class={l.ok ? 'good' : 'bad'}>{l.text}</div>
  </div>)}<div ref={end} /></div>
}

function ResultView({ t, info, conn, schema, pane, setPane, onMore }: { t: ResultTab; info: ViewProps<'console'>['info']; conn: string; schema: string; pane: boolean; setPane: (v: boolean) => void; onMore: () => void }) {
  const [sel, setSel] = useState<Selection | null>(null)
  const [widths, setWidths] = useState<Record<string, number>>({})
  const [order, setOrder] = useState<{ c: number; dir: 'asc' | 'desc' } | null>(null)
  const [size, setSize] = useState(30)
  // Sorting here only rearranges the fetched rows; numbers by value, text by language
  const index = t.rows.map((_, i) => i)
  if (order) {
    const numeric = /int|numeric|decimal|float|double|real|year/i.test(t.fields[order.c].type)
    index.sort((a, b) => {
      const x = t.rows[a][order.c]; const y = t.rows[b][order.c]
      if (x === y) return a - b
      if (x === null) return 1
      if (y === null) return -1
      const n = numeric ? Number(x) - Number(y) : x < y ? -1 : 1
      return order.dir === 'asc' ? n : -n
    })
  }
  const cell = (r: number, c: number) => ({ text: t.rows[index[r]][c], clipped: t.clipped.has(`${index[r]}:${c}`) })
  const full = async (r: number, c: number): Promise<Cell> => {
    if (!cell(r, c).clipped) return cell(r, c).text
    const { value } = await req('console.cell', { resultId: t.id, row: index[r], column: c })
    t.rows[index[r]][c] = value
    t.clipped.delete(`${index[r]}:${c}`)
    return value
  }
  const simple = SIMPLE.exec(t.sql)
  const target = simple?.[1].split('.').map((x) => x.replace(/^["`]|["`]$/g, ''))
  const copy = (x: Selection, f: CopyFormat) => attempt(async () => {
    const b = rect(x)
    const rows: Cell[][] = []
    for (let r = b.r1; r <= b.r2; r++) { const row: Cell[] = []; for (let c = b.c1; c <= b.c2; c++) row.push(await full(r, c)); rows.push(row) }
    const out = rows.length === 1 && rows[0].length === 1 && f === 'tsv' ? rows[0][0] ?? '' : copyAs(f, { type: info.type, fields: t.fields.slice(b.c1, b.c2 + 1), rows, table: target?.[target.length - 1] ?? 'my_table', keys: [t.fields[b.c1].name] })
    if (f === 'tsv') rememberCopy(out, rows)
    if (await copyText(out)) toast(rows.length === 1 && rows[0].length === 1 ? 'Value copied' : `${plural(rows.length, 'row')} copied`)
    else toast('The clipboard is not available here', 'error')
  })
  const columns = t.fields.map((f, c) => ({ name: f.name, type: f.type, sort: order?.c === c ? order.dir : undefined }))
  const grid = t.fields.length ? <Grid columns={columns} rowCount={t.rows.length} cell={cell} full={full} widths={widths} onWidths={setWidths} onSelect={setSel} onCopy={(x) => copy(x, 'tsv')}
    onSort={(c) => setOrder(order?.c !== c ? { c, dir: 'asc' } : order.dir === 'asc' ? { c, dir: 'desc' } : null)}
    onMenu={(e, x) => showMenu(e, [{ label: 'Copy', icon: 'copy', hint: `${MOD}C`, onClick: () => copy(x, 'tsv') }, { label: 'Copy as', items: COPY_FORMATS.map(([f, label]) => ({ label, onClick: () => copy(x, f) })) }, '-', { label: 'Show value', icon: 'panel', onClick: () => setPane(true) }])} /> : <div class="empty">No columns</div>
  return <div class="view">
    <div class="toolbar">
      <span>{plural(t.rows.length, 'row')}</span>{t.truncated && <><span class="badge warn">more available</span>{t.rows.length < 50_000 && <button class="link" onClick={onMore}>Fetch more</button>}</>}<span class="muted">{fmtMs(t.ms)}</span><Spacer />
      {target && <Btn icon="edit" title="Open as a table to edit the data" onClick={() => attempt(() => openTab({ kind: 'table', conn, schema: target.length > 1 ? target[0] : schema, name: target[target.length - 1], objectKind: 'table', where: simple?.[2]?.trim() ?? '' }, true))}>Edit data</Btn>}
      <Btn icon="panel" title="Value pane" active={pane} onClick={() => setPane(!pane)} />
      <Btn icon="copy" title="Copy all rows as" disabled={!t.rows.length} onClick={(e) => showMenu(e, COPY_FORMATS.map(([f, label]) => ({ label, onClick: () => copy({ a: { r: 0, c: 0 }, f: { r: t.rows.length - 1, c: t.fields.length - 1 } }, f) })))} />
      <Btn icon="download" title="Export the whole result" onClick={() => exportDialog(conn, { type: 'query', sql: t.sql, schema, name: target?.[target.length - 1] }, target?.[target.length - 1] ?? 'result')} />
    </div>
    <Split dir="row" size={size} onSize={setSize}>{[grid, pane && sel && sel.f.r < t.rows.length ? <ValuePane key="v" id={`${t.id}:${index[sel.f.r]}:${sel.f.c}`} title={t.fields[sel.f.c].name} type={t.fields[sel.f.c].type} load={() => full(sel.f.r, sel.f.c)} canEdit={false} nullable={false} onSave={() => undefined} onClose={() => setPane(false)} /> : null]}</Split>
    <div class="statusbar"><span class="ellipsis mono" title={t.sql}>{t.sql.replace(/\s+/g, ' ').slice(0, 160)}</span><Spacer /><span>{selectionInfo(sel, columns, cell)}</span></div>
  </div>
}

function PlanView({ t }: { t: PlanTab }) {
  const [raw, setRaw] = useState(!t.plan)
  const cost = (n: PlanNode) => n.ms ?? n.cost ?? 0
  const own = (n: PlanNode) => Math.max(0, cost(n) - n.children.reduce((x, c) => x + cost(c), 0))
  const all: PlanNode[] = []
  const walk = (n: PlanNode) => { all.push(n); n.children.forEach(walk) }
  if (t.plan) walk(t.plan)
  const max = Math.max(1e-9, ...all.map(own))
  const node = (n: PlanNode) => <div class="plan-node" key={n.label}>
    <div class="plan-row"><span class="plan-bar" title="Share of the work done in this step itself"><i style={{ width: `${(own(n) / max) * 100}%` }} /></span><span class="name">{n.label}</span>
      <span class="muted">{[n.actualRows !== null ? `${fmt(n.actualRows)} rows (estimated ${fmt(n.estRows)})` : n.estRows !== null ? `~${fmt(n.estRows)} rows` : null, n.loops && n.loops > 1 ? `${fmt(n.loops)} loops` : null, n.ms !== null ? fmtMs(n.ms) : n.cost !== null ? `cost ${fmt(Math.round(n.cost * 100) / 100)}` : null].filter(Boolean).join(' · ')}</span>
      {/seq scan|table scan|· ALL on/i.test(n.label) && (n.actualRows ?? n.estRows ?? 0) > 10_000 && <span class="badge warn">full scan</span>}</div>
    {n.detail.map((x) => <div class="plan-detail">{x}</div>)}{n.children.map(node)}
  </div>
  return <div class="view"><div class="toolbar"><Check label="Text" checked={raw} onChange={setRaw} /><Spacer /><Btn icon="copy" title="Copy plan" onClick={async () => { if (await copyText(t.text)) toast('Plan copied') }} /></div>
    <div class="scroll pad">{raw || !t.plan ? <pre>{t.text}</pre> : node(t.plan)}</div></div>
}

function ParameterForm({ names, last, close }: { names: string[]; last: Record<string, { value: string; raw: boolean }>; close: (v?: Record<string, { value: string; raw: boolean }>) => void }) {
  const [v, setV] = useState(() => Object.fromEntries(names.map((n) => [n, last[n] ?? { value: '', raw: false }])))
  return <form onSubmit={(e) => { e.preventDefault(); close(v) }}><div class="dialog-body">
    {names.map((n) => <div class="form-row" key={n}><label class="field"><span class="field-label">:{n}</span><input value={v[n].value} spellcheck={false} onInput={(e) => setV({ ...v, [n]: { ...v[n], value: e.currentTarget.value } })} /></label>
      <Check label="As SQL" checked={v[n].raw} onChange={(raw) => setV({ ...v, [n]: { ...v[n], raw } })} /></div>)}
    <div class="muted">Values go in as quoted text, which the database converts. Tick “As SQL” for NULL, numbers or expressions.</div>
  </div><div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><button class="btn primary">Run</button></div></form>
}

function historyDialog(history: string[], use: (q: string) => void): void {
  void dialog<string>('Query history', (close) => <HistoryList history={history} close={close} />, { wide: true }).then((q) => { if (q) use(q) })
}
function HistoryList({ history, close }: { history: string[]; close: (q?: string) => void }) {
  const [f, setF] = useState('')
  const list = history.filter((h) => h.toLowerCase().includes(f.toLowerCase()))
  return <><div class="dialog-body"><input placeholder="Filter" value={f} onInput={(e) => setF(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter' && list[0]) close(list[0]) }} />
    <div class="goto-list">{list.map((h) => <div class="item mono ellipsis" tabIndex={0} title={h} onClick={() => close(h)} onKeyDown={(e) => { if (e.key === 'Enter') close(h) }}><span class="ellipsis">{h.replace(/\s+/g, ' ')}</span></div>)}{!list.length && <div class="empty">{history.length ? 'Nothing matches' : 'No queries yet'}</div>}</div></div></>
}
