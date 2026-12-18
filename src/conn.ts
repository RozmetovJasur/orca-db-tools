// Connections. One small interface over both drivers: every value arrives as the database's own text
// (or null), so what the grid shows is exactly what an edit writes back.
import pg from 'pg'
import Cursor from 'pg-cursor'
import mysql from 'mysql2/promise'
import type { DbCredentials, DbType } from './ddev'
import type { Cell, Field } from './protocol'

export type Result = { fields: Field[]; rows: Cell[][]; command: string; rowCount: number | null; truncated: boolean; notices: string[]; /** MySQL: the server's status flags, when its answer carried them. */ status?: number }

export interface Queryable {
  /** One statement. Placeholders are $1… for PostgreSQL and ? for MySQL. */
  query(sql: string, params?: Cell[], opts?: { maxRows?: number }): Promise<Result>
}
export interface Session extends Queryable {
  /** A control statement of the plugin itself (SET, USE, SAVEPOINT): never the person's text. */
  exec(sql: string): Promise<Result>
  /** Opens a transaction; always a READ ONLY one on a read-only connection. */
  begin(opts?: { readOnly?: boolean; snapshot?: boolean }): Promise<void>
  end(action: 'commit' | 'rollback'): Promise<Result>
  /** Whether a transaction is open, as the server says it, not as the statements suggest. */
  inTransaction(): Promise<boolean>
  /** Rows in batches of `size`, without holding them all in memory. Leaving the loop early stops the query. */
  stream(sql: string, params: Cell[], size: number): AsyncGenerator<{ fields: Field[]; rows: Cell[][] }>
  /** Server-side id, for cancel and the sessions list. */
  readonly pid: string
  /** Asks the server to stop the running statement. */
  cancel(): Promise<void>
  /** Closes the connection; an open transaction is rolled back by the server. */
  close(): Promise<void>
  readonly closed: boolean
}
/**
 * On a read-only connection every statement runs in a READ ONLY transaction of its own that is rolled
 * back: a setting a statement managed to switch off ("default_transaction_read_only") is back for the next.
 */
export interface Db extends Queryable {
  readonly type: DbType
  readonly database: string
  readonly readOnly: boolean
  /** A connection of its own, for a console or a job. */
  session(): Promise<Session>
  /** Runs `fn` in one transaction: commits, or rolls back when it throws. Read-only connections get a read-only one. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>
  /** Reads in a READ ONLY transaction that is rolled back, on any connection: for statements built around text from elsewhere. */
  read<T>(fn: (q: Queryable) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/** Rows as objects keyed by column name. */
export async function objects(q: Queryable, sql: string, params: Cell[] = []): Promise<Array<Record<string, Cell>>> {
  const r = await q.query(sql, params)
  return r.rows.map((row) => Object.fromEntries(r.fields.map((f, i) => [f.name, row[i]])))
}

/** Where an SSH tunnel listens: the name PostgreSQL's client library expects in a socket folder. */
export const socketFile = (dir: string, port: number): string => `${dir}/.s.PGSQL.${port}`

const ROWS_STATEMENT = /^[\s(]*(select|with|table|values|show|explain)\b/i

// ---------- PostgreSQL ----------

const rawText = { getTypeParser: () => (value: string) => value } as unknown as pg.CustomTypesConfig

// Common type names by OID; others are looked up once per server
const PG_TYPES: Record<number, string> = {
  16: 'bool', 17: 'bytea', 18: 'char', 19: 'name', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 26: 'oid', 114: 'json', 142: 'xml',
  600: 'point', 700: 'float4', 701: 'float8', 790: 'money', 869: 'inet', 650: 'cidr', 1042: 'bpchar', 1043: 'varchar', 1082: 'date',
  1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1186: 'interval', 1266: 'timetz', 1560: 'bit', 1700: 'numeric', 2950: 'uuid',
  3802: 'jsonb', 1007: 'int4[]', 1009: 'text[]', 1015: 'varchar[]', 1016: 'int8[]'
}

/** Closing waits for the server's answer, which a connection that has just died never gives. */
function closeCursor(cursor: { close(): Promise<void> }, client: pg.ClientBase): Promise<void> {
  const socket = (client as unknown as { connection: { stream: { destroyed: boolean; once(e: string, f: () => void): void; off(e: string, f: () => void): void } } }).connection.stream
  if (socket.destroyed) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const gone = () => resolve()
    socket.once('close', gone)
    cursor.close().then(resolve, reject).finally(() => socket.off('close', gone))
  })
}

class PostgresDb implements Db {
  readonly type = 'postgres' as const
  readonly database: string
  readonly readOnly: boolean
  private pool: pg.Pool
  private config: pg.ClientConfig
  private types = new Map<number, string>(Object.entries(PG_TYPES).map(([k, v]) => [Number(k), v]))

