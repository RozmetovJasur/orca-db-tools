// Import: an uploaded CSV into a table, or an uploaded .sql script run statement by statement.
import { mkdtemp, open, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Db, Queryable } from './conn'
import { objects, Params } from './conn'
import type { DbType } from './ddev'
import type { JobContext } from './jobs'
import type { Cell, ImportOptions, ImportPreview, ImportTarget } from './protocol'
import { ident, isPg, qualified, splitStatements } from './sqltext'

const MAX_UPLOAD = 512 * 1024 * 1024
const READ = 1024 * 1024
const MAX_PARAMS = 65535

// ---------- uploads ----------

const uploads = new Map<string, { path: string; bytes: number }>()
let folder: Promise<string> | null = null
// One private folder for all uploads of this worker; nobody else can list or read it
const tempFolder = () => (folder ??= mkdtemp(path.join(os.tmpdir(), 'dbtools-import-')))

const checkId = (id: string) => {
  if (!/^[\w-]{8,64}$/.test(id)) throw new Error('This upload id is not valid')
}
const upload = (id: string) => {
  checkId(id)
  const u = uploads.get(id)
  if (!u) throw new Error('The uploaded file is no longer available; upload it again')
  return u
}

export async function addChunk(id: string, base64: string, first: boolean): Promise<{ bytes: number }> {
  checkId(id)
  const data = Buffer.from(base64, 'base64')
  let u = uploads.get(id)
  if (first || !u) {
    if (!first) throw new Error('The upload did not start; send the first part first')
    u = { path: path.join(await tempFolder(), id), bytes: 0 }
    uploads.set(id, u)
  }
  if (u.bytes + data.length > MAX_UPLOAD) {
    uploads.delete(id)
    await rm(u.path, { force: true })
    throw new Error('This file is larger than 512 MiB; split it into smaller files')
  }
  const fh = await open(u.path, first ? 'w' : 'a', 0o600)
  try { await fh.write(data) } finally { await fh.close() }
  u.bytes = first ? data.length : u.bytes + data.length
  return { bytes: u.bytes }
}

export async function discardUploads(): Promise<void> {
  uploads.clear()
  const dir = folder
  folder = null
  if (dir) await rm(await dir, { recursive: true, force: true }).catch(() => undefined)
}

// ---------- reading text ----------

async function head(file: string, n = READ): Promise<Buffer> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(n)
    const { bytesRead } = await fh.read(buf, 0, n, 0)
    return buf.subarray(0, bytesRead)
  } finally { await fh.close() }
}

async function detectEncoding(file: string, wanted?: string): Promise<string> {
  if (wanted) {
    try { new TextDecoder(wanted); return wanted } catch { throw new Error(`Unknown text encoding "${wanted}"`) }
  }
  const b = await head(file, 4)
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le'
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be'
  // The whole file decides: one stray byte late in the file must not turn into U+FFFD
  try { for await (const _ of textOf(file, 'utf-8')) void _; return 'utf-8' } catch { return 'windows-1251' }
}

/** The start of the file as text, for guessing the delimiter. */
async function sampleText(file: string, encoding: string, bytes = 64 * 1024): Promise<string> {
  // Not fatal: the sample may end inside a letter
  return new TextDecoder(encoding).decode(await head(file, bytes), { stream: true })
}

/** The line of the first byte that is not UTF-8, or null. */
async function firstBadLine(file: string): Promise<number | null> {
  const fh = await open(file, 'r')
  let line = 1
  let need = 0
  let lo = 0x80
  let hi = 0xbf
  try {
    const buf = Buffer.alloc(READ)
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, READ, null)
      if (!bytesRead) break
      for (let i = 0; i < bytesRead; i++) {
        const b = buf[i]
        if (need) {
          if (b < lo || b > hi) return line
          need--
          lo = 0x80; hi = 0xbf
          continue
        }
        if (b === 10) line++
        if (b < 0x80) continue
        if (b >= 0xc2 && b <= 0xdf) need = 1
        else if (b === 0xe0) { need = 2; lo = 0xa0 }
        else if (b === 0xed) { need = 2; hi = 0x9f }
        else if (b >= 0xe1 && b <= 0xef) need = 2
        else if (b === 0xf0) { need = 3; lo = 0x90 }
        else if (b === 0xf4) { need = 3; hi = 0x8f }
        else if (b >= 0xf1 && b <= 0xf3) need = 3
        else return line
      }
    }
    return need ? line : null
  } finally { await fh.close() }
}

