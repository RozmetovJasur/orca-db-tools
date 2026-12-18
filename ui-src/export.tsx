// Export dialog: pick a format, run the export as a job, then save, copy or keep the file.
import { useEffect, useRef, useState } from 'preact/hooks'
import type { ExportFormat, ExportOptions, ExportResult, ExportSource } from '../src/protocol'
import { Btn, Check, dialog, ErrorBox, Field, Icon, Select, Spacer, toast, useAsync } from './components'
import { Cancelled, cancelJob, copyText, errText, fmt, fmtBytes, load, req, runJob, save } from './core'

const FORMATS: Array<[ExportFormat, string]> = [
  ['csv', 'CSV'], ['tsv', 'TSV (tab separated)'], ['json', 'JSON'], ['jsonl', 'JSON lines'], ['sql-insert', 'SQL INSERT statements'], ['sql-update', 'SQL UPDATE statements'],
  ['markdown', 'Markdown table'], ['html', 'HTML table'], ['xml', 'XML']
]
const DELIMS: Array<[string, string]> = [[',', 'Comma ,'], [';', 'Semicolon ;'], ['|', 'Pipe |'], ['\t', 'Tab']]
const SAVE_LIMIT = 60 * 1024 * 1024
const COPY_LIMIT = 2 * 1024 * 1024
const KEY = 'export-options'

/** Opens the export dialog; resolves when it is closed. */
export async function exportDialog(conn: string, source: ExportSource, name: string): Promise<void> {
  await dialog<void>(`Export ${name}`, (close) => <ExportBody conn={conn} source={source} close={close} />)
}