  constructor(c: DbCredentials) {
    this.database = c.database
    this.readOnly = Boolean(c.readOnly)
    this.config = {
      host: c.socketDir ?? c.host, port: c.port, user: c.user, password: c.password, database: c.database,
      connectionTimeoutMillis: 8000, keepAlive: true, types: rawText, application_name: 'DB Tools',
      // Read-only profiles: every transaction of the session refuses writes
      ...(c.readOnly ? { options: '-c default_transaction_read_only=on' } : {}),
      ...(c.ssl && c.ssl !== 'off' ? { ssl: { rejectUnauthorized: c.ssl === 'verify' } } : {})
    }
    this.pool = new pg.Pool({ ...this.config, max: 4, idleTimeoutMillis: 60000 })
    // A connection lost while idle must not end the worker
    this.pool.on('error', () => undefined)
  }

  private async fields(client: pg.ClientBase, fields: pg.FieldDef[]): Promise<Field[]> {
    const unknown = [...new Set(fields.map((f) => f.dataTypeID).filter((id) => !this.types.has(id)))]
    if (unknown.length) {
      // Inside a failed transaction this lookup fails too; the number is then good enough
      await client.query({ text: `SELECT oid, format_type(oid, NULL) AS name FROM pg_type WHERE oid IN (${unknown.join(',')})` })
        .then((r) => { for (const x of r.rows as Array<{ oid: string; name: string }>) this.types.set(Number(x.oid), x.name) })
        .catch(() => undefined)
    }
    return fields.map((f) => ({ name: f.name, type: this.types.get(f.dataTypeID) ?? String(f.dataTypeID) }))
  }

  async run(client: pg.ClientBase, sql: string, params: Cell[] = [], maxRows?: number): Promise<Result> {
    const notices: string[] = []
    const onNotice = (n: { severity?: string; message?: string }) => { if (notices.length < 200) notices.push(`${n.severity ?? 'NOTICE'}: ${n.message ?? ''}`) }
    client.on('notice', onNotice)
    try {
      if (maxRows !== undefined && ROWS_STATEMENT.test(sql)) {
        // A cursor stops after maxRows instead of loading the whole table into memory
        const cursor = client.query(new Cursor<Cell[]>(sql, params, { rowMode: 'array', types: rawText } as never))
        try {
          const rows = await cursor.read(maxRows + 1)
          const raw = (cursor as unknown as { _result: pg.QueryResult })._result
          const truncated = rows.length > maxRows
          await closeCursor(cursor, client)
          return { fields: await this.fields(client, raw.fields ?? []), rows: truncated ? rows.slice(0, maxRows) : rows, command: raw.command ?? 'SELECT', rowCount: raw.fields?.length ? rows.length : raw.rowCount, truncated, notices }
        } catch (e) {
          await closeCursor(cursor, client).catch(() => undefined)
          throw e
        }
      }
      // "extended" takes exactly one statement: nothing can be smuggled in behind a semicolon
      const r = await client.query({ text: sql, values: params, rowMode: 'array', queryMode: 'extended' } as pg.QueryArrayConfig)
      return { fields: await this.fields(client, r.fields ?? []), rows: r.rows as Cell[][], command: r.command ?? 'OK', rowCount: r.rowCount, truncated: false, notices }
    } finally {
      client.off('notice', onNotice)
    }
  }

