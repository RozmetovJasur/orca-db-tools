// The data grid: reading a page of rows and writing edits back in one transaction.
import { Params, type Db, type Queryable } from './conn'
import type { Cell, CellEdit, ColumnInfo, RowKey, RowsRequest, SortKey, TableChanges, TableStructure } from './protocol'
import { ident, isPg, literal, qualified } from './sqltext'
import type { DbType } from './ddev'

const isDefault = (v: CellEdit): v is { default: true } => typeof v === 'object' && v !== null

/** Columns that identify one row: the primary key, else a unique index without NULLs or predicate. */
export function keyColumnsOf(s: TableStructure): string[] {
  if (s.kind !== 'table' && s.kind !== 'foreign') return []
  const pk = s.indexes.find((i) => i.primary)?.columns ?? s.columns.filter((c) => c.pk).map((c) => c.name)
  if (pk.length) return pk
  const notNull = new Set(s.columns.filter((c) => !c.nullable).map((c) => c.name))
  return s.indexes.find((i) => i.unique && !i.where && i.columns.length && i.columns.every((c) => notNull.has(c)))?.columns ?? []
}

/** Text for LIKE that matches literally. "|" escapes, because a backslash means different things per server. */
const likeText = (s: string) => `%${s.replace(/[|%_]/g, '|$&')}%`

/** How a value goes into SQL: MySQL shows bytes as 0x… and bits as a number, which are not what a plain string would store. */
function typed(type: DbType, columns: ColumnInfo[]): (column: string, v: string, put: (v: Cell) => string) => string {
  const kinds = new Map(columns.map((c) => [c.name, c.type.toLowerCase()]))
  return (column, v, put) => {
    const t = kinds.get(column) ?? ''
    if (!isPg(type)) {
      if (/blob|binary/.test(t) && /^0x([0-9a-f]{2})*$/i.test(v)) return `UNHEX(${put(v.slice(2))})`
      if (/^bit\b/.test(t) && /^\d+$/.test(v)) return `CAST(${put(v)} AS UNSIGNED)`
    }
    return put(v)
  }
}

type Filter = Pick<RowsRequest, 'where' | 'search'>

function whereSql(type: DbType, columns: ColumnInfo[], f: Filter, p: Params): string {
  const parts: string[] = []
  // On lines of its own: a trailing "-- comment" must not swallow the closing bracket
  if (f.where?.trim()) parts.push(`(\n${f.where.trim().replace(/^where\b/i, '').replace(/;\s*$/, '')}\n)`)
  const text = f.search?.trim()
  if (text) {
    parts.push('(' + columns.map((c) => (isPg(type)
      ? `${ident(type, c.name)}::text ILIKE ${p.add(likeText(text))} ESCAPE '|'`
      // Written out: a "?" in the person's own condition would take a placeholder's value
      : `CAST(${ident(type, c.name)} AS CHAR) LIKE ${literal(type, likeText(text))} ESCAPE '|'`)).join(' OR ') + ')')
  }
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}

function orderSql(type: DbType, keys: string[], orderBy: SortKey[] | undefined, orderText: string | undefined): string {
  const raw = orderText?.trim().replace(/^order\s+by\b/i, '').replace(/;\s*$/, '').trim()
  if (raw) return ` ORDER BY ${raw}\n`
  const list = (orderBy ?? []).map((o) => `${ident(type, o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`)
  // The key breaks ties, so a row never shows on two pages
  for (const k of keys) if (!orderBy?.some((o) => o.column === k)) list.push(ident(type, k))
  return list.length ? ` ORDER BY ${list.join(', ')}` : ''
}

export async function readRows(db: Db, s: TableStructure, r: Omit<RowsRequest, 'conn'>): Promise<{ rows: Cell[][]; total: number | null; sql: string; keyColumns: string[] }> {
  const t = db.type
  const keyColumns = keyColumnsOf(s)
  const limit = Math.min(Math.max(1, Math.trunc(r.limit)), 10000)
  const offset = Math.max(0, Math.trunc(r.offset))
  const p = new Params(t)
  const from = qualified(t, r.schema, r.table)
  const where = whereSql(t, s.columns, r, p)
  const order = orderSql(t, keyColumns, r.orderBy, r.orderText)
  const cols = s.columns.map((c) => ident(t, c.name)).join(', ')
  const sql = `SELECT ${cols} FROM ${from}${where}${order} LIMIT ${limit} OFFSET ${offset}`
  const [data, total] = await Promise.all([
    // READ ONLY even where writing is allowed: the filter is free text, and reading must never change data
    db.read((q) => q.query(sql, p.values)),
    r.count ? countRows(db, s, r) : Promise.resolve(null)
  ])
  const shown = `SELECT * FROM ${from}${whereForPerson(t, s.columns, r)}${order.trimEnd()}`
  return { rows: data.rows, total, sql: shown, keyColumns }
}

