// Import: a CSV/TSV file into a table (existing or new), or a .sql script run into a schema.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { ImportOptions, ImportPreview, ImportTarget } from '../src/protocol'
import { Btn, Check, confirmDialog, ErrorBox, Field, Icon, Select, Spacer, useAsync } from './components'
import { Cancelled, cancelJob, errText, fmt, fmtBytes, openTab, plural, req, runJob } from './core'
import type { ViewProps } from './views'

const CHUNK = 512 * 1024
const norm = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '')
const DELIMS: Array<[string, string]> = [['', 'Detect'], [',', 'Comma ,'], [';', 'Semicolon ;'], ['\t', 'Tab'], ['|', 'Pipe |']]
const ENCODINGS: Array<[string, string]> = [['', 'Detect'], ['utf-8', 'UTF-8'], ['windows-1251', 'Windows-1251'], ['windows-1252', 'Windows-1252'], ['iso-8859-1', 'ISO-8859-1'], ['utf-16le', 'UTF-16']]
const SKIP = '\u0000skip'

function base64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000) as unknown as number[])
  return btoa(s)
}
const tableName = (file: string) => file.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, '_$1') || 'imported'
const colName = (f: string, i: number) => f.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, '_$1') || `column_${i + 1}`

type Uploaded = { id: string; name: string; bytes: number; kind: 'csv' | 'sql' }
type Done = { text: string; table?: { schema: string; name: string } }