  async query(sql: string, params: Cell[] = [], opts: { maxRows?: number } = {}): Promise<Result> {
    if (this.readOnly) return this.read((q) => q.query(sql, params, opts))
    const client = await this.pool.connect()
    try {
      return await this.run(client, sql, params, opts.maxRows)
    } finally {
      client.release()
    }
  }

  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.readOnly ? this.read(fn) : this.inTx('BEGIN', 'COMMIT', fn)
  }

  read<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.inTx('BEGIN READ ONLY', 'ROLLBACK', fn)
  }

  private async inTx<T>(begin: string, end: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let broken: Error | undefined
    try {
      await client.query(begin)
      const out = await fn({ query: (sql, params, opts) => this.run(client, sql, params, opts?.maxRows) })
      await client.query(end).catch((e) => { throw end === 'COMMIT' && lostConnection(e) ? new CommitUnknown(e) : e })
      return out
    } catch (e) {
      await client.query('ROLLBACK').catch((x: Error) => { broken = x })
      throw e
    } finally {
      client.release(broken)
    }
  }

  async session(): Promise<Session> {
    const client = new pg.Client(this.config)
    let closed = false
    client.on('error', () => { closed = true })
    client.on('end', () => { closed = true })
    await client.connect()
    const pid = String((client as unknown as { processID: number }).processID)
    // Every answer ends with the transaction state: I(dle), T(ransaction) or E (a failed transaction)
    let status = 'I'
    ;(client as unknown as { connection: { on(e: string, f: (m: { status?: string }) => void): void } }).connection.on('readyForQuery', (m) => { status = m.status ?? 'I' })
    const db = this
    return {
      inTransaction: async () => status !== 'I',
      async *stream(sql, params, size) {
        const cursor = client.query(new Cursor<Cell[]>(sql, params, { rowMode: 'array', types: rawText } as never))
        try {
          let fields: Field[] | null = null
          for (;;) {
            const rows = await cursor.read(size)
            // The cursor holds this connection, so names of unusual types are asked on another one
            if (!fields) {
              const other = await db.pool.connect()
              try { fields = await db.fields(other, (cursor as unknown as { _result: pg.QueryResult })._result.fields ?? []) } finally { other.release() }
            }
            yield { fields, rows }
            if (rows.length < size) return
          }
        } finally { await closeCursor(cursor, client).catch(() => undefined) }
      },
      pid,
      get closed() { return closed },
      ...sessionQueries(this.readOnly, 'BEGIN', (sql, params, maxRows) => this.run(client, sql, params, maxRows)),
      cancel: async () => {
        // A connection of its own: the pool may be closed while this session lives on in an open transaction
        const other = new pg.Client(this.config)
        other.on('error', () => undefined)
        await other.connect()
        try { await other.query('SELECT pg_cancel_backend($1::int)', [pid]) } finally { await other.end().catch(() => undefined) }
      },
      close: async () => { closed = true; await client.end().catch(() => undefined) }
    }
  }

  close(): Promise<void> {
    return this.pool.end()
  }
}

/** A COMMIT without an answer may or may not have happened: neither "saved" nor "not saved" is true. */
export class CommitUnknown extends Error {
  constructor(cause: unknown) {
    super(`The connection was lost while saving, so it is not known whether the changes were stored. Reload the data and check. (${cause instanceof Error ? cause.message : String(cause)})`)
  }
}
const lostConnection = (e: unknown) => /ECONNRESET|EPIPE|ETIMEDOUT|PROTOCOL_CONNECTION_LOST|57P0/.test(String((e as { code?: string })?.code)) || /terminated|closed/i.test((e as Error)?.message ?? '')