/** The encoding of a script: never guessed. UTF-8, or UTF-16 with its mark; anything else stops before a statement runs. */
async function scriptEncoding(file: string): Promise<string> {
  const b = await head(file, 4)
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le'
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be'
  const bad = await firstBadLine(file)
  if (bad !== null) throw new Error(`The script is not valid UTF-8: the first bad byte is on line ${bad}. Nothing was run; save the file as UTF-8`)
  return 'utf-8'
}

/** The file as text in pieces, decoded in the given encoding (a BOM is dropped). Bytes that are not text in it are an error, never U+FFFD. */
async function* textOf(file: string, encoding: string): AsyncGenerator<string> {
  const dec = new TextDecoder(encoding, { fatal: true })
  const fh = await open(file, 'r')
  let lines = 0
  try {
    const buf = Buffer.alloc(READ)
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, READ, null)
      if (!bytesRead) break
      let s: string
      try { s = dec.decode(buf.subarray(0, bytesRead), { stream: true }) } catch {
        const bad = /^utf-?8$/i.test(encoding) ? await firstBadLine(file) : null
        throw new Error(`The file is not valid ${encoding} text: the first bad byte is on line ${bad ?? lines + 1}; choose another encoding`)
      }
      lines += linesIn(s)
      if (s) yield s
    }
    try { const rest = dec.decode(); if (rest) yield rest } catch { throw new Error(`The file ends in the middle of a ${encoding} character; choose another encoding`) }
  } finally { await fh.close() }
}

// ---------- CSV ----------

type Row = { cells: string[]; quoted: boolean[]; line: number }

/** Incremental CSV reader: quotes, doubled quotes, embedded newlines, CRLF; a field's quotedness is kept. */
class CsvParser {
  private state: 0 | 1 | 2 = 0 // 0 plain, 1 inside quotes, 2 a quote seen inside quotes
  private buf = ''
  private quoted = false
  private cells: string[] = []
  private flags: boolean[] = []
  private line = 1
  private rowLine = 1
  private skipLf = false
  constructor(private delim: string) {}

  private field() { this.cells.push(this.buf); this.flags.push(this.quoted); this.buf = ''; this.quoted = false }

  push(text: string, out: Row[] = []): Row[] {
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (this.skipLf) { this.skipLf = false; if (c === '\n') continue }
      if (this.state === 1) {
        if (c === '"') this.state = 2
        else { this.buf += c; if (c === '\n') this.line++ }
        continue
      }
      if (this.state === 2) {
        this.state = 0
        if (c === '"') { this.buf += '"'; this.state = 1; continue }
      }
      if (c === '"' && this.buf === '' && !this.quoted) { this.state = 1; this.quoted = true }
      else if (c === this.delim) this.field()
      else if (c === '\n' || c === '\r') {
        this.field()
        out.push({ cells: this.cells, quoted: this.flags, line: this.rowLine })
        this.cells = []
        this.flags = []
        this.line++
        this.rowLine = this.line
        if (c === '\r') this.skipLf = true
      } else this.buf += c
    }
    return out
  }

  finish(out: Row[] = []): Row[] {
    if (this.state === 1) throw new Error(`The quote opened at line ${this.rowLine} is never closed`)
    if (this.buf !== '' || this.cells.length || this.quoted) { this.field(); out.push({ cells: this.cells, quoted: this.flags, line: this.rowLine }) }
    return out
  }
}

async function* csvRows(file: string, encoding: string, delim: string): AsyncGenerator<Row[]> {
  const p = new CsvParser(delim)
  for await (const t of textOf(file, encoding)) {
    const rows = p.push(t)
    if (rows.length) yield rows
  }
  const rest = p.finish()
  if (rest.length) yield rest
}