export function ImportView({ spec, info, saved, remember }: ViewProps<'import'>) {
  const ro = info.readOnly
  const [file, setFile] = useState<Uploaded | null>((saved?.file as Uploaded) ?? null)
  const [up, setUp] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [over, setOver] = useState(false)
  const [schema, setSchema] = useState((saved?.schema as string) ?? spec.schema)
  const [opts, setOpts] = useState<ImportOptions>((saved?.opts as ImportOptions) ?? { header: true, nullText: '' })
  const [target, setTarget] = useState<'existing' | 'new'>((saved?.target as 'existing' | 'new') ?? (spec.table ? 'existing' : 'new'))
  const [table, setTable] = useState(spec.table ?? '')
  const [newName, setNewName] = useState('')
  const [truncate, setTruncate] = useState(false)
  const [map, setMap] = useState<string[]>([])
  const [cols, setCols] = useState<Array<{ use: boolean; name: string; type: string }>>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [done, setDone] = useState<Done | null>(null)
  const job = useRef<string | null>(null)
  const pick = useRef<HTMLInputElement>(null)

  useEffect(() => { remember({ file, schema, opts, target }) }, [file, schema, opts, target])
  const schemas = useAsync(() => req('meta.schemas', { conn: spec.conn }), [spec.conn])
  const objs = useAsync(() => req('meta.objects', { conn: spec.conn, schema }), [spec.conn, schema])
  const tables = (objs.data ?? []).filter((o) => o.kind === 'table').map((o) => o.name)
  const tableInfo = useAsync(() => (target === 'existing' && table ? req('meta.table', { conn: spec.conn, schema, table }) : Promise.resolve(null)), [spec.conn, schema, table, target])
  const tcols = tableInfo.data?.columns ?? []

  // The preview follows the options; an answer to older options is dropped
  const [prev, setPrev] = useState<ImportPreview | null>(null)
  const asked = useRef(0)
  useEffect(() => {
    if (!file || file.kind !== 'csv') { setPrev(null); return }
    const n = ++asked.current
    const t = setTimeout(() => {
      req('import.preview', { id: file.id, options: { header: opts.header, delimiter: opts.delimiter || undefined, nullText: opts.nullText, encoding: opts.encoding || undefined } }).then(
        (p) => { if (n === asked.current) { setPrev(p); setError(null) } }, (e) => { if (n === asked.current) { setPrev(null); setError(errText(e)) } })
    }, 200)
    return () => clearTimeout(t)
  }, [file?.id, opts.header, opts.delimiter, opts.encoding])

  // Auto-map by name (ignoring case, underscores and spaces) when the file or the table changes
  const fields = prev?.fields ?? []
  useEffect(() => {
    if (!prev) return
    const by = new Map(tcols.map((c) => [norm(c.name), c.name]))
    setMap(prev.fields.map((f, i) => (opts.header ? by.get(norm(f)) : tcols[i]?.name) ?? SKIP))
  }, [prev, tableInfo.data])
  useEffect(() => {
    if (!prev) return
    setCols(prev.fields.map((f, i) => ({ use: true, name: colName(opts.header ? f : '', i), type: prev.suggestedTypes[i] ?? 'text' })))
    if (!newName && file) setNewName(tableName(file.name))
  }, [prev])

  const upload = async (f: File) => {
    setError(null); setDone(null); setFile(null); setPrev(null)
    const ext = /\.([^.]+)$/.exec(f.name)?.[1]?.toLowerCase() ?? ''
    if (ext === 'json') return setError('JSON files cannot be imported. Convert it to CSV first, or paste INSERT statements into a console.')
    if (!['csv', 'tsv', 'txt', 'sql'].includes(ext)) return setError(`Cannot import .${ext || 'this kind of'} files. Choose a .csv, .tsv, .txt or .sql file.`)
    const id = crypto.randomUUID()
    try {
      setUp({ done: 0, total: f.size })
      for (let at = 0; at < f.size || at === 0; at += CHUNK) {
        await req('import.chunk', { id, base64: base64(await f.slice(at, at + CHUNK).arrayBuffer()), first: at === 0 })
        setUp({ done: Math.min(f.size, at + CHUNK), total: f.size })
        if (f.size === 0) break
      }
      setFile({ id, name: f.name, bytes: f.size, kind: ext === 'sql' ? 'sql' : 'csv' })
      setOpts((o) => ({ ...o, delimiter: ext === 'tsv' ? '\t' : o.delimiter }))
      setNewName(tableName(f.name))
    } catch (e) { setError(errText(e)) } finally { setUp(null) }
  }
  const onDrop = (e: DragEvent) => { e.preventDefault(); setOver(false); if (busy || up) return; const f = e.dataTransfer?.files?.[0]; if (f) void upload(f) }

  const useCols = cols.map((c, i) => ({ ...c, i })).filter((c) => c.use && c.name.trim())
  const mapped = map.map((c, field) => ({ field, column: c })).filter((m) => m.column !== SKIP)
  const dupe = target === 'existing' && new Set(mapped.map((m) => m.column)).size !== mapped.length
  const dupeNew = new Set(useCols.map((c) => c.name.toLowerCase())).size !== useCols.length
  const canRun = !ro && !busy && !!file && (file.kind === 'sql' || (!!prev && (target === 'existing' ? !!table && mapped.length > 0 && !dupe : !!newName.trim() && useCols.length > 0 && !dupeNew)))

  const finish = async <T,>(p: Promise<T>): Promise<T | undefined> => {
    setBusy('Starting…'); setError(null); setDone(null)
    try { return await p } catch (e) { if (!(e instanceof Cancelled)) setError(errText(e)); else setError(file?.kind === 'sql' ? 'Cancelled. Statements that had already run may have taken effect: check the data before you run the script again.' : 'Cancelled. Nothing was imported.') } finally { setBusy(null); job.current = null }
  }
  const runCsv = async () => {
    if (!file) return
    if (target === 'existing' && truncate && !(await confirmDialog('Empty the table first', <>All rows of <b>{schema}.{table}</b> are deleted before the import. This cannot be undone.</>, 'Truncate and import', true))) return
    const t: ImportTarget = target === 'existing' ? { type: 'existing', schema, table, mapping: mapped, truncate } : { type: 'new', schema, table: newName.trim(), columns: useCols.map((c) => ({ field: c.i, name: c.name.trim(), type: c.type.trim() || 'text' })) }
    const r = await finish(runJob<{ rows: number }>(req('import.start', { conn: spec.conn, id: file.id, options: { header: opts.header, delimiter: opts.delimiter || undefined, nullText: opts.nullText, encoding: opts.encoding || undefined }, target: t }),
      (s) => setBusy(`${s.message || 'Importing'}…`), (id) => { job.current = id }))
    if (r) { setDone({ text: `Imported ${plural(r.rows, 'row')} into ${schema}.${t.table}.`, table: { schema, name: t.table } }); objs.reload() }
  }
  const runSql = async () => {
    if (!file) return
    if (!(await confirmDialog('Run the script', <>The statements of <b>{file.name}</b> ({fmtBytes(file.bytes)}) run in <b>{schema}</b> on <b>{info.label}</b>{info.production ? ' (production)' : ''}. A statement that fails stops the script; what ran before stays, as in a console.</>, 'Run script', info.production))) return
    const r = await finish(runJob<{ statements: number }>(req('script.start', { conn: spec.conn, id: file.id, schema }), (s) => setBusy(`${s.message || 'Running'}…`), (id) => { job.current = id }))
    if (r) { setDone({ text: `The script ran: ${plural(r.statements, 'statement')}.` }); objs.reload() }
  }

  const preview = useMemo(() => prev && <div class="im-preview scroll">
    <table class="list-table"><thead><tr><th class="muted">#</th>{prev.fields.map((f, i) => <th key={i}>{opts.header ? f : `field ${i + 1}`}</th>)}</tr></thead>
      <tbody>{prev.rows.slice(0, 30).map((r, i) => <tr key={i}><td class="muted">{i + 1}</td>{r.map((c, k) => <td key={k} class={c === null ? 'muted' : ''}>{c === null ? 'NULL' : c.length > 80 ? `${c.slice(0, 80)}…` : c}</td>)}</tr>)}</tbody></table>
  </div>, [prev, opts.header])

  return <div class="view im">
    <div class="toolbar"><Icon name="upload" /><span class="title">Import into {info.label}</span><Spacer />
      {ro && <span class="badge warn"><Icon name="lock" /> read-only connection</span>}</div>
    <div class="scroll im-body">
      {ro && <div class="warning"><Icon name="warn" /> This connection is read-only, so nothing can be imported. You can still choose a file to see how it would be read.</div>}
      <div class={`im-drop ${over ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
        <input ref={pick} type="file" hidden accept=".csv,.tsv,.txt,.sql" onChange={(e) => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void upload(f) }} />
        {up ? <div class="im-up"><span>Uploading… {fmtBytes(up.done)} of {fmtBytes(up.total)}</span><div class="progress"><i style={{ width: `${up.total ? (up.done / up.total) * 100 : 0}%` }} /></div></div> :
          file ? <span><Icon name="table" /> <b>{file.name}</b> <span class="muted">{fmtBytes(file.bytes)} · {file.kind === 'sql' ? 'SQL script' : 'delimited text'}</span></span> :
          <span class="muted">Drop a .csv, .tsv, .txt or .sql file here</span>}
        <Btn icon="upload" onClick={() => pick.current?.click()} disabled={Boolean(up || busy)}>{file ? 'Choose another file…' : 'Choose file…'}</Btn>
      </div>
      <div class="muted im-note">JSON is not supported. A .sql file runs as a script; any other file is read as delimited text.</div>
      {error && <ErrorBox text={error} />}

      <fieldset class="im-lock" disabled={Boolean(busy || up)}>
      {file?.kind === 'sql' && <div class="im-card">
        <Field label="Run in schema"><Select value={schema} title="Schema" options={(schemas.data ?? [{ name: schema }]).map((s) => [s.name, s.name] as [string, string])} onChange={setSchema} /></Field>
        <div class="muted">The script is not parsed here: the server runs it statement by statement. You confirm before it starts.</div>
      </div>}

      {file?.kind === 'csv' && <>
        <div class="im-card im-opts">
          <Field label="Delimiter"><Select value={opts.delimiter ?? ''} title="Delimiter" options={DELIMS} onChange={(delimiter) => setOpts({ ...opts, delimiter })} /></Field>
          <Field label="Encoding"><Select value={opts.encoding ?? ''} title="Encoding" options={ENCODINGS} onChange={(encoding) => setOpts({ ...opts, encoding })} /></Field>
          <Field label="Text for NULL" hint={(opts.nullText ?? '') === '' ? 'Empty fields become NULL; "" stays an empty text' : `Fields that say ${opts.nullText} become NULL; empty fields stay empty text`}><input value={opts.nullText ?? ''} placeholder="e.g. NULL or \N" onInput={(e) => setOpts({ ...opts, nullText: e.currentTarget.value })} /></Field>
          <Check label="First row is a header" checked={opts.header} onChange={(header) => setOpts({ ...opts, header })} />
        </div>
        {prev ? <><div class="section-title">Preview: {plural(prev.rows.length, 'row')} shown, {prev.fields.length} fields, delimiter “{prev.delimiter === '\t' ? 'tab' : prev.delimiter}”</div>{preview}</> : !error && <div class="empty"><span class="spinner" /> Reading the file…</div>}

        {prev && <div class="im-card">
          <div class="im-target">
            <label class="check"><input type="radio" name="im-t" checked={target === 'existing'} onChange={() => setTarget('existing')} /> Existing table</label>
            <label class="check"><input type="radio" name="im-t" checked={target === 'new'} onChange={() => setTarget('new')} /> New table</label>
            <Field label="Schema"><Select value={schema} title="Schema" options={(schemas.data ?? [{ name: schema }]).map((s) => [s.name, s.name] as [string, string])} onChange={(s) => { setSchema(s); setTable('') }} /></Field>
          </div>
          {target === 'existing' ? <>
            <Field label="Table"><Select value={table} title="Table" options={[['', 'Choose a table…'], ...tables.map((t) => [t, t] as [string, string])]} onChange={setTable} /></Field>
            {table && (tableInfo.loading && !tableInfo.data ? <span class="muted"><span class="spinner" /> Reading columns…</span> : <table class="list-table im-map">
              <thead><tr><th>File field</th><th>Sample</th><th>Table column</th></tr></thead>
              <tbody>{fields.map((f, i) => <tr key={i} class={map[i] === SKIP ? 'muted' : ''}>
                <td>{opts.header ? f : `field ${i + 1}`}</td><td class="ellipsis muted im-sample">{prev.rows[0]?.[i] ?? 'NULL'}</td>
                <td><select aria-label={`Column for ${f}`} value={map[i] ?? SKIP} onChange={(e) => setMap(map.map((m, k) => (k === i ? e.currentTarget.value : m)))}><option value={SKIP}>(skip this field)</option>{tcols.map((c) => <option key={c.name} value={c.name}>{c.name} · {c.type}</option>)}</select></td></tr>)}</tbody></table>)}
            {dupe && <div class="warning"><Icon name="warn" /> Two fields go to the same column.</div>}
            <Check label="Empty the table first (truncate)" checked={truncate} onChange={setTruncate} />
            {truncate && <div class="warning"><Icon name="warn" /> Every row now in {schema}.{table} is deleted before the import.</div>}
          </> : <>
            <Field label="New table name"><input class="mono" value={newName} spellcheck={false} onInput={(e) => setNewName(e.currentTarget.value)} /></Field>
            <table class="list-table im-map">
              <thead><tr><th>Use</th><th>File field</th><th>Column name</th><th>Type</th></tr></thead>
              <tbody>{cols.map((c, i) => <tr key={i} class={c.use ? '' : 'muted'}>
                <td><input type="checkbox" aria-label={`Import field ${fields[i]}`} checked={c.use} onChange={(e) => setCols(cols.map((x, k) => (k === i ? { ...x, use: e.currentTarget.checked } : x)))} /></td>
                <td>{opts.header ? fields[i] : `field ${i + 1}`}</td>
                <td><input class="mono" value={c.name} spellcheck={false} aria-label={`Name of ${fields[i]}`} onInput={(e) => setCols(cols.map((x, k) => (k === i ? { ...x, name: e.currentTarget.value } : x)))} /></td>
                <td><input class="mono" value={c.type} spellcheck={false} aria-label={`Type of ${fields[i]}`} onInput={(e) => setCols(cols.map((x, k) => (k === i ? { ...x, type: e.currentTarget.value } : x)))} /></td></tr>)}</tbody></table>
            {dupeNew && <div class="warning"><Icon name="warn" /> Two columns have the same name.</div>}
            <div class="muted">Types are guessed from the first rows. Check them: a wrong guess fails the import and nothing is kept.</div>
          </>}
        </div>}
      </>}

      </fieldset>
      {done && <div class="im-done"><Icon name="check" /> <span>{done.text}</span>{done.table && <Btn icon="table" onClick={() => void openTab({ kind: 'table', conn: spec.conn, schema: (done.table as { schema: string }).schema, name: (done.table as { name: string }).name, objectKind: 'table' }, true)}>Open table</Btn>}</div>}
    </div>
    <div class="toolbar im-foot">
      {busy ? <><span class="spinner" /> <span>{busy}</span><Btn icon="stop" danger onClick={() => job.current && void cancelJob(job.current)}>Cancel</Btn></> :
        <Btn icon="upload" primary disabled={!canRun || Boolean(up)} title={ro ? 'Read-only connection' : !file ? 'Choose a file first' : undefined} onClick={file?.kind === 'sql' ? runSql : runCsv}>{file?.kind === 'sql' ? 'Run script…' : 'Import'}</Btn>}
      {file && !busy && <span class="muted">{file.name} · {fmt(file.bytes)} bytes</span>}
    </div>
  </div>
}