/** query, exec, begin and end of a session; the same rules for both servers. */
function sessionQueries(dbReadOnly: boolean, beginWord: string, run: (sql: string, params?: Cell[], maxRows?: number) => Promise<Result>): Pick<Session, 'query' | 'exec' | 'begin' | 'end'> {
  let open = false
  const pgStyle = beginWord === 'BEGIN'
  const begin: Session['begin'] = async ({ readOnly = dbReadOnly, snapshot = false } = {}) => {
    const ro = readOnly || dbReadOnly
    const modes = pgStyle ? [snapshot && 'ISOLATION LEVEL REPEATABLE READ', ro && 'READ ONLY'].filter(Boolean).join(' ') : [ro && 'READ ONLY', snapshot && 'WITH CONSISTENT SNAPSHOT'].filter(Boolean).join(', ')
    await run(`${beginWord} ${modes}`.trim())
    open = true
  }
  const end: Session['end'] = async (action) => {
    open = false
    return run(action === 'commit' ? 'COMMIT' : 'ROLLBACK')
  }
  return {
    begin, end,
    exec: (sql) => run(sql),
    query: async (sql, params, opts) => {
      if (!dbReadOnly || open) return run(sql, params, opts?.maxRows)
      await begin()
      try { return await run(sql, params, opts?.maxRows) } finally { await end('rollback').catch(() => undefined) }
    }
  }
}

// ---------- MySQL / MariaDB ----------

const MYSQL_TYPES: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double', 6: 'null', 7: 'timestamp', 8: 'bigint', 9: 'mediumint',
  10: 'date', 11: 'time', 12: 'datetime', 13: 'year', 15: 'varchar', 16: 'bit', 245: 'json', 246: 'decimal', 247: 'enum', 248: 'set',
  249: 'tinyblob', 250: 'mediumblob', 251: 'longblob', 252: 'blob', 253: 'varchar', 254: 'char', 255: 'geometry'
}

/** Starts a value that is not valid text; no text column can hold it after a UTF-8 round trip fails. */
const NOT_TEXT = '\u0000\u0000hex:'
/**
 * Binary values that are not text show as 0x…; so that this reads back one way only, bytes that happen
 * to spell "0x…" are shown in hex too.
 */
function showBytes(fields: RawField[], rows: Cell[][]): Cell[][] {
  const bytes = fields.map((f) => f.characterSet === 63 && [249, 250, 251, 252, 253, 254].includes(f.columnType ?? f.type ?? 0))
  for (const row of rows) row.forEach((v, i) => {
    if (v === null || typeof v !== 'string') return
    if (v.startsWith(NOT_TEXT)) row[i] = '0x' + v.slice(NOT_TEXT.length)
    else if (bytes[i] && /^0x/i.test(v)) row[i] = '0x' + Buffer.from(v, 'utf8').toString('hex')
  })
  return rows
}
const START_TRACKED = 1 | 0x2000
const AUTOCOMMIT = 2

type RawField = { name: string; columnType?: number; type?: number; characterSet?: number; flags?: number }

class MysqlDb implements Db {
  readonly type: DbType
  readonly database: string
  readonly readOnly: boolean
  private pool: mysql.Pool
  private config: mysql.ConnectionOptions

