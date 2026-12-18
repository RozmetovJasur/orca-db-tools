// Search a text through all the tables of a schema.
import type { Db } from './conn'
import { objects, Params } from './conn'
import type { DbType } from './ddev'
import type { JobContext } from './jobs'
import type { Cell, RowKey, SearchHit } from './protocol'
import { ident, isPg, qualified } from './sqltext'

export type SearchRequest = { schema: string; text: string; tables?: string[]; caseSensitive?: boolean; exact?: boolean }

const PER_TABLE = 50
const TOTAL = 1000
const TIMEOUT_MS = 15000

const PG_TYPES = ['text', 'varchar', 'bpchar', 'citext', 'name', 'int2', 'int4', 'int8', 'numeric', 'float4', 'float8', 'uuid', 'json', 'jsonb',
  'date', 'time', 'timetz', 'timestamp', 'timestamptz']
const MY_TYPES = ['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set', 'tinyint', 'smallint', 'mediumint', 'int', 'bigint',
  'decimal', 'float', 'double', 'json', 'date', 'datetime', 'timestamp', 'time', 'year']

const sq = (v: string) => `'${v.replace(/'/g, "''")}'`

/** The part of a value around the first match, at most 200 characters. */
function around(value: string, at: number, length: number): string {
  if (value.length <= 200) return value
  const start = Math.max(0, Math.min(at - 80, value.length - 200))
  return `${start ? '…' : ''}${value.slice(start, start + 200)}${start + 200 < value.length ? '…' : ''}`
}

export async function searchData(db: Db, req: SearchRequest, ctx: JobContext): Promise<{ hits: SearchHit[]; skipped: string[] }> {
  const type: DbType = db.type
  const pg = isPg(type)
  const text = req.text
  if (!text) throw new Error('Type the text to look for')
  const schema = req.schema

  // Columns worth searching, and the keys that identify a row, of the whole schema in two queries
  const colRows = pg
    ? await objects(db, `SELECT c.relname AS tbl, a.attname AS col FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_type t ON t.oid = a.atttypid WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
        AND (t.typname IN (${PG_TYPES.map(sq).join(',')}) OR t.typtype = 'e') ORDER BY c.relname, a.attnum`, [schema])
    : await objects(db, `SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col FROM information_schema.COLUMNS c JOIN information_schema.TABLES t
        ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME WHERE c.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE'
        AND c.DATA_TYPE IN (${MY_TYPES.map(sq).join(',')}) ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`, [schema])
  const pkRows = pg
    ? await objects(db, `SELECT c.relname AS tbl, a.attname AS col FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE n.nspname = $1 AND i.indisprimary
        ORDER BY c.relname, array_position(i.indkey::int2[], a.attnum)`, [schema])
    : await objects(db, `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY TABLE_NAME, ORDINAL_POSITION`, [schema])
  const columns = new Map<string, string[]>()
  for (const r of colRows) columns.set(r.tbl!, [...(columns.get(r.tbl!) ?? []), r.col!])
  const keys = new Map<string, string[]>()
  for (const r of pkRows) keys.set(r.tbl!, [...(keys.get(r.tbl!) ?? []), r.col!])
  const wanted = req.tables?.length ? new Set(req.tables) : null
  const tables = [...columns.keys()].filter((t) => !wanted || wanted.has(t))

  const needle = req.caseSensitive ? text : text.toLowerCase()
  const find = (v: string): number => (req.exact ? ((req.caseSensitive ? v : v.toLowerCase()) === needle ? 0 : -1) : (req.caseSensitive ? v : v.toLowerCase()).indexOf(needle))
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`

  const hits: SearchHit[] = []
  const skipped: string[] = []
  const s = await db.session()
  const onAbort = () => { s.cancel().catch(() => undefined) }
  ctx.signal.addEventListener('abort', onAbort)
  try {
    for (const [n, table] of tables.entries()) {
      if (ctx.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
      if (hits.length >= TOTAL) { skipped.push(`${table}: the limit of ${TOTAL} hits was reached`); continue }
      ctx.progress(n, tables.length, `Searching ${table}`)
      const cols = columns.get(table)!
      const key = keys.get(table) ?? []
      const select = [...new Set([...key, ...cols])]
      const p = new Params(type)
      const cond = cols.map((c) => {
        const col = ident(type, c)
        if (pg) {
          const v = `${col}::text`
          if (req.exact) return req.caseSensitive ? `${v} = ${p.add(text)}` : `lower(${v}) = lower(${p.add(text)})`
          return `${v} ${req.caseSensitive ? 'LIKE' : 'ILIKE'} ${p.add(like)}`
        }
        // Binary collation compares exactly; the general one ignores case
        const v = `CAST(${col} AS CHAR CHARACTER SET utf8mb4) COLLATE ${req.caseSensitive ? 'utf8mb4_bin' : 'utf8mb4_general_ci'}`
        return req.exact ? `${v} = ${p.add(text)}` : `${v} LIKE ${p.add(like)}`
      })
      const limit = Math.min(PER_TABLE, TOTAL - hits.length)
      const body = `${select.map((c) => ident(type, c)).join(', ')} FROM ${qualified(type, schema, table)} WHERE ${cond.join(' OR ')} LIMIT ${limit}`
      try {
        let rows: Cell[][]
        if (pg) {
          await s.begin({ readOnly: true })
          try {
            await s.query(`SET LOCAL statement_timeout = ${TIMEOUT_MS}`)
            rows = (await s.query(`SELECT ${body}`, p.values)).rows
          } finally { await s.end('rollback').catch(() => undefined) }
        } else {
          const hint = type === 'mariadb' ? `SET STATEMENT max_statement_time=${TIMEOUT_MS / 1000} FOR SELECT ${body}` : `SELECT /*+ MAX_EXECUTION_TIME(${TIMEOUT_MS}) */ ${body}`
          rows = (await s.query(hint, p.values)).rows
        }
        for (const row of rows) {
          const get = (c: string) => row[select.indexOf(c)]
          let at = -1
          let col = ''
          for (const c of cols) {
            const v = get(c)
            if (v === null) continue
            const i = find(v)
            if (i >= 0) { at = i; col = c; break }
          }
          if (!col) {
            // The server's idea of a match (collation, accents) is wider than ours: show the first value it could mean
            col = cols.find((c) => get(c) !== null) ?? cols[0]
            at = 0
          }
          const value = get(col) ?? ''
          hits.push({ schema, table, column: col, key: Object.fromEntries(key.map((k): [string, Cell] => [k, get(k)])) as RowKey, value: around(value, at, text.length) })
        }
      } catch (e) {
        if (ctx.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
        const m = (e as Error).message
        skipped.push(`${table}: ${/timeout|canceling statement|maximum statement execution time|max_statement_time|interrupted/i.test(m) ? `took longer than ${TIMEOUT_MS / 1000} seconds` : m}`)
      }
    }
    ctx.progress(tables.length, tables.length, 'Done')
    return { hits, skipped }
  } finally {
    ctx.signal.removeEventListener('abort', onAbort)
    await s.close()
  }
}
