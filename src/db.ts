// Database access for PostgreSQL and MySQL/MariaDB. Every value travels as the database's own
// text representation (or null), so what the grid shows is exactly what an edit writes back.
import pg from 'pg'
import mysql from 'mysql2/promise'
import type { DbCredentials } from './ddev'

export type Cell = string | null
export type Column = { name: string; type: string; nullable: boolean; pk: boolean; hasDefault: boolean }
export type TableInfo = { schema: string; name: string; kind: 'table' | 'view'; estimatedRows: number }
export type StructureColumn = Column & { default: string | null; comment: string | null; extra: string | null }
export type IndexInfo = { name: string; columns: string[]; unique: boolean; primary: boolean; definition: string | null }
export type ForeignKey = {
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onUpdate: string | null
  onDelete: string | null
}
/** Foreign keys of other tables that point at this one. */
export type Reference = { name: string; schema: string; table: string; columns: string[]; refColumns: string[] }
export type TableStructure = {
  comment: string | null
  columns: StructureColumn[]
  indexes: IndexInfo[]
  foreignKeys: ForeignKey[]
  referencedBy: Reference[]
}
export type QueryResult =
  | { kind: 'rows'; columns: string[]; rows: Cell[][]; truncated: boolean; ms: number }
  | { kind: 'command'; command: string; rowCount: number; ms: number }

export type RowChange = {
  pk: Record<string, Cell>
  set?: Record<string, Cell>
}
export type TableChanges = {
  updates: RowChange[]
  deletes: RowChange[]
  inserts: Array<Record<string, Cell>>
}

export const MAX_SQL_ROWS = 500

export interface Driver {
  readonly type: DbCredentials['type']
  tables(): Promise<TableInfo[]>
  columns(schema: string, table: string): Promise<Column[]>
  rows(q: RowsQuery): Promise<{ rows: Cell[][]; total: number | null }>
  apply(schema: string, table: string, changes: TableChanges): Promise<{ updated: number; deleted: number; inserted: number }>
  run(sql: string): Promise<QueryResult>
  cell(schema: string, table: string, column: string, pk: Record<string, Cell>): Promise<Cell>
  structure(schema: string, table: string): Promise<TableStructure>
  /** Every table's columns, for SQL completion: "table" (or "schema.table" outside the default schema). */
  schemaMap(): Promise<Record<string, string[]>>
  close(): Promise<void>
}

export type RowsQuery = {
  schema: string
  table: string
  columns: Column[]
  where?: string
  search?: string
  orderBy?: { column: string; dir: 'asc' | 'desc' }
  limit: number
  offset: number
  countExact: boolean
}

// ---------- PostgreSQL ----------

const rawText = { getTypeParser: () => (value: string) => value }

class PostgresDriver implements Driver {
  readonly type = 'postgres' as const
  private pool: pg.Pool

  constructor(c: DbCredentials) {
    this.pool = new pg.Pool({
      host: c.host,
      port: c.port,
      user: c.user,
      password: c.password,
      database: c.database,
      max: 3,
      idleTimeoutMillis: 60000,
      connectionTimeoutMillis: 5000,
      types: rawText as unknown as pg.CustomTypesConfig,
      // Read-only profiles: every transaction of the session refuses writes
      ...(c.readOnly ? { options: '-c default_transaction_read_only=on' } : {}),
      ...(c.ssl && c.ssl !== 'off' ? { ssl: { rejectUnauthorized: c.ssl === 'verify' } } : {})
    })
  }