  constructor(c: DbCredentials) {
    this.type = c.type
    this.database = c.database
    this.readOnly = Boolean(c.readOnly)
    this.config = {
      ...(c.socketDir ? { socketPath: socketFile(c.socketDir, c.port) } : { host: c.host, port: c.port }), user: c.user, password: c.password, database: c.database || undefined, connectTimeout: 8000,
      ...(c.ssl && c.ssl !== 'off' ? { ssl: { rejectUnauthorized: c.ssl === 'verify' } } : {}),
      charset: 'utf8mb4_general_ci',
      // One statement per query: nothing can be smuggled in behind a semicolon
      multipleStatements: false,
      dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      // Keep the server's text form; binary values become hex so they stay readable
      typeCast: (field, next) => {
        if (field.type === 'BIT') {
          const b = field.buffer()
          return b === null ? null : BigInt('0x' + (b.toString('hex') || '0')).toString()
        }
        if (field.type === 'GEOMETRY') {
          const b = field.buffer()
          return b === null ? null : '0x' + b.toString('hex')
        }
        if (['BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'STRING', 'VAR_STRING'].includes(field.type)) {
          const b = field.buffer()
          if (b === null) return null
          const s = b.toString('utf8')
          // Marked, because only the column's character set (known after the answer) tells text from bytes
          return Buffer.from(s, 'utf8').equals(b) ? s : NOT_TEXT + b.toString('hex')
        }
        if (field.type === 'JSON') return field.buffer()?.toString('utf8') ?? null
        const s = field.string()
        return s === undefined ? next() : s
      }
    }
    this.pool = mysql.createPool({ ...this.config, connectionLimit: 4 })
    if (c.readOnly) {
      ;(this.pool as unknown as { pool: { on(e: string, f: (conn: { query(sql: string): void }) => void): void } }).pool
        .on('connection', (conn) => conn.query('SET SESSION TRANSACTION READ ONLY'))
    }
  }

  async run(conn: mysql.Connection | mysql.PoolConnection, sql: string, params: Cell[] = [], maxRows?: number): Promise<Result> {
    const command = /^[\s(]*(\w+)/.exec(sql)?.[1].toUpperCase() ?? 'OK'
    if (maxRows !== undefined && /^[\s(]*(select|with|table|values)\b/i.test(sql)) {
      // Stops reading after maxRows. A limit set through a variable would be a statement of its own and
      // take away the warnings, ROW_COUNT() and FOUND_ROWS() of the person's statement
      const core = (conn as unknown as { connection: Core }).connection
      let fields: Field[] = []
      const rows: Cell[][] = []
      const headers: mysql.ResultSetHeader[] = []
      for await (const b of this.streamOn(core, String(conn.threadId), sql, params, Math.min(maxRows + 1, 2000), (h) => headers.push(h))) {
        fields = b.fields
        rows.push(...b.rows)
        if (rows.length > maxRows) break
      }
      if (headers[0]) return { fields: [], rows: [], command, rowCount: headers[0].affectedRows, truncated: false, notices: [], status: (headers[0] as { serverStatus?: number }).serverStatus }
      return { fields, rows: rows.slice(0, maxRows), command, rowCount: Math.min(rows.length, maxRows + 1), truncated: rows.length > maxRows, notices: [] }
    }
    let [result, fields]: [unknown, unknown] = await conn.query({ sql, values: params, rowsAsArray: true })
    // CALL answers every result set of the procedure: keep the first one with rows
    if (Array.isArray(fields) && fields.some((f) => Array.isArray(f))) {
      const at = fields.findIndex((f) => Array.isArray(f))
      result = (result as unknown[])[at]
      fields = fields[at]
    }
    if (Array.isArray(fields) && Array.isArray(result)) {
      const rows = showBytes(fields as RawField[], result as Cell[][])
      const truncated = maxRows !== undefined && rows.length > maxRows
      return {
        fields: (fields as RawField[]).map((f) => ({ name: f.name, type: mysqlTypeName(f) })),
        rows: truncated ? rows.slice(0, maxRows) : rows, command, rowCount: rows.length, truncated, notices: []
      }
    }
    const header = result as mysql.ResultSetHeader
    const notices: string[] = []
    if (header?.warningStatus) {
      const [w] = await conn.query({ sql: 'SHOW WARNINGS LIMIT 50', rowsAsArray: true }).catch(() => [[]] as never)
      for (const x of w as unknown as Cell[][]) notices.push(`${x[0]} ${x[1]}: ${x[2]}`)
    }
    return { fields: [], rows: [], command, rowCount: header?.affectedRows ?? null, truncated: false, notices, status: (header as { serverStatus?: number } | undefined)?.serverStatus }
  }

  async query(sql: string, params: Cell[] = [], opts: { maxRows?: number } = {}): Promise<Result> {
    if (this.readOnly) return this.read((q) => q.query(sql, params, opts))
    const conn = await this.pool.getConnection()
    try {
      return await this.run(conn, sql, params, opts.maxRows)
    } finally {
      conn.release()
    }
  }

  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.readOnly ? this.read(fn) : this.inTx('START TRANSACTION', 'COMMIT', fn)
  }

  read<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.inTx('START TRANSACTION READ ONLY', 'ROLLBACK', fn)
  }

  private async inTx<T>(begin: string, end: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection()
    let broken = false
    try {
      await conn.query(begin)
      const out = await fn({ query: (sql, params, opts) => this.run(conn, sql, params, opts?.maxRows) })
      await conn.query(end).catch((e) => { throw end === 'COMMIT' && lostConnection(e) ? new CommitUnknown(e) : e })
      return out
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => { broken = true })
      throw e
    } finally {
      if (broken) conn.destroy()
      else conn.release()
    }
  }

