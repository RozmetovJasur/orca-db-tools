// Export: a table, a query or a whole schema written to a temp file, then handed to the panel in chunks.
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Db, Queryable, Session } from './conn'
import { objects } from './conn'
import type { DbType } from './ddev'
import type { JobContext } from './jobs'
import type { Cell, ExportFormat, ExportOptions, ExportResult, ExportSource, Field, SortKey } from './protocol'
import { codeOnly, ident, isPg, literal, qualified, skipQuoted, splitStatements } from './sqltext'

type Batch = { fields: Field[]; rows: Cell[][] }
type TableSource = Extract<ExportSource, { type: 'table' }>
type DumpSource = Extract<ExportSource, { type: 'dump' }>

const BATCH = 2000
const CHUNK = 512 * 1024
const EXPIRES_MS = 60 * 60 * 1000

// ---------- the files ----------

type Kept = { path: string; name: string; timer: NodeJS.Timeout }
const files = new Map<string, Kept>()
let folder: Promise<string> | null = null

// One private folder for all exports of this worker; nobody else can list or read it
const tempFolder = () => (folder ??= mkdtemp(path.join(os.tmpdir(), 'dbtools-export-')))

export async function discardExports(): Promise<void> {
  for (const f of files.values()) clearTimeout(f.timer)
  files.clear()
  const dir = folder
  folder = null
  if (dir) await rm(await dir, { recursive: true, force: true }).catch(() => undefined)
}

export async function readExportChunk(file: string, offset: number): Promise<{ base64: string; next: number | null }> {
  const f = files.get(file)
  if (!f) throw new Error('This export has expired; run it again')
  const fh = await open(f.path, 'r')
  try {
    const size = (await fh.stat()).size
    const start = Math.max(0, Math.floor(Number(offset) || 0))
    const buf = Buffer.alloc(Math.max(0, Math.min(CHUNK, size - start)))
    const { bytesRead } = await fh.read(buf, 0, buf.length, start)
    const end = start + bytesRead
    return { base64: buf.subarray(0, bytesRead).toString('base64'), next: end < size ? end : null }
  } finally { await fh.close() }
}