/** The same condition without placeholders, for "open in console". */
function whereForPerson(type: DbType, columns: ColumnInfo[], f: Filter): string {
  const p = new Params(type)
  let sql = whereSql(type, columns, { where: undefined, search: f.search }, p)
  if (isPg(type)) sql = sql.replace(/\$(\d+)/g, (_, n: string) => literal(type, p.values[Number(n) - 1]))
  const own = f.where?.trim().replace(/^where\b/i, '').replace(/;\s*$/, '').trim()
  return own ? ` WHERE ${sql ? `(${own}) AND ${sql.slice(7)}` : own}` : sql
}

export async function countRows(db: Db, s: TableStructure, r: Filter & { schema: string; table: string }): Promise<number> {
  const p = new Params(db.type)
  const c = await db.read((q) => q.query(`SELECT count(*) FROM ${qualified(db.type, r.schema, r.table)}${whereSql(db.type, s.columns, r, p)}`, p.values))
  return Number(c.rows[0][0])
}

const keyWhere = (type: DbType, columns: ColumnInfo[], key: RowKey, value: (v: Cell) => string): string => {
  const as = typed(type, columns)
  const names = Object.keys(key)
  if (!names.length) throw new Error('This row has no primary key or unique index, so it cannot be changed safely')
  return names.map((k) => (key[k] === null ? `${ident(type, k)} IS NULL` : `${ident(type, k)} = ${as(k, key[k] as string, value)}`)).join(' AND ')
}

export async function readCell(q: Queryable, type: DbType, columns: ColumnInfo[], schema: string, table: string, column: string, key: RowKey): Promise<Cell> {
  const p = new Params(type)
  const r = await q.query(`SELECT ${ident(type, column)} FROM ${qualified(type, schema, table)} WHERE ${keyWhere(type, columns, key, (v) => p.add(v))}`, p.values)
  if (r.rows.length !== 1) throw new Error('The row no longer exists; reload the data')
  return r.rows[0][0]
}

/** The statements of a change set; `value` writes a value (placeholder to run it, literal to show it). */
function* statements(type: DbType, columns: ColumnInfo[], schema: string, table: string, ch: TableChanges, begin: () => (v: Cell) => string) {
  const t = qualified(type, schema, table)
  const as = typed(type, columns)
  const write = (c: string, v: CellEdit, value: (v: Cell) => string) => (isDefault(v) ? 'DEFAULT' : v === null ? 'NULL' : as(c, v, value))
  for (const d of ch.deletes) {
    const value = begin()
    yield { kind: 'DELETE' as const, key: d.key, sql: `DELETE FROM ${t} WHERE ${keyWhere(type, columns, d.key, value)}` }
  }
  for (const u of ch.updates) {
    const cols = Object.keys(u.set)
    if (!cols.length) continue
    const value = begin()
    const set = cols.map((c) => `${ident(type, c)} = ${write(c, u.set[c], value)}`).join(', ')
    yield { kind: 'UPDATE' as const, key: u.key, sql: `UPDATE ${t} SET ${set} WHERE ${keyWhere(type, columns, u.key, value)}` }
  }
  for (const ins of ch.inserts) {
    const cols = Object.keys(ins)
    const value = begin()
    yield {
      kind: 'INSERT' as const, key: {},
      sql: cols.length
        ? `INSERT INTO ${t} (${cols.map((c) => ident(type, c)).join(', ')}) VALUES (${cols.map((c) => write(c, ins[c], value)).join(', ')})`
        : isPg(type) ? `INSERT INTO ${t} DEFAULT VALUES` : `INSERT INTO ${t} () VALUES ()`
    }
  }
}

/** The SQL that Submit would run, with the values written out. */
export const previewChanges = (type: DbType, columns: ColumnInfo[], schema: string, table: string, ch: TableChanges): string[] =>
  [...statements(type, columns, schema, table, ch, () => (v) => literal(type, v))].map((s) => `${s.sql};`)

/** All changes or none. An UPDATE or DELETE must hit exactly one row. */
export async function applyChanges(db: Db, columns: ColumnInfo[], schema: string, table: string, ch: TableChanges): Promise<{ updated: number; deleted: number; inserted: number }> {
  if (db.readOnly) throw new Error('Read-only connection: changes are blocked')
  const n = { updated: 0, deleted: 0, inserted: 0 }
  await db.tx(async (q) => {
    let p = new Params(db.type)
    for (const s of statements(db.type, columns, schema, table, ch, () => { p = new Params(db.type); return (v) => p.add(v) })) {
      const r = await q.query(s.sql, p.values)
      if (s.kind !== 'INSERT' && r.rowCount !== 1) {
        const which = Object.entries(s.key).map(([k, v]) => `${k} = ${v}`).join(', ')
        throw new Error(r.rowCount === 0 ? `The row ${which} no longer exists (somebody changed or deleted it); reload the data` : `${s.kind} matched ${r.rowCount} rows instead of 1 (${which})`)
      }
      if (s.kind === 'UPDATE') n.updated++
      else if (s.kind === 'DELETE') n.deleted++
      else n.inserted++
    }
  })
  return n
}