  private q(name: string): string {
    return '"' + name.replace(/"/g, '""') + '"'
  }

  private fq(schema: string, table: string): string {
    return `${this.q(schema)}.${this.q(table)}`
  }

  async tables(): Promise<TableInfo[]> {
    const r = await this.pool.query(`
      SELECT n.nspname AS schema, c.relname AS name,
             CASE WHEN c.relkind IN ('v','m') THEN 'view' ELSE 'table' END AS kind,
             GREATEST(c.reltuples, 0)::bigint AS rows
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p','v','m')
        AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname`)
    return r.rows.map((x) => ({ schema: x.schema, name: x.name, kind: x.kind, estimatedRows: Number(x.rows) }))
  }

  async columns(schema: string, table: string): Promise<Column[]> {
    const r = await this.pool.query(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
              COALESCE(a.attnum = ANY(i.indkey), false) AS pk, a.atthasdef OR a.attidentity <> '' AS has_default
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [schema, table]
    )
    return r.rows.map((x) => ({
      name: x.name,
      type: x.type,
      nullable: x.nullable === 't' || x.nullable === true,
      pk: x.pk === 't' || x.pk === true,
      hasDefault: x.has_default === 't' || x.has_default === true
    }))
  }

  async rows(q: RowsQuery): Promise<{ rows: Cell[][]; total: number | null }> {
    const params: string[] = []
    const where: string[] = []
    if (q.where?.trim()) where.push(`(${q.where})`)
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`)
      where.push('(' + q.columns.map((c) => `${this.q(c.name)}::text ILIKE $${params.length}`).join(' OR ') + ')')
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const order = q.orderBy
      ? ` ORDER BY ${this.q(q.orderBy.column)} ${q.orderBy.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`
      : q.columns.some((c) => c.pk)
        ? ` ORDER BY ${q.columns.filter((c) => c.pk).map((c) => this.q(c.name)).join(', ')}`
        : ''
    const from = this.fq(q.schema, q.table)
    const client = await this.pool.connect()
    try {
      await client.query("SET statement_timeout = '30s'")
      const data = await client.query({
        text: `SELECT ${q.columns.map((c) => this.q(c.name)).join(', ')} FROM ${from}${whereSql}${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
        values: params,
        rowMode: 'array'
      })
      let total: number | null = null
      if (q.countExact) {
        const cnt = await client.query({ text: `SELECT count(*) FROM ${from}${whereSql}`, values: params })
        total = Number(cnt.rows[0].count)
      }
      return { rows: data.rows as Cell[][], total }
    } finally {
      await client.query('RESET statement_timeout').catch(() => undefined)
      client.release()
    }
  }

  async apply(schema: string, table: string, ch: TableChanges) {
    const client = await this.pool.connect()
    const from = this.fq(schema, table)
    let updated = 0
    let deleted = 0
    let inserted = 0
    const pkWhere = (pk: Record<string, Cell>, start: number) => {
      const keys = Object.keys(pk)
      if (!keys.length) throw new Error('Row has no primary key; refusing to change it')
      return {
        sql: keys.map((k, i) => (pk[k] === null ? `${this.q(k)} IS NULL` : `${this.q(k)} = $${start + i}`)).join(' AND '),
        values: keys.filter((k) => pk[k] !== null).map((k) => pk[k] as string)
      }
    }
    try {
      await client.query('BEGIN')
      for (const u of ch.updates) {
        const cols = Object.keys(u.set ?? {})
        if (!cols.length) continue
        const values = cols.map((c) => (u.set as Record<string, Cell>)[c])
        const w = pkWhere(u.pk, values.length + 1)
        const r = await client.query(
          `UPDATE ${from} SET ${cols.map((c, i) => `${this.q(c)} = $${i + 1}`).join(', ')} WHERE ${w.sql}`,
          [...values, ...w.values]
        )
        if (r.rowCount !== 1) throw new Error(`UPDATE matched ${r.rowCount} rows instead of 1 (${JSON.stringify(u.pk)})`)
        updated++
      }
      for (const d of ch.deletes) {
        const w = pkWhere(d.pk, 1)
        const r = await client.query(`DELETE FROM ${from} WHERE ${w.sql}`, w.values)
        if (r.rowCount !== 1) throw new Error(`DELETE matched ${r.rowCount} rows instead of 1 (${JSON.stringify(d.pk)})`)
        deleted++
      }
      for (const ins of ch.inserts) {
        const cols = Object.keys(ins)
        const sql = cols.length
          ? `INSERT INTO ${from} (${cols.map((c) => this.q(c)).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`
          : `INSERT INTO ${from} DEFAULT VALUES`
        await client.query(sql, cols.map((c) => ins[c]))
        inserted++
      }
      await client.query('COMMIT')
      return { updated, deleted, inserted }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw e
    } finally {
      client.release()
    }
  }

  async run(sql: string): Promise<QueryResult> {
    const started = Date.now()
    const r = (await this.pool.query({ text: sql, rowMode: 'array' })) as pg.QueryResult | pg.QueryResult[]
    const last = Array.isArray(r) ? r[r.length - 1] : r
    const ms = Date.now() - started
    if (last.fields && last.fields.length) {
      const rows = last.rows as unknown as Cell[][]
      return { kind: 'rows', columns: last.fields.map((f) => f.name), rows: rows.slice(0, MAX_SQL_ROWS), truncated: rows.length > MAX_SQL_ROWS, ms }
    }
    return { kind: 'command', command: last.command ?? 'OK', rowCount: last.rowCount ?? 0, ms }
  }

