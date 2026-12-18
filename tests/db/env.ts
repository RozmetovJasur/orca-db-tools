// The throwaway databases of scripts/test-dbs.sh, and a schema of its own for each test file.
import { createDb, type Db } from '../../src/conn'
import { ident } from '../../src/sqltext'
import type { DbCredentials } from '../../src/ddev'

export const PG: DbCredentials = { type: 'postgres', host: '127.0.0.1', port: 55432, user: 'test', password: 'test', database: 'shop' }
/** MY_PORT and MY_TYPE=mariadb point the MySQL tests at another server. */
export const MY: DbCredentials = { type: process.env.MY_TYPE === 'mariadb' ? 'mariadb' : 'mysql', host: '127.0.0.1', port: Number(process.env.MY_PORT ?? 53306), user: 'root', password: 'test', database: 'shop' }

export async function available(c: DbCredentials): Promise<boolean> {
  const db = createDb(c)
  try { await db.query('SELECT 1'); return true } catch { return false } finally { await db.close().catch(() => undefined) }
}

/** Leaves out what MySQL 5.7 and MariaDB do not have, when the tests are pointed at one. */
const older = (sql: string) => sql.replace(/,\s*(?:UNIQUE )?(?:KEY|INDEX) \S+ \(\(lower\(`Col A`\)\)\)/g, '').replace(/DEFAULT \(uuid\(\)\)/g, "DEFAULT 'u'")

/** A fresh schema (MySQL: database) named after the test; `done` drops it and closes the connection. */
export async function scratch(c: DbCredentials, name: string): Promise<{ db: Db; schema: string; exec(...sql: string[]): Promise<void>; done(): Promise<void> }> {
  const db = createDb(c)
  const schema = `t_${name}_${process.pid}`
  const q = ident(c.type, schema)
  const cascade = c.type === 'postgres' ? ' CASCADE' : ''
  await db.query(`DROP SCHEMA IF EXISTS ${q}${cascade}`)
  // MySQL 5.7 would take latin1
  await db.query(`CREATE SCHEMA ${q}${c.type === 'postgres' ? '' : ' CHARACTER SET utf8mb4'}`)
  return {
    db, schema,
    /** Statements one by one, with the scratch schema as the default one. */
    exec: async (...sql) => {
      const s = await db.session()
      try {
        await s.query(c.type === 'postgres' ? `SET search_path = ${q}, public` : `USE ${q}`)
        for (const x of sql) await s.query(process.env.MY_PORT && c.type !== 'postgres' ? older(x) : x)
      } finally { await s.close() }
    },
    done: async () => { await db.query(`DROP SCHEMA IF EXISTS ${q}${cascade}`); await db.close() }
  }
}