const cleanName = (name: string) =>
  // No folders, no control characters, nothing hidden or reserved
  name.replace(/[\\/\u0000-\u001f\u007f:*?"<>|]/g, '_').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '').slice(0, 150) || 'export'

export async function keepExport(file: string, name: string): Promise<{ path: string }> {
  const f = files.get(file)
  if (!f) throw new Error('This export has expired; run it again')
  const dir = path.join(process.env.HOME || os.homedir(), 'Downloads')
  await mkdir(dir, { recursive: true })
  const clean = cleanName(name || f.name)
  const ext = path.extname(clean)
  const stem = clean.slice(0, clean.length - ext.length)
  for (let n = 1; n < 10000; n++) {
    const target = path.join(dir, n === 1 ? clean : `${stem} (${n})${ext}`)
    try {
      // COPYFILE_EXCL: never overwrites, and two saves at once cannot pick the same name
      await copyFile(f.path, target, constants.COPYFILE_EXCL)
      return { path: target }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  throw new Error('Could not find a free file name in Downloads')
}

/** Text written to a file in pieces, so a large export never sits in memory. */
class Sink {
  bytes = 0
  private parts: string[] = []
  private size = 0
  constructor(private fh: Awaited<ReturnType<typeof open>>) {}
  async write(s: string): Promise<void> {
    if (!s) return
    this.parts.push(s)
    this.size += s.length
    if (this.size >= 256 * 1024) await this.flush()
  }
  async flush(): Promise<void> {
    if (!this.parts.length) return
    const buf = Buffer.from(this.parts.join(''), 'utf8')
    this.parts = []
    this.size = 0
    this.bytes += buf.length
    await this.fh.write(buf)
  }
  async close(): Promise<void> { await this.flush(); await this.fh.close() }
}

// ---------- value helpers ----------

const NUMERIC = /^(int[248]?|integer|smallint|mediumint|tinyint|bigint|float[48]?|double( precision)?|real|numeric|decimal|serial|oid|year|bit)$/i
const NUMBER_TEXT = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/
const BINARY = /^(blob|tinyblob|mediumblob|longblob|binary|varbinary|geometry)$/i

// PostgreSQL's bit strings are digits too, but they are not numbers
const isNumber = (type: DbType, ft: string) => NUMERIC.test(ft) && !(isPg(type) && /^bit$/i.test(ft))
// 1562: the type number of varbit, when the connection did not look its name up
const isBits = (type: DbType, ft: string) => isPg(type) && /^(bit|bit varying|varbit|1562)\b/i.test(ft)

/** The value as a JSON token. A number is written as a number only when reading it back gives the same digits; else it is a string. */
function jsonToken(type: DbType, fieldType: string, v: Cell): string {
  if (v === null) return 'null'
  if (/^bool(ean)?$/i.test(fieldType) && (v === 't' || v === 'f')) return v === 't' ? 'true' : 'false'
  if (isNumber(type, fieldType) && NUMBER_TEXT.test(v)) {
    const n = Number(v)
    if (Number.isFinite(n) && String(n) === v && (!/^-?\d+$/.test(v) || Number.isSafeInteger(n))) return v
    return JSON.stringify(v)
  }
  if (/^jsonb?$/i.test(fieldType)) {
    // The column's own text, so big numbers inside keep their digits; line breaks between tokens are only blanks
    try { JSON.parse(v); return v.replace(/[\r\n]+/g, ' ') } catch { return JSON.stringify(v) }
  }
  return JSON.stringify(v)
}

/** A value inside INSERT/UPDATE: numbers bare, bit strings and binary as their literals, the rest a quoted literal. */
function sqlValue(type: DbType, fieldType: string, v: Cell): string {
  if (v === null) return 'NULL'
  if (isBits(type, fieldType) && /^[01]*$/.test(v)) return `B'${v}'`
  if (isNumber(type, fieldType) && NUMBER_TEXT.test(v)) return v
  if (!isPg(type) && BINARY.test(fieldType)) {
    // The connection shows binary as 0x… unless it is text; bytes that spell 0x… are shown in hex too, so this is unambiguous
    if (/^0x/i.test(v)) return v === '0x' ? "''" : v
    return v === '' ? "''" : `0x${Buffer.from(v, 'utf8').toString('hex')}`
  }
  return literal(type, v)
}

const uniqueNames = (fields: Field[]): string[] => {
  const seen = new Map<string, number>()
  return fields.map((f) => {
    const n = (seen.get(f.name) ?? 0) + 1
    seen.set(f.name, n)
    return n === 1 ? f.name : `${f.name}_${n}`
  })
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
// XML 1.0 cannot carry most control characters at all
const escapeXml = (s: string) => escapeHtml(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')

// ---------- formats ----------

interface Fmt { head(): string; row(r: Cell[]): string; tail(): string }
type Target = { name: string; pk: string[]; overriding: boolean }

function makeFormat(type: DbType, o: ExportOptions, fields: Field[], t: Target): Fmt {
  const names = uniqueNames(fields)
  const header = o.header !== false
  switch (o.format) {
    case 'csv':
    case 'tsv': {
      // TSV is CSV with a tab: quoted where needed, no backslash escapes (other programs read it the same way)
      const d = o.format === 'tsv' ? '\t' : o.delimiter || ','
      const nul = o.nullText ?? ''
      const cell = (v: Cell) => {
        if (v === null) return nul
        // With an empty NULL text, "" is what tells an empty string from NULL
        if (v === '' ? nul === '' : v.includes(d) || /["\r\n]/.test(v) || (nul !== '' && v === nul)) return v === '' ? '""' : `"${v.replace(/"/g, '""')}"`
        return v
      }
      return { head: () => (header ? names.map((n) => cell(n === '' ? '""' : n)).join(d) + '\r\n' : ''), row: (r) => r.map(cell).join(d) + '\r\n', tail: () => '' }
    }
    case 'json':
    case 'jsonl': {
      const obj = (r: Cell[]) => `{${names.map((n, i) => `${JSON.stringify(n)}:${jsonToken(type, fields[i].type, r[i])}`).join(',')}}`
      if (o.format === 'jsonl') return { head: () => '', row: (r) => obj(r) + '\n', tail: () => '' }
      let n = 0
      return { head: () => '[', row: (r) => (n++ ? ',\n' : '\n') + obj(r), tail: () => (n ? '\n]\n' : ']\n') }
    }
    case 'markdown': {
      const cell = (v: Cell) => (v === null ? 'NULL' : v.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>'))
      return {
        head: () => `| ${names.map(cell).join(' | ')} |\n| ${names.map(() => '---').join(' | ')} |\n`,
        row: (r) => `| ${r.map(cell).join(' | ')} |\n`, tail: () => ''
      }
    }
    case 'html':
      return {
        head: () => `<!DOCTYPE html>\n<meta charset="utf-8">\n<table>\n<thead><tr>${names.map((n) => `<th>${escapeHtml(n)}</th>`).join('')}</tr></thead>\n<tbody>\n`,
        row: (r) => `<tr>${r.map((v) => (v === null ? '<td><em>NULL</em></td>' : `<td>${escapeHtml(v)}</td>`)).join('')}</tr>\n`,
        tail: () => '</tbody>\n</table>\n'
      }
    case 'xml':
      return {
        head: () => '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n',
        row: (r) => `<row>${r.map((v, i) => (v === null ? `<field name="${escapeXml(names[i])}" null="true"/>` : `<field name="${escapeXml(names[i])}">${escapeXml(v)}</field>`)).join('')}</row>\n`,
        tail: () => '</rows>\n'
      }
    case 'sql-insert': return new InsertFmt(type, t.name, fields, o.batch ?? 100, t.overriding)
    case 'sql-update': {
      const key = t.pk.map((k) => names.indexOf(k))
      if (!t.pk.length || key.some((i) => i < 0)) throw new Error('SQL UPDATE export needs the primary key columns in the result')
      const set = names.map((_, i) => i).filter((i) => !key.includes(i))
      return {
        head: () => '',
        row: (r) => set.length
          ? `UPDATE ${t.name} SET ${set.map((i) => `${ident(type, names[i])} = ${sqlValue(type, fields[i].type, r[i])}`).join(', ')} WHERE ${key.map((i) => `${ident(type, names[i])} = ${sqlValue(type, fields[i].type, r[i])}`).join(' AND ')};\n`
          : '',
        tail: () => ''
      }
    }
    default:
      throw new Error(`Unknown export format "${String(o.format)}"`)
  }
}

/** INSERT with many rows in one statement. */
class InsertFmt implements Fmt {
  private rows: string[] = []
  private size = 0
  private head_: string
  constructor(private type: DbType, target: string, private fields: Field[], private batch: number, overriding: boolean) {
    this.head_ = `INSERT INTO ${target} (${fields.map((f) => ident(type, f.name)).join(', ')})${overriding ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES\n`
  }
  head = () => ''
  row(r: Cell[]): string {
    const one = `(${r.map((v, i) => sqlValue(this.type, this.fields[i].type, v)).join(', ')})`
    this.rows.push(one)
    this.size += one.length
    // A statement of big values stays well under the server's packet limit
    return this.rows.length >= Math.max(1, this.batch) || this.size > 1_000_000 ? this.tail() : ''
  }
  tail(): string {
    if (!this.rows.length) return ''
    const s = `${this.head_}${this.rows.join(',\n')};\n`
    this.rows = []
    this.size = 0
    return s
  }
}

const EXT: Record<ExportFormat, [string, string]> = {
  csv: ['csv', 'text/csv'], tsv: ['tsv', 'text/tab-separated-values'], json: ['json', 'application/json'], jsonl: ['jsonl', 'application/x-ndjson'],
  'sql-insert': ['sql', 'application/sql'], 'sql-update': ['sql', 'application/sql'], markdown: ['md', 'text/markdown'], html: ['html', 'text/html'], xml: ['xml', 'application/xml']
}

// ---------- reading ----------

const aborted = (ctx: JobContext) => {
  if (ctx.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
}

type TableInfo = {
  columns: Array<{ name: string; generated: boolean; serial: boolean; identityAlways: boolean; binary: boolean }>
  pk: string[]
  /** PostgreSQL: 'p' for a partitioned table. */
  relkind: string | null
  /** PostgreSQL: other tables inherit from it or are its partitions. */
  hasChildren: boolean
}

async function tableInfo(q: Queryable, type: DbType, schema: string, table: string): Promise<TableInfo> {
  if (isPg(type)) {
    const rel = `(quote_ident($1) || '.' || quote_ident($2))::regclass`
    const cols = await objects(q, `SELECT a.attname AS name, a.attgenerated <> '' AS gen, a.attidentity = 'a' AS ida,
        pg_get_serial_sequence(quote_ident($1) || '.' || quote_ident($2), a.attname) IS NOT NULL AS ser
      FROM pg_attribute a WHERE a.attrelid = ${rel} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [schema, table])
    const pk = await objects(q, `SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
      WHERE i.indrelid = ${rel} AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`, [schema, table])
    const [kind] = await objects(q, `SELECT c.relkind AS kind, EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid) AS kids FROM pg_class c WHERE c.oid = ${rel}`, [schema, table])
    return {
      columns: cols.map((c) => ({ name: c.name!, generated: c.gen === 't', serial: c.ser === 't', identityAlways: c.ida === 't', binary: false })),
      pk: pk.map((p) => p.name!), relkind: kind?.kind ?? null, hasChildren: kind?.kids === 't'
    }
  }
  const cols = await objects(q, `SELECT COLUMN_NAME AS name, COALESCE(GENERATION_EXPRESSION, '') AS gen, DATA_TYPE AS dtype FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [schema, table])
  if (!cols.length) throw new Error(`Table "${table}" was not found in "${schema}"`)
  const pk = await objects(q, `SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`, [schema, table])
  return {
    columns: cols.map((c) => ({ name: c.name!, generated: c.gen !== '', serial: false, identityAlways: false, binary: /^(binary|varbinary|tinyblob|blob|mediumblob|longblob)$/i.test(c.dtype ?? '') })),
    pk: pk.map((p) => p.name!), relkind: null, hasChildren: false
  }
}

type TableQuery = { schema: string; table: string; cols: string[]; where?: string; search?: string; searchCols: string[]; orderBy?: SortKey[]; orderText?: string; only?: boolean }

const stripWord = (s: string, word: RegExp) => s.replace(word, '').trim()

function conditions(type: DbType, t: TableQuery): string[] {
  const out: string[] = []
  const where = stripWord(t.where ?? '', /^\s*where\s+/i)
  if (where) out.push(`(${where}\n)`)
  if (t.search) {
    const pattern = literal(type, `%${t.search.replace(/[\\%_]/g, '\\$&')}%`)
    const any = t.searchCols.map((c) => (isPg(type) ? `${ident(type, c)}::text ILIKE ${pattern}` : `CAST(${ident(type, c)} AS CHAR) LIKE ${pattern}`))
    if (any.length) out.push(`(${any.join(' OR ')})`)
  }
  return out
}

function orderOf(type: DbType, t: TableQuery): string {
  const text = stripWord(t.orderText ?? '', /^\s*order\s+by\s+/i)
  const parts = text ? [text] : (t.orderBy ?? []).map((k) => `${ident(type, k.column)} ${k.dir === 'desc' ? 'DESC' : 'ASC'}`)
  return parts.length ? `ORDER BY ${parts.join(', ')}` : ''
}

/** One statement streamed in batches inside the snapshot; an empty result still answers once, with its columns. */
async function* streamed(s: Session, sql: string, ctx: JobContext, empty: Field[] = []): AsyncGenerator<Batch> {
  let any = false
  for await (const b of s.stream(sql, [], BATCH)) {
    aborted(ctx)
    any = true
    yield b
  }
  if (!any) yield { fields: empty, rows: [] }
}

async function* tableRows(type: DbType, s: Session, t: TableQuery, ctx: JobContext): AsyncGenerator<Batch> {
  const list = t.cols.map((c) => ident(type, c)).join(', ')
  const conds = conditions(type, t)
  const sql = `SELECT ${list} FROM ${t.only ? 'ONLY ' : ''}${qualified(type, t.schema, t.table)}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''} ${orderOf(type, t)}`
  yield* streamed(s, sql, ctx, t.cols.map((name) => ({ name, type: '' })))
}

async function* queryRows(db: Db, s: Session, source: Extract<ExportSource, { type: 'query' }>, ctx: JobContext): AsyncGenerator<Batch> {
  const parts = splitStatements(source.sql, db.type)
  if (!parts.length) throw new Error('There is no SQL to export')
  if (parts.length > 1) throw new Error('Export takes exactly one statement; run the others separately')
  const sql = parts[0].sql
  const first = /^[\s(]*(\w+)/.exec(codeOnly(sql, db.type))?.[1].toLowerCase() ?? ''
  const allowed = isPg(db.type) ? ['select', 'with', 'values', 'table'] : ['select', 'with', 'values', 'table', 'show', 'describe', 'desc', 'explain']
  if (!allowed.includes(first)) throw new Error('Only a query that returns rows can be exported (SELECT, WITH, VALUES, TABLE)')
  if (source.schema) await s.exec(isPg(db.type) ? `SET LOCAL search_path = ${ident(db.type, source.schema)}, public` : `USE ${ident(db.type, source.schema)}`)
  yield* streamed(s, sql, ctx)
}

// ---------- the export ----------

export async function runExport(
  db: Db, source: ExportSource, options: ExportOptions, ctx: JobContext, ddl: (schema: string, name: string) => Promise<string>
): Promise<ExportResult> {
  const isDump = source.type === 'dump'
  if (!isDump && !EXT[options.format]) throw new Error(`Unknown export format "${String(options.format)}"`)
  const [ext, mime] = isDump ? EXT['sql-insert'] : EXT[options.format]
  const base = source.type === 'table' ? source.table : source.type === 'dump' ? source.schema : source.name || 'query'
  const dir = await tempFolder()
  const id = randomUUID()
  const file = path.join(dir, id)
  const fh = await open(file, 'wx', 0o600)
  const sink = new Sink(fh)
  let s: Session | undefined
  const onAbort = () => { s?.cancel().catch(() => undefined) }
  ctx.signal.addEventListener('abort', onAbort)
  let rows = 0
  let ok = false
  try {
    s = await db.session()
    // Cancelled while connecting: nothing to stop yet, so stop here
    aborted(ctx)
    await s.begin({ readOnly: true, snapshot: true })
    if (source.type === 'dump') rows = await writeDump(db, s, source, options, ctx, ddl, sink)
    else rows = await writeRows(db, s, source, options, ctx, ddl, sink)
    // A cancelled statement can still answer (MySQL's SLEEP does): the file is not wanted then
    aborted(ctx)
    ok = true
  } finally {
    ctx.signal.removeEventListener('abort', onAbort)
    await s?.end('rollback').catch(() => undefined)
    await s?.close()
    await sink.close().catch(() => undefined)
    if (!ok) await rm(file, { force: true })
  }
  const name = `${cleanName(base)}.${ext}`
  const timer = setTimeout(() => { files.delete(id); rm(file, { force: true }).catch(() => undefined) }, EXPIRES_MS)
  timer.unref()
  files.set(id, { path: file, name, timer })
  return { file: id, name, bytes: (await stat(file)).size, rows, mime }
}

async function writeRows(
  db: Db, s: Session, source: TableSource | Extract<ExportSource, { type: 'query' }>, o: ExportOptions, ctx: JobContext,
  ddl: (schema: string, name: string) => Promise<string>, sink: Sink
): Promise<number> {
  const sql = o.format === 'sql-insert' || o.format === 'sql-update'
  let info: TableInfo | null = null
  let gen: AsyncGenerator<Batch>
  let schema: string | undefined
  let table: string | undefined
  let pk: string[] = []
  if (source.type === 'table') {
    schema = source.schema
    table = source.table
    info = await tableInfo(s, db.type, schema, table)
    pk = info.pk
    const known = new Set(info.columns.map((c) => c.name))
    let cols = source.columns?.length ? source.columns : info.columns.map((c) => c.name)
    for (const c of cols) if (!known.has(c)) throw new Error(`Column "${c}" does not exist in "${table}"`)
    if (sql) {
      const generated = new Set(info.columns.filter((c) => c.generated).map((c) => c.name))
      cols = cols.filter((c) => !generated.has(c))
      if (o.format === 'sql-update') {
        if (!pk.length) throw new Error(`SQL UPDATE export needs a primary key, and "${table}" has none`)
        cols = [...cols, ...pk.filter((c) => !cols.includes(c))]
      }
    }
    if (!cols.length) throw new Error('There are no columns to export')
    // A parent table is read as the grid reads it: with everything that inherits from it
    gen = tableRows(db.type, s, { ...source, cols, searchCols: info.columns.map((c) => c.name) }, ctx)
  } else {
    schema = source.schema
    table = source.name
    if (sql && schema && table) {
      info = await tableInfo(s, db.type, schema, table).catch(() => null)
      pk = info?.pk ?? []
    }
    if (o.format === 'sql-update' && !pk.length) throw new Error('SQL UPDATE export needs a table with a primary key: export the table itself, or give the query a schema and table name')
    gen = queryRows(db, s, source, ctx)
  }
  const target: Target = {
    name: qualified(db.type, schema, table || 'query_result'), pk,
    overriding: isPg(db.type) && Boolean(info?.columns.some((c) => c.identityAlways))
  }
  let fmt: Fmt | null = null
  let rows = 0
  for await (const b of gen) {
    if (!fmt) {
      fmt = makeFormat(db.type, o, b.fields, target)
      if (o.format === 'sql-insert' && o.withDdl && source.type === 'table') {
        const text = (await ddl(source.schema, source.table)).trim()
        await sink.write(`${text.endsWith(';') ? text : text + ';'}\n\n`)
      }
      await sink.write(fmt.head())
    }
    for (const r of b.rows) await sink.write(fmt.row(r))
    rows += b.rows.length
    ctx.progress(rows, null, table ? `Exporting ${table}` : 'Exporting')
  }
  if (fmt) await sink.write(fmt.tail())
  return rows
}

/** Tables with the ones they reference (or inherit from) first; a cycle is cut where it is found. */
async function dependencyOrder(db: Db, q: Queryable, schema: string, tables: string[]): Promise<{ order: string[]; parents: Map<string, string[]> }> {
  const rows = isPg(db.type)
    ? await objects(q, `SELECT t.relname AS child, p.relname AS parent FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
        JOIN pg_class p ON p.oid = c.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace WHERE c.contype = 'f' AND tn.nspname = $1 AND pn.nspname = $1
        UNION SELECT t.relname, p.relname FROM pg_inherits i JOIN pg_class t ON t.oid = i.inhrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
        JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = p.relnamespace WHERE tn.nspname = $1 AND pn.nspname = $1`, [schema])
    : await objects(q, `SELECT DISTINCT TABLE_NAME AS child, REFERENCED_TABLE_NAME AS parent FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_SCHEMA = ?`, [schema, schema])
  const parents = new Map<string, string[]>()
  for (const r of rows) parents.set(r.child!, [...(parents.get(r.child!) ?? []), r.parent!])
  const wanted = new Set(tables)
  const seen = new Set<string>()
  const out: string[] = []
  const visit = (t: string) => {
    if (seen.has(t)) return
    seen.add(t)
    for (const p of parents.get(t) ?? []) if (wanted.has(p)) visit(p)
    out.push(t)
  }
  tables.forEach(visit)
  return { order: out, parents }
}

type PgType = { name: string; sql: string; deps: string[] }

/** Enum, domain and composite types of a schema as CREATE statements, in an order that works. */
async function pgTypes(q: Queryable, schema: string, tables: string[], bare: (s: string) => string): Promise<PgType[]> {
  const ns = `n.nspname = $1`
  const types = await objects(q, `SELECT t.typname AS name, t.typtype AS kind, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull AS nn, t.typdefault AS def
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE ${ns} AND (t.typtype IN ('e', 'd')
      OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))) ORDER BY t.typname`, [schema])
  const labels = await objects(q, `SELECT t.typname AS name, e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${ns} ORDER BY t.typname, e.enumsortorder`, [schema])
  const checks = await objects(q, `SELECT t.typname AS name, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_type t ON t.oid = c.contypid JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${ns} AND c.contypid <> 0 ORDER BY t.typname, c.conname`, [schema])
  const attrs = await objects(q, `SELECT t.typname AS name, a.attname AS attr, format_type(a.atttypid, a.atttypmod) AS type FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    JOIN pg_attribute a ON a.attrelid = t.typrelid WHERE ${ns} AND t.typtype = 'c' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY t.typname, a.attnum`, [schema])
  const own = new Set(types.map((t) => t.name!))
  const out: PgType[] = types.map((t) => {
    const name = t.name!
    const id = ident('postgres', name)
    let sql: string
    let text = ''
    if (t.kind === 'e') sql = `CREATE TYPE ${id} AS ENUM (${labels.filter((l) => l.name === name).map((l) => literal('postgres', l.label)).join(', ')});`
    else if (t.kind === 'd') {
      text = bare(t.base!)
      sql = `CREATE DOMAIN ${id} AS ${text}${t.def !== null ? ` DEFAULT ${t.def}` : ''}${t.nn === 't' ? ' NOT NULL' : ''}${checks.filter((c) => c.name === name).map((c) => ` ${c.def}`).join('')};`
    } else {
      const a = attrs.filter((x) => x.name === name)
      text = a.map((x) => bare(x.type!)).join(' ')
      sql = `CREATE TYPE ${id} AS (${a.map((x) => `${ident('postgres', x.attr!)} ${bare(x.type!)}`).join(', ')});`
    }
    // Another type of the schema named inside this one has to exist first
    const deps = [...own].filter((o) => o !== name && new RegExp(`(^|[^\\w])"?${o.replace(/"/g, '""').replace(/[^\w]/g, '\\$&')}"?([^\\w]|$)`).test(text))
    return { name, sql, deps }
  })
  const done = new Set<string>()
  const sorted: PgType[] = []
  const visit = (t: PgType) => {
    if (done.has(t.name)) return
    done.add(t.name)
    for (const d of t.deps) { const x = out.find((o) => o.name === d); if (x) visit(x) }
    sorted.push(t)
  }
  out.forEach(visit)
  // Only what the dumped tables use, and what those need in turn
  const arr = `{${tables.map((t) => `"${t.replace(/(["\\])/g, '\\$1')}"`).join(',')}}`
  const used = await objects(q, `SELECT DISTINCT t.typname AS name FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
    JOIN pg_type t0 ON t0.oid = a.atttypid JOIN pg_type t ON t.oid = CASE WHEN t0.typcategory = 'A' THEN t0.typelem ELSE t0.oid END JOIN pg_namespace tn ON tn.oid = t.typnamespace
    WHERE cn.nspname = $1 AND tn.nspname = $1 AND c.relname = ANY ($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped`, [schema, arr])
  const keep = new Set<string>()
  const need = (n: string) => { if (keep.has(n)) return; keep.add(n); for (const d of out.find((o) => o.name === n)?.deps ?? []) need(d) }
  used.forEach((u) => need(u.name!))
  return sorted.filter((t) => keep.has(t.name))
}

type Kin = { schema: string; name: string }

/** The tables that inherit directly from (or are partitions of) a table, in any schema: from pg_inherits only. */
async function inheritanceKids(q: Queryable): Promise<(schema: string, name: string) => Kin[]> {
  const edges = await objects(q, `SELECT pn.nspname AS ps, p.relname AS p, cn.nspname AS cs, c.relname AS c FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = p.relnamespace`)
  const kids = new Map<string, Kin[]>()
  for (const e of edges) kids.set(`${e.ps}\u0000${e.p}`, [...(kids.get(`${e.ps}\u0000${e.p}`) ?? []), { schema: e.cs!, name: e.c! }])
  return (schema, name) => kids.get(`${schema}\u0000${name}`) ?? []
}

/** Takes `schema.` off names in SQL, but not out of strings and comments. */
function stripSchema(sql: string, type: DbType, schema: string): string {
  const quoted = ident(type, schema)
  // format_type leaves a plain name unquoted
  const plain = isPg(type) && /^[a-z_][a-z0-9_$]*$/.test(schema) ? `${schema}.` : null
  let out = ''
  for (let i = 0; i < sql.length; ) {
    const j = skipQuoted(sql, i, type)
    if (j > i) {
      if (sql.slice(i, j) === quoted && sql[j] === '.') { i = j + 1; continue }
      out += sql.slice(i, j)
      i = j
    } else if (plain && sql.startsWith(plain, i) && !/[\w$"]/.test(sql[i - 1] ?? ' ')) i += plain.length
    else out += sql[i++]
  }
  return out
}

async function writeDump(
  db: Db, s: Session, src: DumpSource, o: ExportOptions, ctx: JobContext, ddl: (schema: string, name: string) => Promise<string>, sink: Sink
): Promise<number> {
  if (!src.structure && !src.data) throw new Error('Choose structure, data or both')
  const pg = isPg(db.type)
  const tables = [...new Set(src.tables)]
  if (!tables.length) throw new Error('Choose at least one table')
  const { order, parents } = await dependencyOrder(db, s, src.schema, tables)
  // The script is written without schema names, so it can be loaded into any schema
  const bare = (sql: string) => stripSchema(sql, db.type, src.schema)
  const end = (sql: string) => { const t = sql.trim(); return t.endsWith(';') || /\n\s*delimiter\s*;\s*$/i.test(t) ? t : `${t};` }
  await sink.write(`-- DB Tools dump of schema ${src.schema.replace(/[\r\n\u2028\u2029]+/g, ' ')}\n-- ${new Date().toISOString()}\n`)
  // MySQL: without NO_AUTO_VALUE_ON_ZERO a row with id 0 would get the next number
  await sink.write(pg ? 'BEGIN;\nSET standard_conforming_strings = on;\n'
    : "SET NAMES utf8mb4;\nSET @OLD_SQL_MODE = @@SQL_MODE, SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';\nSET FOREIGN_KEY_CHECKS = 0;\n")
  const types = pg && src.structure ? await pgTypes(s, src.schema, order, bare) : []
  if (src.structure && src.drop) {
    await sink.write('\n')
    for (const t of [...order].reverse()) await sink.write(`DROP TABLE IF EXISTS ${ident(db.type, t)};\n`)
    for (const t of [...types].reverse()) await sink.write(`DROP ${/^CREATE DOMAIN/.test(t.sql) ? 'DOMAIN' : 'TYPE'} IF EXISTS ${ident(db.type, t.name)};\n`)
  }
  for (const t of types) await sink.write(`\n${t.sql}\n`)
  // PostgreSQL: foreign keys that came as separate statements wait until the data is in
  const deferred: string[] = []
  if (src.structure) {
    for (const t of order) {
      aborted(ctx)
      ctx.progress(0, order.length, `Structure of ${t}`)
      const text = bare(await ddl(src.schema, t))
      await sink.write(`\n`)
      if (!pg) { await sink.write(`${end(text)}\n`); continue }
      for (const st of splitStatements(text, db.type)) {
        if (/^ALTER\s+TABLE\b[\s\S]*\bADD\s+CONSTRAINT\b[\s\S]*\bFOREIGN\s+KEY\b/i.test(codeOnly(st.sql, db.type))) deferred.push(end(st.sql))
        else await sink.write(`${end(st.sql)}\n`)
      }
    }
  }
  let rows = 0
  if (src.data) {
    const kidsOf = pg ? await inheritanceKids(s) : () => []
    const wanted = new Set(order)
    // A table of the list is always dumped itself, with its own columns. Tables that inherit from it and are not in the list
    // would be lost: their rows go into it, cut to its columns. Each such table belongs to one table of the list only.
    const claimed = new Set<string>()
    for (const [n, t] of order.entries()) {
      aborted(ctx)
      const info = await tableInfo(s, db.type, src.schema, t)
      const cols = info.columns.filter((c) => !c.generated).map((c) => c.name)
      if (!cols.length) continue
      const reads: Array<{ schema: string; table: string }> = []
      // A partitioned table holds no rows of its own; a plain parent is read without its children
      if (!(pg && info.relkind === 'p')) reads.push({ schema: src.schema, table: t })
      const added: string[] = []
      const walk = (schema: string, name: string) => {
        for (const k of kidsOf(schema, name)) {
          if (k.schema === src.schema && wanted.has(k.name)) continue
          const id = `${k.schema}\u0000${k.name}`
          if (claimed.has(id)) continue
          claimed.add(id)
          reads.push({ schema: k.schema, table: k.name })
          added.push(k.schema === src.schema ? k.name : `${k.schema}.${k.name}`)
          walk(k.schema, k.name)
        }
      }
      if (pg && info.hasChildren) walk(src.schema, t)
      if (!reads.length) continue
      const note = added.length ? ` (with the rows of tables that are not in this dump: ${added.join(', ')})` : ''
      await sink.write(`\n-- Data of ${t.replace(/[\r\n\u2028\u2029]+/g, ' ')}${note.replace(/[\r\n\u2028\u2029]+/g, ' ')}\n`)
      let fmt: Fmt | null = null
      for (const [i, r] of reads.entries()) {
        for await (const b of tableRows(db.type, s, { schema: r.schema, table: r.table, cols, searchCols: [], only: pg && (i > 0 || info.hasChildren) }, ctx)) {
          fmt ??= new InsertFmt(db.type, ident(db.type, t), b.fields, o.batch ?? 100, pg && info.columns.some((c) => c.identityAlways))
          for (const row of b.rows) await sink.write(fmt.row(row))
          rows += b.rows.length
          ctx.progress(n, order.length, `Data of ${t}`)
        }
      }
      if (fmt) await sink.write(fmt.tail())
    }
    if (pg) {
      // Serial and identity counters continue after the highest loaded value
      for (const t of order) {
        const info = await tableInfo(s, db.type, src.schema, t)
        for (const c of info.columns.filter((x) => x.serial)) {
          const col = ident(db.type, c.name)
          await sink.write(`SELECT setval(pg_get_serial_sequence(${literal(db.type, ident(db.type, t))}, ${literal(db.type, c.name)}), COALESCE(MAX(${col}), 1), MAX(${col}) IS NOT NULL) FROM ${ident(db.type, t)};\n`)
        }
      }
    }
  }
  if (deferred.length) await sink.write(`\n${deferred.join('\n')}\n`)
  await sink.write(pg ? '\nCOMMIT;\n' : '\nSET FOREIGN_KEY_CHECKS = 1;\nSET SQL_MODE = @OLD_SQL_MODE;\n')
  return rows
}