/** The delimiter that splits the first lines into the same number of fields. */
function detectDelimiter(sample: string): string {
  const lines: string[] = []
  let cur = ''
  let q = false
  for (const c of sample) {
    if (c === '"') q = !q
    if (c === '\n' && !q) { if (cur.trim()) lines.push(cur); cur = ''; if (lines.length >= 10) break } else cur += c
  }
  if (cur.trim() && lines.length < 10) lines.push(cur)
  let best = ','
  let bestScore = 0
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map((l) => { let n = 0; let inQ = false; for (const c of l) { if (c === '"') inQ = !inQ; else if (c === d && !inQ) n++ } return n })
    if (!counts.length || !counts[0]) continue
    const same = counts.every((n) => n === counts[0])
    const score = (same ? 1000 : 0) + counts[0]
    if (score > bestScore) { best = d; bestScore = score }
  }
  return best
}

// ---------- types ----------

const INT = /^-?(0|[1-9]\d*)$/
const DECIMAL = /^-?(0|[1-9]\d*)?\.\d+$|^-?\d+(\.\d+)?[eE][+-]?\d+$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const STAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?( ?(Z|[+-]\d{2}(:?\d{2})?))?$/
const OFFSET = / ?(Z|[+-]\d{2}(:?\d{2})?)$/
const BOOL = /^(true|false|t|f)$/i
const RANK = ['boolean', 'integer', 'bigint', 'numeric']

function kindOf(v: string): string {
  if (BOOL.test(v)) return 'boolean'
  if (INT.test(v)) return v.replace('-', '').length <= 9 ? 'integer' : v.replace('-', '').length <= 18 ? 'bigint' : 'numeric'
  if (DECIMAL.test(v)) return 'numeric'
  if (DATE.test(v) && !Number.isNaN(Date.parse(v))) return 'date'
  if (STAMP.test(v) && !Number.isNaN(Date.parse(v.replace(' ', 'T').replace(OFFSET, '')))) return OFFSET.test(v) ? 'timestamptz' : 'timestamp'
  return 'text'
}

function combine(a: string | null, b: string): string {
  if (!a || a === b) return b
  const num = ['integer', 'bigint', 'numeric']
  if (num.includes(a) && num.includes(b)) return RANK.indexOf(a) > RANK.indexOf(b) ? a : b
  const when = ['date', 'timestamp', 'timestamptz']
  if (when.includes(a) && when.includes(b)) return when[Math.max(when.indexOf(a), when.indexOf(b))]
  return 'text'
}

const isNullCell = (r: Row, i: number, nullText: string) => !r.quoted[i] && r.cells[i] === nullText

export async function previewImport(id: string, options: Partial<ImportOptions>): Promise<ImportPreview> {
  const u = upload(id)
  const encoding = await detectEncoding(u.path, options.encoding)
  const delim = (options.delimiter ?? '').slice(0, 1) || detectDelimiter(await sampleText(u.path, encoding))
  const nullText = options.nullText ?? ''
  const hasHeader = options.header !== false
  const all: Row[] = []
  // 1000 sample rows plus the header
  for await (const rows of csvRows(u.path, encoding, delim)) {
    all.push(...rows)
    if (all.length > 1001) break
  }
  const width = Math.max(0, ...all.slice(0, 50).map((r) => r.cells.length))
  const body = hasHeader ? all.slice(1) : all
  const fields = hasHeader && all.length ? all[0].cells.map((c, i) => c || `column_${i + 1}`) : Array.from({ length: width }, (_, i) => `column_${i + 1}`)
  const n = Math.max(width, fields.length)
  const sample = body.slice(0, 1000)
  const kinds: Array<string | null> = Array(n).fill(null)
  for (const r of sample) for (let i = 0; i < n; i++) {
    const v = r.cells[i]
    // Quoted values are text as far as the NULL rules go, but their look still tells the type
    if (v === undefined || v === '' || isNullCell(r, i, nullText)) continue
    kinds[i] = combine(kinds[i], kindOf(v))
  }
  return {
    fields: Array.from({ length: n }, (_, i) => fields[i] ?? `column_${i + 1}`),
    rows: body.slice(0, 50).map((r) => Array.from({ length: n }, (_, i) => (r.cells[i] === undefined || isNullCell(r, i, nullText) ? null : r.cells[i]))),
    delimiter: delim, suggestedTypes: kinds.map((k) => k ?? 'text'), bytes: u.bytes
  }
}