function bytesOf(b64: string): Uint8Array {
  const s = atob(b64)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

function ExportBody({ conn, source, close }: { conn: string; source: ExportSource; close: () => void }) {
  const dump = source.type === 'dump'
  const [format, setFormat] = useState<ExportFormat>(dump ? 'sql-insert' : 'csv')
  const [o, setO] = useState<ExportOptions>({ format: 'csv', header: true, nullText: '', delimiter: ',', batch: 500, withDdl: false })
  const [dumpOpts, setDumpOpts] = useState({ structure: true, data: true, drop: false })
  const [chosen, setChosen] = useState<string[]>(source.type === 'dump' ? source.tables : [])
  const [phase, setPhase] = useState<'form' | 'run' | 'done'>('form')
  const [progress, setProgress] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [res, setRes] = useState<ExportResult | null>(null)
  const [data, setData] = useState<{ buf: ArrayBuffer } | null>(null)
  const [fetching, setFetching] = useState<number | null>(null)
  const [path, setPath] = useState<string | null>(null)
  const job = useRef<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    void load<Partial<ExportOptions>>(KEY, {}).then((s) => setO((x) => ({ ...x, ...s, format: x.format })))
    // Closing the dialog while it runs stops the export
    return () => { alive.current = false; if (job.current) void cancelJob(job.current) }
  }, [])
  const tables = useAsync(() => (source.type === 'dump' ? req('meta.objects', { conn, schema: source.schema }) : Promise.resolve([])), [conn])
  const all = (tables.data ?? []).filter((t) => t.kind === 'table').map((t) => t.name)

  const sql = format === 'sql-insert' || format === 'sql-update'
  const delimited = format === 'csv' || format === 'tsv'
  const start = async () => {
    setPhase('run'); setError(null); setProgress('Starting…')
    const opts: ExportOptions = { ...o, format, delimiter: format === 'tsv' ? '\t' : o.delimiter, withDdl: source.type === 'table' ? o.withDdl : undefined }
    save(KEY, { header: o.header, nullText: o.nullText, delimiter: o.delimiter, batch: o.batch, withDdl: o.withDdl })
    const src: ExportSource = source.type === 'dump' ? { ...source, tables: chosen, ...dumpOpts } : source
    try {
      const r = await runJob<ExportResult>(req('export.start', { conn, source: src, options: opts }),
        (s) => alive.current && setProgress(`${s.message || 'Exporting'}${s.total ? ` (${s.done} of ${s.total})` : s.done ? `: ${fmt(s.done)} rows` : ''}`), (id) => { job.current = id })
      job.current = null
      if (!alive.current) return
      setRes(r); setPhase('done')
      if (r.bytes <= SAVE_LIMIT) void fetchAll(r)
    } catch (e) {
      job.current = null
      if (!alive.current) return
      setError(e instanceof Cancelled ? 'The export was cancelled. Nothing was kept.' : errText(e)); setPhase('form')
    }
  }
  // The save dialog must open from a click: so the file is read here, first, and the button only hands it over
  const fetchAll = async (r: ExportResult) => {
    try {
      const buf = new Uint8Array(r.bytes)
      let at = 0
      let next: number | null = 0
      setFetching(0)
      while (next !== null && alive.current) {
        const c: { base64: string; next: number | null } = await req('export.chunk', { file: r.file, offset: next })
        const b = bytesOf(c.base64)
        buf.set(b, at); at += b.length; next = c.next
        setFetching(r.bytes ? at / r.bytes : 1)
      }
      if (alive.current) setData({ buf: buf.buffer as ArrayBuffer })
    } catch (e) { if (alive.current) setError(`Could not read the file back: ${errText(e)}. You can still save it to Downloads.`) } finally { setFetching(null) }
  }
  const saveAs = () => {
    if (!res || !data) return
    if (!orca.files) return void toast('Saving with a dialog is not available here. Use Save to Downloads.', 'error')
    // Straight from the click, with the bytes already in hand
    orca.files.saveAs({ suggestedName: res.name, mimeType: res.mime, data: data.buf }).then((r) => { if (r.status === 'saved') toast('File saved') }, (e) => setError(errText(e)))
  }
  const keep = async () => {
    if (!res) return
    try { setPath((await req('export.keep', { file: res.file, name: res.name })).path) } catch (e) { setError(errText(e)) }
  }
  const copy = async () => { if (data && (await copyText(new TextDecoder().decode(data.buf)))) toast('Copied') }

  if (phase === 'run') return <>
    <div class="dialog-body ex-run"><div><span class="spinner" /> {progress}</div><div class="progress"><i style={{ width: '100%', opacity: .35 }} /></div>
      <span class="muted">Large tables take a while. Cancel stops the export and keeps nothing.</span></div>
    <div class="dialog-foot"><Btn icon="stop" danger onClick={() => job.current && void cancelJob(job.current)}>Cancel export</Btn></div>
  </>

  if (phase === 'done' && res) return <>
    <div class="dialog-body">
      <div class="ex-ok"><Icon name="check" /> <b>{res.name}</b></div>
      <div class="muted">{fmt(res.rows)} rows · {fmtBytes(res.bytes)}</div>
      {fetching !== null && <div class="muted"><span class="spinner" /> Preparing the file for saving… {Math.round(fetching * 100)}%</div>}
      {res.bytes > SAVE_LIMIT && <div class="warning"><Icon name="warn" /> The file is larger than {fmtBytes(SAVE_LIMIT)}: it cannot go through the save dialog. Use Save to Downloads.</div>}
      {path && <div>Saved to <code>{path}</code></div>}
      {error && <ErrorBox text={error} />}
      <span class="muted">The prepared file is kept for an hour, then removed.</span>
    </div>
    <div class="dialog-foot">
      {res.bytes <= COPY_LIMIT && <Btn icon="copy" disabled={!data} onClick={copy}>Copy</Btn>}<Spacer />
      <Btn icon="download" disabled={res.bytes > SAVE_LIMIT || !data} title={!data && res.bytes <= SAVE_LIMIT ? 'Still preparing' : undefined} onClick={saveAs}>Save as…</Btn>
      <Btn icon="download" onClick={keep}>Save to Downloads</Btn>
      <Btn primary onClick={() => close()}>Done</Btn>
    </div>
  </>

  const can = dump ? chosen.length > 0 && (dumpOpts.structure || dumpOpts.data) : true
  return <form onSubmit={(e) => { e.preventDefault(); if (can) void start() }}>
    <div class="dialog-body">
      {error && <ErrorBox text={error} />}
      {dump ? <>
        <div class="muted">One SQL script with the tables you tick, in an order that respects foreign keys.</div>
        <div class="ex-checks"><Check label="Structure (CREATE TABLE, indexes)" checked={dumpOpts.structure} onChange={(structure) => setDumpOpts({ ...dumpOpts, structure })} />
          <Check label="Data (INSERT statements)" checked={dumpOpts.data} onChange={(data_) => setDumpOpts({ ...dumpOpts, data: data_ })} />
          <Check label="Drop each table first (DROP TABLE IF EXISTS)" checked={dumpOpts.drop} onChange={(drop) => setDumpOpts({ ...dumpOpts, drop })} /></div>
        {dumpOpts.drop && <div class="warning"><Icon name="warn" /> Running this script later deletes the tables it names before creating them.</div>}
        {dumpOpts.data && <Field label="Rows per INSERT"><input type="number" min={1} max={5000} value={o.batch ?? 500} onInput={(e) => setO({ ...o, batch: Math.max(1, Number(e.currentTarget.value) || 500) })} /></Field>}
        <div class="ex-tables-head"><span class="field-label">Tables ({chosen.length} of {all.length})</span><Spacer />
          <button type="button" class="link" onClick={() => setChosen(all)}>All</button><button type="button" class="link" onClick={() => setChosen([])}>None</button></div>
        <div class="ex-tables">{tables.loading && !tables.data ? <span class="muted">Loading…</span> : all.map((t) => <Check key={t} label={t} checked={chosen.includes(t)} onChange={(on) => setChosen(on ? [...chosen, t] : chosen.filter((x) => x !== t))} />)}</div>
      </> : <>
        <Field label="Format"><Select value={format} title="Format" options={FORMATS} onChange={setFormat} /></Field>
        {delimited && <div class="form-row ex-row">
          {format === 'csv' && <Field label="Delimiter"><Select value={o.delimiter ?? ','} title="Delimiter" options={DELIMS} onChange={(delimiter) => setO({ ...o, delimiter })} /></Field>}
          <Field label="Text for NULL" hint="Empty: NULL is an empty field"><input value={o.nullText ?? ''} placeholder="empty" onInput={(e) => setO({ ...o, nullText: e.currentTarget.value })} /></Field>
        </div>}
        {delimited && <Check label="First row has the column names" checked={o.header !== false} onChange={(header) => setO({ ...o, header })} />}
        {sql && <Field label="Rows per INSERT statement"><input type="number" min={1} max={5000} value={o.batch ?? 500} onInput={(e) => setO({ ...o, batch: Math.max(1, Number(e.currentTarget.value) || 500) })} /></Field>}
        {format === 'sql-insert' && source.type === 'table' && <Check label="Start with CREATE TABLE" checked={Boolean(o.withDdl)} onChange={(withDdl) => setO({ ...o, withDdl })} />}
        {format === 'sql-update' && <div class="muted">UPDATE statements need the table's primary key to find each row.</div>}
        {source.type === 'table' && (source.where || source.search) && <div class="muted">Only the rows that match the current filter are exported.</div>}
      </>}
    </div>
    <div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><button class="btn primary" disabled={!can}>Export</button></div>
  </form>
}