  private async *streamOn(core: Core, pid: string, sql: string, params: Cell[], size: number, onHeader?: (h: mysql.ResultSetHeader) => void): AsyncGenerator<{ fields: Field[]; rows: Cell[][] }> {
    const q = core.query({ sql, values: params, rowsAsArray: true })
    let raw: RawField[] = []
    let fields: Field[] = []
    q.on('fields', (f: unknown) => { if (Array.isArray(f) && !raw.length) { raw = f as RawField[]; fields = raw.map((x) => ({ name: x.name, type: mysqlTypeName(x) })) } })
    // Not the driver's own stream: left early, that one pauses the connection again and again
    let batch: Cell[][] = []
    let done = false
    let failed: unknown = null
    let skip = false
    let wake: () => void = () => undefined
    q.on('result', (row: unknown) => {
      if (skip) return
      // WITH … UPDATE and the like answer with counts, not rows
      if (!Array.isArray(row)) { onHeader?.(row as mysql.ResultSetHeader); return }
      batch.push(row as Cell[])
      if (batch.length >= size) { core.pause(); wake() }
    })
    q.on('error', (e: unknown) => { failed = e; done = true; wake() })
    q.on('end', () => { done = true; wake() })
    // A connection that dies while rows arrive tells the connection, not the statement
    const died = (e?: unknown) => { if (!done) { failed = e instanceof Error ? e : Object.assign(new Error('The connection to the server was lost'), { code: 'PROTOCOL_CONNECTION_LOST' }); done = true; wake() } }
    core.on('error', died)
    core.on('end', died)
    core.stream?.on('close', died)
    const more = () => new Promise<void>((resolve) => { wake = resolve; if (done || batch.length >= size) resolve() })
    try {
      for (;;) {
        await more()
        if (failed) throw failed
        const rows = batch
        batch = []
        yield { fields, rows: showBytes(raw, rows) }
        if (done && !batch.length) return
        core.resume()
      }
    } finally {
      // Left early: the rest must be stopped and read away before the connection can be used again
      if (!done) {
        skip = true
        const ended = new Promise<void>((resolve) => { wake = resolve })
        await this.control(`KILL QUERY ${Number(pid)}`).catch(() => undefined)
        core.resume()
        await ended
      }
      core.off('error', died)
      core.off('end', died)
      core.stream?.off('close', died)
    }
  }

  /** A statement of the plugin itself, outside any transaction. */
  private async control(sql: string): Promise<void> {
    // A connection of its own: the pool may be closed while a session lives on in an open transaction
    const conn = await mysql.createConnection(this.config)
    try { await conn.query(sql) } finally { conn.destroy() }
  }