// ---------- the import ----------

const refuseReadOnly = (db: Db, what: string) => {
  if (db.readOnly) throw new Error(`Read-only connection: ${what} is not allowed on it`)
}
const aborted = (ctx: JobContext) => {
  if (ctx.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
}
const TEXTUAL = /char|text|citext|^name$|^enum$|^set$|user-defined/i
const SAFE_TYPE = /^[a-z][a-z ]{0,30}(\(\d{1,5}(,\s*\d{1,3})?\))?$/i

/** Type as written in CREATE TABLE: only plain type names get through. */
function columnType(type: DbType, t: string): string {
  const s = t.trim()
  if (!SAFE_TYPE.test(s)) throw new Error(`"${t}" is not a column type this import can create`)
  if (!isPg(type)) {
    // MySQL's NUMERIC has no decimals, TIMESTAMP stops in 2038, and a DATETIME keeps the wall time of the session's zone (offsets are converted into it)
    if (/^timestamptz$/i.test(s)) return 'datetime'
    if (/^(numeric|decimal)$/i.test(s)) return 'decimal(38,10)'
    if (/^timestamp$/i.test(s)) return 'datetime'
  }
  return s
}

class RowError extends Error {
  constructor(readonly line: number, e: unknown) { super((e as Error).message) }
}
/** A MySQL value that carries an offset: converted by the server into the session's own time zone, the one a TIMESTAMP column reads in. */
type Moved = { at: string; offset: string }
type Val = Cell | Moved
function moved(v: string): Moved | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?) ?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(v)
  if (!m) return null
  const o = m[3] === 'Z' ? '+00:00' : `${m[3][0]}${m[3].slice(1, 3)}:${m[3].replace(':', '').slice(3, 5) || '00'}`
  return { at: `${m[1]} ${m[2]}`, offset: o }
}
const lineError = (line: number, e: unknown) => new Error(`Line ${line}: ${(e as Error).message}. Nothing was imported.`)

async function insertRows(q: Queryable, type: DbType, table: string, cols: string, batch: Array<{ line: number; values: Val[] }>, savepoint: boolean): Promise<void> {
  // GENERATED ALWAYS identity columns take the values of the file too
  const override = isPg(type) ? ' OVERRIDING SYSTEM VALUE' : ''
  const make = (rows: Array<{ values: Val[] }>) => {
    const p = new Params(type)
    const sql = `INSERT INTO ${table} ${cols}${override} VALUES ${rows.map((r) => `(${r.values.map((v) => (v !== null && typeof v === 'object' ? `CONVERT_TZ(${p.add(v.at)}, '${v.offset}', @@session.time_zone)` : p.add(v))).join(', ')})`).join(', ')}`
    return { sql, params: p.values }
  }
  // PostgreSQL cannot go on in a failed transaction, unless the batch has a savepoint to return to
  const sp = savepoint && isPg(type)
  if (sp) await q.query('SAVEPOINT dbtools_batch')
  try {
    const m = make(batch)
    await q.query(m.sql, m.params)
    if (sp) await q.query('RELEASE SAVEPOINT dbtools_batch')
  } catch (e) {
    if (batch.length > 1) {
      // Find the row that the server did not like
      if (sp) await q.query('ROLLBACK TO SAVEPOINT dbtools_batch')
      for (const r of batch) {
        try { const m = make([r]); await q.query(m.sql, m.params) } catch (e2) { throw new RowError(r.line, e2) }
      }
    }
    throw new RowError(batch[0].line, e)
  }
}