  async cell(schema: string, table: string, column: string, pk: Record<string, Cell>): Promise<Cell> {
    const keys = Object.keys(pk)
    const values = keys.filter((k) => pk[k] !== null).map((k) => pk[k] as string)
    let n = 0
    const where = keys.map((k) => (pk[k] === null ? `${this.q(k)} IS NULL` : `${this.q(k)} = $${++n}`)).join(' AND ')
    const r = await this.pool.query({ text: `SELECT ${this.q(column)} FROM ${this.fq(schema, table)} WHERE ${where}`, values, rowMode: 'array' })
    if (r.rows.length !== 1) throw new Error(`Row not found (${JSON.stringify(pk)})`)
    return (r.rows[0] as Cell[])[0]
  }

  async schemaMap(): Promise<Record<string, string[]>> {
    const r = await this.pool.query(
      `SELECT table_schema AS s, table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg_toast%'
       ORDER BY table_schema, table_name, ordinal_position`)
    const map: Record<string, string[]> = {}
    for (const x of r.rows) (map[x.s === 'public' ? x.t : `${x.s}.${x.t}`] ??= []).push(x.c)
    return map
  }

  async structure(schema: string, table: string): Promise<TableStructure> {
    const rel = `${this.q(schema)}.${this.q(table)}`
    const bool = (v: unknown) => v === true || v === 't'
    const [meta, cols, idx, fks, refs] = await Promise.all([
      this.pool.query(`SELECT obj_description($1::regclass, 'pg_class') AS comment`, [rel]),
      this.pool.query(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
                COALESCE(a.attnum = ANY(pk.indkey), false) AS pk, a.atthasdef OR a.attidentity <> '' AS has_default,
                pg_get_expr(d.adbin, d.adrelid) AS def, col_description(a.attrelid, a.attnum) AS comment,
                CASE a.attidentity WHEN 'a' THEN 'identity always' WHEN 'd' THEN 'identity by default' ELSE NULLIF(a.attgenerated, '') END AS extra
         FROM pg_attribute a
         LEFT JOIN pg_index pk ON pk.indrelid = a.attrelid AND pk.indisprimary
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attnum`, [rel]),
      this.pool.query(
        `SELECT ic.relname AS name, ix.indisunique AS uniq, ix.indisprimary AS prim, pg_get_indexdef(ix.indexrelid) AS def,
                ARRAY(SELECT COALESCE(a.attname, '(expression)') FROM unnest(ix.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                      LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
                      WHERE k.ord <= ix.indnkeyatts ORDER BY k.ord) AS cols
         FROM pg_index ix JOIN pg_class ic ON ic.oid = ix.indexrelid
         WHERE ix.indrelid = $1::regclass
         ORDER BY ix.indisprimary DESC, ic.relname`, [rel]),
      this.pool.query(
        `SELECT c.conname AS name, rn.nspname AS ref_schema, rc.relname AS ref_table,
                ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.ord) AS cols,
                ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.ord) AS ref_cols,
                c.confupdtype AS upd, c.confdeltype AS del
         FROM pg_constraint c JOIN pg_class rc ON rc.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
         WHERE c.contype = 'f' AND c.conrelid = $1::regclass
         ORDER BY c.conname`, [rel]),
      this.pool.query(
        `SELECT c.conname AS name, sn.nspname AS schema, sc.relname AS table,
                ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.ord) AS cols,
                ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.ord) AS ref_cols
         FROM pg_constraint c JOIN pg_class sc ON sc.oid = c.conrelid JOIN pg_namespace sn ON sn.oid = sc.relnamespace
         WHERE c.contype = 'f' AND c.confrelid = $1::regclass
         ORDER BY sc.relname, c.conname`, [rel])
    ])
    // Arrays arrive as Postgres text ("{a,b}") because every type is read raw
    const arr = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String) : String(v ?? '{}').replace(/^\{|\}$/g, '').split(',').filter(Boolean).map((s) => s.replace(/^"|"$/g, ''))
    const action: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
    return {
      comment: meta.rows[0]?.comment ?? null,
      columns: cols.rows.map((x) => ({
        name: x.name, type: x.type, nullable: bool(x.nullable), pk: bool(x.pk), hasDefault: bool(x.has_default),
        default: x.def ?? null, comment: x.comment ?? null, extra: x.extra ?? null
      })),
      indexes: idx.rows.map((x) => ({ name: x.name, columns: arr(x.cols), unique: bool(x.uniq), primary: bool(x.prim), definition: x.def ?? null })),
      foreignKeys: fks.rows.map((x) => ({
        name: x.name, columns: arr(x.cols), refSchema: x.ref_schema, refTable: x.ref_table, refColumns: arr(x.ref_cols),
        onUpdate: action[x.upd] ?? null, onDelete: action[x.del] ?? null
      })),
      referencedBy: refs.rows.map((x) => ({ name: x.name, schema: x.schema, table: x.table, columns: arr(x.cols), refColumns: arr(x.ref_cols) }))
    }
  }

  close() {
    return this.pool.end()
  }
}

// ---------- MySQL / MariaDB ----------

class MysqlDriver implements Driver {
  readonly type: DbCredentials['type']
  private pool: mysql.Pool
  private database: string

  constructor(c: DbCredentials) {
    this.type = c.type
    this.database = c.database
    this.pool = mysql.createPool({
      host: c.host,
      port: c.port,
      user: c.user,
      password: c.password,
      database: c.database,
      connectionLimit: 3,
      connectTimeout: 5000,
      ...(c.ssl && c.ssl !== 'off' ? { ssl: { rejectUnauthorized: c.ssl === 'verify' } } : {}),
      multipleStatements: true,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      // Keep the server's text form; binary columns become hex so they stay readable
      typeCast: (field, next) => {
        if (field.type === 'BLOB' || field.type === 'STRING' || field.type === 'VAR_STRING') {
          // mysql2 does not expose the charset here: text survives a UTF-8 round trip, binary does not
          const b = field.buffer()
          if (b === null) return null
          const s = b.toString('utf8')
          return Buffer.from(s, 'utf8').equals(b) ? s : '0x' + b.toString('hex')
        }
        if (field.type === 'JSON') return field.string('utf8')
        const s = field.string()
        return s === undefined ? next() : s
      }
    })
    if (c.readOnly) {
      // Read-only profiles: the session refuses writes
      ;(this.pool as unknown as { pool: { on(e: string, f: (conn: { query(sql: string): void }) => void): void } }).pool
        .on('connection', (conn) => conn.query('SET SESSION TRANSACTION READ ONLY'))
    }
  }

  private q(name: string): string {
    return '`' + name.replace(/`/g, '``') + '`'
  }

  private fq(_schema: string, table: string): string {
    return this.q(table)
  }

  async tables(): Promise<TableInfo[]> {
    const [rows] = await this.pool.query(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, COALESCE(TABLE_ROWS, 0) AS rows_est
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [this.database]
    )
    return (rows as Array<Record<string, string>>).map((x) => ({
      schema: this.database,
      name: x.name,
      kind: x.type === 'VIEW' ? 'view' : 'table',
      estimatedRows: Number(x.rows_est)
    }))
  }

  async columns(_schema: string, table: string): Promise<Column[]> {
    const [rows] = await this.pool.query(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS ckey,
              COLUMN_DEFAULT AS def, EXTRA AS extra
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [this.database, table]
    )
    return (rows as Array<Record<string, string | null>>).map((x) => ({
      name: String(x.name),
      type: String(x.type),
      nullable: x.nullable === 'YES',
      pk: x.ckey === 'PRI',
      hasDefault: x.def !== null || String(x.extra ?? '').includes('auto_increment')
    }))
  }

  async rows(q: RowsQuery): Promise<{ rows: Cell[][]; total: number | null }> {
    const params: string[] = []
    const where: string[] = []
    if (q.where?.trim()) where.push(`(${q.where})`)
    if (q.search?.trim()) {
      where.push('(' + q.columns.map((c) => { params.push(`%${q.search!.trim()}%`); return `CAST(${this.q(c.name)} AS CHAR) LIKE ?` }).join(' OR ') + ')')
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const pks = q.columns.filter((c) => c.pk)
    const order = q.orderBy
      ? ` ORDER BY ${this.q(q.orderBy.column)} ${q.orderBy.dir === 'desc' ? 'DESC' : 'ASC'}`
      : pks.length ? ` ORDER BY ${pks.map((c) => this.q(c.name)).join(', ')}` : ''
    const from = this.fq(q.schema, q.table)
    const [data] = await this.pool.query({
      sql: `SELECT ${q.columns.map((c) => this.q(c.name)).join(', ')} FROM ${from}${whereSql}${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      values: params,
      rowsAsArray: true
    })
    let total: number | null = null
    if (q.countExact) {
      const [cnt] = await this.pool.query(`SELECT COUNT(*) AS c FROM ${from}${whereSql}`, params)
      total = Number((cnt as Array<{ c: string }>)[0].c)
    }
    return { rows: data as Cell[][], total }
  }

  async apply(schema: string, table: string, ch: TableChanges) {
    const conn = await this.pool.getConnection()
    const from = this.fq(schema, table)
    let updated = 0
    let deleted = 0
    let inserted = 0
    const pkWhere = (pk: Record<string, Cell>) => {
      const keys = Object.keys(pk)
      if (!keys.length) throw new Error('Row has no primary key; refusing to change it')
      return {
        sql: keys.map((k) => (pk[k] === null ? `${this.q(k)} IS NULL` : `${this.q(k)} = ?`)).join(' AND '),
        values: keys.filter((k) => pk[k] !== null).map((k) => pk[k] as string)
      }
    }
    try {
      await conn.beginTransaction()
      for (const u of ch.updates) {
        const cols = Object.keys(u.set ?? {})
        if (!cols.length) continue
        const w = pkWhere(u.pk)
        const [r] = await conn.query(
          `UPDATE ${from} SET ${cols.map((c) => `${this.q(c)} = ?`).join(', ')} WHERE ${w.sql}`,
          [...cols.map((c) => (u.set as Record<string, Cell>)[c]), ...w.values]
        )
        const matched = (r as mysql.ResultSetHeader).affectedRows
        if (matched !== 1) throw new Error(`UPDATE matched ${matched} rows instead of 1 (${JSON.stringify(u.pk)})`)
        updated++
      }
      for (const d of ch.deletes) {
        const w = pkWhere(d.pk)
        const [r] = await conn.query(`DELETE FROM ${from} WHERE ${w.sql}`, w.values)
        const matched = (r as mysql.ResultSetHeader).affectedRows
        if (matched !== 1) throw new Error(`DELETE matched ${matched} rows instead of 1 (${JSON.stringify(d.pk)})`)
        deleted++
      }
      for (const ins of ch.inserts) {
        const cols = Object.keys(ins)
        const sql = cols.length
          ? `INSERT INTO ${from} (${cols.map((c) => this.q(c)).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
          : `INSERT INTO ${from} () VALUES ()`
        await conn.query(sql, cols.map((c) => ins[c]))
        inserted++
      }
      await conn.commit()
      return { updated, deleted, inserted }
    } catch (e) {
      await conn.rollback().catch(() => undefined)
      throw e
    } finally {
      conn.release()
    }
  }

  async run(sql: string): Promise<QueryResult> {
    const started = Date.now()
    const [result, fields] = await this.pool.query({ sql, rowsAsArray: true })
    const ms = Date.now() - started
    // With multipleStatements the last statement's result wins, as in the Postgres driver
    let res: unknown = result
    let fl: unknown = fields
    if (Array.isArray(fields) && Array.isArray(fields[0])) {
      res = (result as unknown[])[(result as unknown[]).length - 1]
      fl = (fields as unknown[])[(fields as unknown[]).length - 1]
    }
    if (Array.isArray(fl) && fl.length && Array.isArray(res)) {
      const rows = res as Cell[][]
      return {
        kind: 'rows',
        columns: (fl as Array<{ name: string }>).map((f) => f.name),
        rows: rows.slice(0, MAX_SQL_ROWS),
        truncated: rows.length > MAX_SQL_ROWS,
        ms
      }
    }
    const header = res as mysql.ResultSetHeader
    return { kind: 'command', command: 'OK', rowCount: header?.affectedRows ?? 0, ms }
  }

  async cell(_schema: string, table: string, column: string, pk: Record<string, Cell>): Promise<Cell> {
    const keys = Object.keys(pk)
    const values = keys.filter((k) => pk[k] !== null).map((k) => pk[k] as string)
    const where = keys.map((k) => (pk[k] === null ? `${this.q(k)} IS NULL` : `${this.q(k)} = ?`)).join(' AND ')
    const [rows] = await this.pool.query({ sql: `SELECT ${this.q(column)} FROM ${this.q(table)} WHERE ${where}`, values, rowsAsArray: true })
    const list = rows as Cell[][]
    if (list.length !== 1) throw new Error(`Row not found (${JSON.stringify(pk)})`)
    return list[0][0]
  }

  async schemaMap(): Promise<Record<string, string[]>> {
    const [rows] = await this.pool.query(
      'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION',
      [this.database])
    const map: Record<string, string[]> = {}
    for (const x of rows as Array<{ t: string; c: string }>) (map[x.t] ??= []).push(x.c)
    return map
  }

  async structure(_schema: string, table: string): Promise<TableStructure> {
    const db = this.database
    type R = Record<string, string | number | null>
    const q = async (sql: string, params: unknown[]) => (await this.pool.query(sql, params))[0] as R[]
    const [meta, cols, stats, fks, refs] = await Promise.all([
      q('SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, table]),
      q(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS ckey,
                COLUMN_DEFAULT AS def, COLUMN_COMMENT AS comment, EXTRA AS extra
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [db, table]),
      q(`SELECT INDEX_NAME AS name, NON_UNIQUE AS nonu, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, EXPRESSION AS expr
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
      [db, table]).catch(() =>
        // MariaDB and MySQL 5.7 have no EXPRESSION column
        q(`SELECT INDEX_NAME AS name, NON_UNIQUE AS nonu, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, NULL AS expr
           FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`, [db, table])),
      q(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS rs, k.REFERENCED_TABLE_NAME AS rt,
                k.REFERENCED_COLUMN_NAME AS rc, r.UPDATE_RULE AS upd, r.DELETE_RULE AS del
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
         WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, [db, table]),
      q(`SELECT CONSTRAINT_NAME AS name, TABLE_SCHEMA AS s, TABLE_NAME AS t, COLUMN_NAME AS col, REFERENCED_COLUMN_NAME AS rc
         FROM information_schema.KEY_COLUMN_USAGE
         WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?
         ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`, [db, table])
    ])
    const group = <T>(rows: R[], key: (r: R) => string, make: (first: R) => T, add: (t: T, r: R) => void): T[] => {
      const map = new Map<string, T>()
      for (const r of rows) {
        const k = key(r)
        if (!map.has(k)) map.set(k, make(r))
        add(map.get(k) as T, r)
      }
      return [...map.values()]
    }
    const s = (v: unknown) => (v === null || v === undefined ? null : String(v))
    return {
      comment: s(meta[0]?.c) || null,
      columns: cols.map((x) => ({
        name: String(x.name), type: String(x.type), nullable: x.nullable === 'YES', pk: x.ckey === 'PRI',
        hasDefault: x.def !== null || String(x.extra ?? '').includes('auto_increment'),
        default: s(x.def), comment: s(x.comment) || null, extra: s(x.extra) || null
      })),
      indexes: group(stats, (r) => String(r.name),
        (r) => ({ name: String(r.name), columns: [] as string[], unique: Number(r.nonu) === 0, primary: r.name === 'PRIMARY', definition: null }),
        (t, r) => { t.columns.push(r.col === null ? `(${s(r.expr) ?? 'expression'})` : String(r.col)) }),
      foreignKeys: group(fks, (r) => String(r.name),
        (r) => ({ name: String(r.name), columns: [] as string[], refSchema: String(r.rs), refTable: String(r.rt), refColumns: [] as string[], onUpdate: s(r.upd), onDelete: s(r.del) }),
        (t, r) => { t.columns.push(String(r.col)); t.refColumns.push(String(r.rc)) }),
      referencedBy: group(refs, (r) => `${r.t}\u0000${r.name}`,
        (r) => ({ name: String(r.name), schema: String(r.s), table: String(r.t), columns: [] as string[], refColumns: [] as string[] }),
        (t, r) => { t.columns.push(String(r.col)); t.refColumns.push(String(r.rc)) })
    }
  }

  close() {
    return this.pool.end()
  }
}

export function createDriver(c: DbCredentials): Driver {
  return c.type === 'postgres' ? new PostgresDriver(c) : new MysqlDriver(c)
}