  async session(): Promise<Session> {
    const conn = await mysql.createConnection(this.config)
    let closed = false
    ;(conn as unknown as { connection: { on(e: string, f: () => void): void } }).connection.on('error', () => { closed = true })
    ;(conn as unknown as { connection: { on(e: string, f: () => void): void } }).connection.on('end', () => { closed = true })
    if (this.readOnly) await conn.query('SET SESSION TRANSACTION READ ONLY')
    const pid = String(conn.threadId)
    const core = (conn as unknown as { connection: Core }).connection
    let last: number | undefined = await serverStatus(core)
    const db = this
    return {
      // From the answer itself when it was a command; a ping would reset ROW_COUNT()
      inTransaction: async () => (closed ? false : ((last ?? (await serverStatus(core))) & START_TRACKED) !== 0),
      stream: (sql, params, size) => this.streamOn(core, pid, sql, params, size),
      pid,
      get closed() { return closed },
      ...sessionQueries(this.readOnly, 'START TRANSACTION', async (sql, params, maxRows) => {
        const before = last
        // An error (a deadlock, failed DDL) may have ended the transaction: ask
        last = undefined
        const r = await this.run(conn, sql, params, maxRows)
        if (r.status !== undefined) last = r.status
        // Rows come without flags. Reading ends no transaction, and begins one only with autocommit off; ANALYZE TABLE
        // and CALL answer rows too, but may commit: then the server is asked
        else if (before !== undefined && /^[\s(]*(select|with|table|values|show|explain|desc|describe)\b/i.test(sql)) last = before & AUTOCOMMIT ? before : before | 1
        return r
      }),
      cancel: async () => { await this.control(`KILL QUERY ${Number(pid)}`) },
      close: async () => { closed = true; await conn.end().catch(() => conn.destroy()) }
    }
  }

  close(): Promise<void> {
    return this.pool.end()
  }
}

type Core = {
  query(o: { sql: string; values: Cell[]; rowsAsArray: boolean }): { on(e: string, f: (x: unknown) => void): void }
  ping(cb: () => void): object
  addCommand(c: object): void
  on(e: string, f: (x?: unknown) => void): void
  off(e: string, f: (x?: unknown) => void): void
  stream?: { on(e: string, f: (x?: unknown) => void): void; off(e: string, f: (x?: unknown) => void): void }
  pause(): void
  resume(): void
}
/**
 * The status flags of the server's answer to a ping: the one question that does not disturb the
 * session (warnings, ROW_COUNT()). The driver reads the answer but does not hand it out.
 */
function serverStatus(core: Core): Promise<number> {
  return new Promise((resolve, reject) => {
    const ping = core.ping(() => undefined) as { pingResponse?: unknown }
    const Ping = ping.constructor as new (cb: (e?: Error) => void) => { start(p: unknown, c: unknown): unknown }
    const own = new Ping((e) => { if (e) reject(e) })
    const start = own.start.bind(own)
    own.start = (p, c) => {
      start(p, c)
      return (packet: { offset: number; readInt8(): number; readLengthCodedNumber(): unknown; readInt16(): number }) => {
        // OK packet: header, affected rows, insert id, status
        packet.readInt8(); packet.readLengthCodedNumber(); packet.readLengthCodedNumber()
        resolve(packet.readInt16())
        return null
      }
    }
    core.addCommand(own)
  })
}

function mysqlTypeName(f: RawField): string {
  const t = f.columnType ?? f.type ?? 253
  // Text and binary share type codes; character set 63 is "binary"
  if (t === 252) return f.characterSet === 63 ? 'blob' : 'text'
  if (t === 253 || t === 254) return f.characterSet === 63 ? 'varbinary' : MYSQL_TYPES[t]
  return MYSQL_TYPES[t] ?? String(t)
}

export function createDb(c: DbCredentials): Db {
  return c.type === 'postgres' ? new PostgresDb(c) : new MysqlDb(c)
}

/** `$n` or `?` placeholders while a statement is put together. */
export class Params {
  readonly values: Cell[] = []
  constructor(private readonly type: DbType) {}
  add(v: Cell): string {
    this.values.push(v)
    return this.type === 'postgres' ? `$${this.values.length}` : '?'
  }
}