export async function runImport(db: Db, id: string, options: ImportOptions, target: ImportTarget, ctx: JobContext): Promise<{ rows: number }> {
  refuseReadOnly(db, 'importing data')
  const u = upload(id)
  const type = db.type
  const encoding = await detectEncoding(u.path, options.encoding)
  const delim = (options.delimiter ?? '').slice(0, 1) || detectDelimiter(await sampleText(u.path, encoding))
  // Backslashes are text in a CSV or TSV file; only the COPY blocks of a script are read in PostgreSQL's text form
  const nullText = options.nullText
  const table = qualified(type, target.schema, target.table)
  const s = await db.session()
  const onAbort = () => { s.cancel().catch(() => undefined) }
  ctx.signal.addEventListener('abort', onAbort)
  let created = false
  let started = false
  try {
    // What goes where: field index, column name, and whether empty means NULL
    let cols: Array<{ field: number; name: string; text: boolean; bool: boolean }>
    if (target.type === 'existing') {
      const info = await objects(s, `SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = ${isPg(type) ? '$1' : '?'} AND table_name = ${isPg(type) ? '$2' : '?'}`, [target.schema, target.table])
      const types = new Map(info.map((c) => [c.name!.toLowerCase(), c.type!]))
      if (!types.size) throw new Error(`Table "${target.table}" was not found in "${target.schema}"`)
      cols = target.mapping.map((m) => {
        const t = types.get(m.column.toLowerCase())
        if (t === undefined) throw new Error(`Table "${target.table}" has no column "${m.column}"`)
        return { field: m.field, name: m.column, text: TEXTUAL.test(t), bool: false }
      })
    } else {
      if (!target.columns.length) throw new Error('Choose at least one column to import')
      cols = target.columns.map((c) => ({ field: c.field, name: c.name, text: /^(text|varchar|char|character|citext)/i.test(c.type.trim()), bool: /^bool/i.test(c.type.trim()) && !isPg(type) }))
    }
    if (!cols.length) throw new Error('Choose at least one column to import')
    await s.query(isPg(type) ? 'BEGIN' : 'START TRANSACTION')
    started = true
    if (target.type === 'new') {
      const def = target.columns.map((c) => `${ident(type, c.name)} ${columnType(type, c.type)}`).join(', ')
      await s.query(`CREATE TABLE ${table} (${def})`)
      // MySQL commits a CREATE TABLE at once, so a failed import has to drop it again
      if (!isPg(type)) { created = true; await s.query('START TRANSACTION') }
    } else if (target.truncate) {
      await s.query(isPg(type) ? `TRUNCATE ${table}` : `DELETE FROM ${table}`)
    }
    const colSql = `(${cols.map((c) => ident(type, c.name)).join(', ')})`
    const perBatch = Math.max(1, Math.min(500, Math.floor(MAX_PARAMS / cols.length)))
    let batch: Array<{ line: number; values: Val[] }> = []
    let rows = 0
    let zonesKnown = false
    let needZones = false
    let skipHeader = options.header
    let width = 0
    const flush = async () => {
      if (!batch.length) return
      try { await insertRows(s, type, table, colSql, batch, true) } catch (e) { throw e instanceof RowError ? lineError(e.line, e) : e }
      rows += batch.length
      batch = []
      ctx.progress(rows, null, `Imported ${rows} rows`)
    }
    for await (const chunk of csvRows(u.path, encoding, delim)) {
      aborted(ctx)
      for (const r of chunk) {
        if (skipHeader) { skipHeader = false; width = r.cells.length; continue }
        if (!width) width = r.cells.length
        // A blank line between records is not a record
        if (r.cells.length === 1 && r.cells[0] === '' && !r.quoted[0] && width > 1) continue
        if (r.cells.length !== width) throw lineError(r.line, new Error(`this line has ${r.cells.length} fields, the first one had ${width}`))
        const values = cols.map((c): Val => {
          const v = r.cells[c.field]
          if (v === undefined) throw lineError(r.line, new Error(`this line has no field ${c.field + 1}`))
          // Text keeps what it says, except for the NULL text; anything else that is empty is NULL
          if (c.text) return nullText !== undefined && !r.quoted[c.field] && v === nullText ? null : v
          if (v === '' || (nullText !== undefined && !r.quoted[c.field] && v === nullText)) return null
          const m = !isPg(type) && STAMP.test(v) ? moved(v) : null
          if (m) { needZones = true; return m }
          if (c.bool) return /^(true|t)$/i.test(v) ? '1' : /^(false|f)$/i.test(v) ? '0' : v
          return v
        })
        batch.push({ line: r.line, values })
        if (needZones && !zonesKnown) {
          // Named zones need the server's time zone tables; without them the conversion would answer NULL
          const [ok] = (await s.query("SELECT CONVERT_TZ('2000-01-01 00:00:00', '+00:00', @@session.time_zone) IS NULL")).rows
          if (ok[0] !== '0') throw new Error("Values with a time zone offset need the server's time zone tables (its time zone is a name they do not know); remove the offsets or load the tables")
          zonesKnown = true
        }
        if (batch.length >= perBatch) await flush()
      }
    }
    await flush()
    aborted(ctx)
    await s.query('COMMIT')
    created = false
    started = false
    return { rows }
  } catch (e) {
    if (started) await s.query('ROLLBACK').catch(() => undefined)
    if (created) await s.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined)
    // A statement stopped by the cancel is the cancel, not a bad row
    if (ctx.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
    throw e
  } finally {
    ctx.signal.removeEventListener('abort', onAbort)
    await s.close()
  }
}

// ---------- scripts ----------

const COPY_HEADER = /^COPY[ \t]+([^\n]*?)[ \t]+FROM[ \t]+stdin([^;\n]*);[ \t]*\r?\n/im

const unescapeCopy = (s: string): Cell => {
  if (s === '\\N') return null
  if (!s.includes('\\')) return s
  return s.replace(/\\(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|(.))/g, (_, o: string, h: string, c: string) =>
    o ? String.fromCharCode(parseInt(o, 8)) : h ? String.fromCharCode(parseInt(h, 16)) : ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[c] ?? c)
}

const columnsIn = (list: string): number => {
  let n = 1
  let q = false
  for (const c of list) { if (c === '"') q = !q; else if (c === ',' && !q) n++ }
  return n
}
const linesIn = (t: string) => { let n = 0; for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) n++; return n }

/** Runs an uploaded script one statement at a time, on one session; stops at the first error. */
export async function runScript(db: Db, id: string, schema: string | null, ctx: JobContext): Promise<{ statements: number }> {
  refuseReadOnly(db, 'running a script')
  const u = upload(id)
  const type = db.type
  const pg = isPg(type)
  // A script is never guessed: UTF-8 as it is, anything else stops before the first statement
  const encoding = await scriptEncoding(u.path)
  const s = await db.session()
  const onAbort = () => { s.cancel().catch(() => undefined) }
  ctx.signal.addEventListener('abort', onAbort)
  const it = textOf(u.path, encoding)[Symbol.asyncIterator]()
  let buf = ''
  let lineBase = 1
  let count = 0
  let eof = false
  // A MySQL script that changes the DELIMITER is read whole: the splitter must see it from its start
  let hold = false
  const advance = (n: number) => { lineBase += linesIn(buf.slice(0, n)); buf = buf.slice(n) }
  const read = async () => {
    const m = await it.next()
    if (m.done) { eof = true; return }
    buf += m.value
    if (!pg && /^delimiter[ \t]/im.test(m.value)) hold = true
  }
  const fail = (line: number, e: unknown) => {
    if (ctx.signal.aborted) return Object.assign(new Error('Cancelled'), { name: 'AbortError' })
    return new Error(`Statement ${count} (line ${line}): ${(e as Error).message}`)
  }
  // One disk flush per statement makes a big dump crawl: MySQL runs 500 statements in a transaction of ours, PostgreSQL flushes at the end
  let mine = false
  let pending = 0
  // The script's own transaction, as the server reports it: the number of the statement that opened it
  let txStart: number | null = null
  // The script said SET autocommit = 0: its statements open transactions of the script's, so ours stay out
  let autoOff = false
  let rolledBack = false
  // Statements 1…saved are known to be committed. Counted only when the server confirms it: a lost connection or a
  // deadlock takes back a whole open batch, not just the statement that failed
  let saved = 0
  // A statement is being run, so statement `count` itself has not succeeded
  let running = false
  // The connection broke during a COMMIT: nobody knows whether it happened
  let unsure = false
  // MySQL: a transaction of ours wraps only runs of INSERT, REPLACE, UPDATE and DELETE, and is committed before any other kind of
  // statement (SET, LOCK TABLES, DDL…), at 500 statements and at the end. autocommit itself is the script's.
  let locked = false
  const before = async (sql: string) => {
    if (pg) return
    const first = /^\s*(\w+)/.exec(sql)?.[1].toUpperCase()
    const dml = first === 'INSERT' || first === 'REPLACE' || first === 'UPDATE' || first === 'DELETE'
    if (/^\s*SET\s+(SESSION\s+|@@(SESSION\.)?)?autocommit\s*=\s*(0|off|false)\b/i.test(sql)) autoOff = true
    else if (/^\s*SET\s+(SESSION\s+|@@(SESSION\.)?)?autocommit\s*=\s*(1|on|true)\b/i.test(sql)) autoOff = false
    // MySQL commits an open transaction before these, even when they then fail: done here, so that it is known
    if (txStart !== null && /^\s*(CREATE(?!\s+TEMPORARY)|ALTER|DROP(?!\s+TEMPORARY)|TRUNCATE|RENAME|GRANT|REVOKE|ANALYZE|OPTIMIZE|REPAIR|LOCK\s+TABLES?|BEGIN|START\s+TRANSACTION)\b/i.test(sql)) {
      try { await s.end('commit') } catch (e) { unsure = true; throw e }
      saved = count - 1
      txStart = null
    }
    if (first === 'LOCK') locked = true
    else if (first === 'UNLOCK') locked = false
    if (mine && (!dml || autoOff)) await settle(count - 1)
    // Starting a transaction would release the tables the script locked
    else if (!mine && dml && !autoOff && !locked && txStart === null) { await s.exec('START TRANSACTION'); mine = true; pending = 0 }
  }
  /** Commits our batch, which reaches up to statement `upTo`. */
  const settle = async (upTo: number) => {
    if (!mine) return
    mine = false
    try { await s.end('commit') } catch (e) { unsure = true; throw e }
    saved = upTo
  }
  const after = async (sql: string) => {
    const first = /^\s*(\w+)/.exec(sql)?.[1].toUpperCase()
    if (first === 'ROLLBACK') rolledBack = true
    const live = await s.inTransaction()
    // A COMMIT, a ROLLBACK, a DDL statement or the script's own BEGIN ends ours
    if (mine && (!live || first === 'BEGIN' || first === 'START' || first === 'COMMIT' || first === 'ROLLBACK')) mine = false
    if (!mine) {
      // COMMIT AND CHAIN commits and opens the next one at once
      const chained = live && first === 'COMMIT'
      txStart = live ? (chained ? count : txStart ?? count) : null
      if (!live || chained) saved = count
    } else if (++pending >= 500) await settle(count)
  }

  /** Runs the statements of `text` (which starts at the start of `buf`); answers how much of it was used. */
  const runText = async (text: string, complete: boolean): Promise<number> => {
    // psql commands (\connect, \restrict …) belong to the client, not the server; blanked, so offsets stay
    const clean = pg ? text.replace(/^\\[A-Za-z!?][^\n]*$/gm, (m) => ' '.repeat(m.length)) : text
    let used = 0
    let at = 0
    let line = lineBase
    for (const st of splitStatements(clean, type)) {
      const stop = /^\s*;/.exec(clean.slice(st.to))
      // The last statement may go on in the next piece of the file
      if (!complete && !stop) return used
      aborted(ctx)
      line += linesIn(clean.slice(at, st.from))
      at = st.from
      count++
      ctx.progress(count, null, `Statement ${count}`)
      try {
        running = true
        await before(st.sql)
        await s.query(st.sql)
        running = false
        await after(st.sql)
      } catch (e) { throw fail(line, e) }
      used = st.to + (stop ? stop[0].length : 0)
    }
    return complete ? clean.length : used
  }

  /** `COPY … FROM stdin` data of pg_dump (text form) as parameterised INSERTs; `buf` starts at the first data row. */
  const copyBlock = async (m: RegExpExecArray) => {
    if (/\b(csv|binary)\b/i.test(m[2])) throw new Error(`Statement ${count + 1} (line ${lineBase - 1}): COPY in CSV or binary form is not supported; use the text form of pg_dump`)
    const named = /^(.*?)\s*\((.*)\)$/s.exec(m[1].trim())
    const table = named ? named[1] : m[1].trim()
    const list = named ? named[2] : null
    count++
    ctx.progress(count, null, `Statement ${count}`)
    let batch: Array<{ line: number; values: Cell[] }> = []
    // Inside the script's transaction a failed batch needs a savepoint, or the real error is lost behind "transaction is aborted"
    const inside = pg && (await s.inTransaction())
    // All rows or none, as COPY itself does
    running = true
    if (!inside) await s.begin()
    const flush = async () => {
      if (!batch.length) return
      try { await insertRows(s, type, table, list ? `(${list})` : '', batch, true) } catch (e) { throw e instanceof RowError ? fail(e.line, e) : e }
      batch = []
    }
    for (;;) {
      const nl = buf.indexOf('\n')
      if (nl < 0) {
        aborted(ctx)
        await read()
        if (eof && buf.indexOf('\n') < 0) throw fail(lineBase, new Error('the COPY data does not end with \\.'))
        continue
      }
      const row = buf.slice(0, nl).replace(/\r$/, '')
      const line = lineBase
      buf = buf.slice(nl + 1)
      lineBase++
      if (row === '\\.') break
      const cells = row.split('\t').map(unescapeCopy)
      if (list && cells.length !== columnsIn(list)) throw fail(line, new Error(`this row has ${cells.length} values, the COPY lists ${columnsIn(list)} columns`))
      batch.push({ line, values: cells })
      if (batch.length >= Math.max(1, Math.min(500, Math.floor(MAX_PARAMS / cells.length)))) await flush()
    }
    await flush()
    if (!inside) await s.end('commit').catch((e) => { unsure = true; throw e })
    running = false
    await after('COPY')
  }

  try {
    if (schema) await s.query(pg ? `SET search_path = ${ident(type, schema)}, public` : `USE ${ident(type, schema)}`)
    if (pg) await s.query('SET synchronous_commit = off')
    while (!eof) {
      await read()
      if (hold && !eof) continue
      for (;;) {
        // Whole lines only: a COPY header cut in two must not run as a statement
        const cut = eof ? buf.length : buf.lastIndexOf('\n') + 1
        if (!cut) break
        const usable = buf.slice(0, cut)
        const m = pg ? COPY_HEADER.exec(usable) : null
        if (m) {
          await runText(usable.slice(0, m.index), true)
          advance(m.index + m[0].length)
          await copyBlock(m)
          continue
        }
        advance(await runText(usable, eof))
        break
      }
    }
    if (txStart !== null) throw new Error(`The script ends inside a transaction that was never committed (it began at statement ${txStart})`)
    if (pg) await s.query('SET synchronous_commit = on').then(() => s.query('SELECT pg_current_xact_id()')).catch(() => undefined)
    await settle(count)
    return { statements: count }
  } catch (e) {
    const err = e as Error
    const last = running ? count - 1 : count
    // The server says what is open: our own batch is kept when it is still there, the script's own transaction is rolled back
    const live = await s.inTransaction().catch(() => false)
    if (mine && live) await settle(last).catch(() => undefined)
    else if (live) await s.end('rollback').catch(() => undefined)
    if (err.name !== 'AbortError') {
      const took = `${saved} earlier statement${saved === 1 ? '' : 's'}`
      // The script may have undone work itself (ROLLBACK, ROLLBACK TO SAVEPOINT): then only less is claimed
      const kept = rolledBack ? `${took} ran, but the script rolled some work back itself, so check what stayed` : `${took} took effect`
      const range = saved + 1 === last ? `Statement ${last} was` : `Statements ${saved + 1} to ${last} were`
      err.message += unsure && saved < last ? `. The connection broke while saving, so it is not known whether statements ${saved + 1} to ${last} were stored: check the data. ${kept}`
        : txStart !== null && txStart <= last ? `. The open transaction the script began at statement ${txStart} was rolled back; ${kept}`
          : saved < last ? `. ${range} rolled back by the server too; ${kept}` : `. ${kept}`
    }
    throw err
  } finally {
    ctx.signal.removeEventListener('abort', onAbort)
    // An error can leave the file half read; closing it is the generator's job
    await it.return?.(undefined)
    await s.close()
  }
}
