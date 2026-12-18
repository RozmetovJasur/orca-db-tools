// Ways around a read-only connection that were found in review, and files that try to trick the plugin.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { createDb, type Db } from '../../src/conn'
import { closeConsole, endTransaction, runConsole } from '../../src/console'
import { describeProject } from '../../src/ddev'
import { runExport } from '../../src/export'
import { tableStructure } from '../../src/introspect'
import { assertReading } from '../../src/readonly'
import { readRows } from '../../src/rows'
import { splitStatements } from '../../src/sqltext'
import { adoptTab, loadTab, openTab, saveTab } from '../../src/tabs'
import { available, MY, PG, scratch } from './env'

const ctx = () => ({ signal: new AbortController().signal, progress: () => undefined })

for (const c of [PG, MY]) {
  describe(`read-only holds: ${c.type}`, { skip: (await available(c)) ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    let ro: Db
    const count = async () => (await s.db.query(`SELECT count(*) FROM ${s.schema}.t`)).rows[0][0]
    before(async () => { s = await scratch(c, 'sec'); await s.exec('CREATE TABLE t (id int PRIMARY KEY)', 'INSERT INTO t VALUES (1),(2),(3)'); if (c.type === 'postgres') await s.exec('CREATE SEQUENCE q'); ro = createDb({ ...c, readOnly: true }) })
    after(async () => { await ro.close(); await s.done() })

    test('a setting switched off by one statement is on again for the next (driver level, without the guard)', async () => {
      const off = c.type === 'postgres' ? ["SELECT set_config('default_transaction_read_only','off',false)", `SELECT query_to_xml($$select set_config('default_transaction_read_only','off',false)$$, true, false, '')`, 'SET default_transaction_read_only = off', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE'] : ['SET SESSION TRANSACTION READ WRITE']
      const writes = c.type === 'postgres' ? [`DELETE FROM ${s.schema}.t`, `WITH d AS (DELETE FROM ${s.schema}.t RETURNING 1) SELECT * FROM d`, `EXPLAIN ANALYZE DELETE FROM ${s.schema}.t`, `SELECT setval('${s.schema}.q', 99)`] : [`DELETE FROM ${s.schema}.t`]
      const x = await ro.session()
      for (const o of off) for (const w of writes) {
        await x.query(o).catch(() => undefined)
        await assert.rejects(x.query(w), /read.only/i, `session: ${o} / ${w}`)
        await ro.query(o).catch(() => undefined)
        for (let i = 0; i < 4; i++) await assert.rejects(ro.query(w), /read.only/i, `pool: ${o} / ${w}`)
      }
      await x.close()
      assert.equal(await count(), '3')
    })
    test('also inside an open manual transaction', async () => {
      const run = (sql: string) => runConsole(ro, { tab: 'sec', conn: 'ro', sql, from: 0, schema: s.schema, mode: 'manual', limit: 10 }, ctx())
      await run('select 1')
      if (c.type === 'postgres') { const r = await run(`with d as (delete from t returning 1) select * from d`); assert.equal(r.results[0].kind, 'error') }
      await endTransaction('sec', 'rollback')
      await closeConsole('sec')
      assert.equal(await count(), '3')
    })
    test('the guard names what it refuses', () => {
      const bad = c.type === 'postgres' ? [`SELECT U&"set\\005fconfig"('a','b',false)`, `select query_to_xml('select 1', true, false, '')`, "select pg_notify('a','b')", "select pg_drop_replication_slot('x')", "select dblink_send_query('c','x')"] : ['select 1 /*M! , sleep(1) */ into outfile "/x"', '/*M!100100 drop table t */']
      for (const sql of bad) assert.throws(() => assertReading(sql, c.type), /Read-only/, sql)
    })
    test('a filter never changes data, even where writing is allowed', { skip: c.type !== 'postgres' }, async () => {
      const t = await tableStructure(s.db, s.schema, 't')
      await assert.rejects(readRows(s.db, t, { schema: s.schema, table: 't', where: `setval('${s.schema}.q', 4242) > 0`, limit: 5, offset: 0, count: false }), /read.only/i)
    })
    test('names with line breaks stay inside the comments of a dump', async () => {
      const evil = 'x\nCREATE TABLE pwned (i int);\n--'
      const q = c.type === 'postgres' ? `"${evil}"` : `\`${evil}\``
      await s.exec(`CREATE TABLE ${q} (a int)`, `INSERT INTO ${q} VALUES (1)`)
      const r = await runExport(s.db, { type: 'dump', schema: s.schema, tables: [evil], structure: true, data: true, drop: false }, { format: 'sql-insert' }, ctx(), async () => `CREATE TABLE ${q} (a int);`)
      const { readExportChunk } = await import('../../src/export')
      const text = Buffer.from((await readExportChunk(r.file, 0)).base64, 'base64').toString()
      assert.deepEqual(splitStatements(text, c.type).filter((x) => /^create table pwned/i.test(x.sql)), [], text)
    })
  })
}

describe('tab files', () => {
  let ws: string
  const storage = new Map<string, unknown>()
  const orca = () => ({
    host: { call: async (m: string) => (m === 'workspace.readContext' ? { displayName: 'w', branch: 'main', terminals: [] } : m === 'workspace.list' ? { workspaces: [{ id: '1', kind: 'folder', name: 'w', path: ws, branch: 'main', hostId: 'local' }], truncated: false } : { opened: true }) },
    storage: { get: async (k: string) => storage.get(k) ?? null, set: async (k: string, v: unknown) => { storage.set(k, v) }, delete: async (k: string) => { storage.delete(k) }, keys: async () => [...storage.keys()] },
    secrets: { get: async () => null, set: async () => { throw new Error('no key store') } }
  }) as never
  const spec = { kind: 'table' as const, conn: '@a', schema: 'public', name: 'users', objectKind: 'table' as const }
  before(async () => { ws = await mkdtemp(path.join(tmpdir(), 'dbtools-sec-')) })
  after(() => rm(ws, { recursive: true, force: true }))

  test('only a file we signed is known; a changed or foreign one asks first', async () => {
    await openTab(orca(), spec, 'A', false)
    const file = path.join(ws, '.db-tools/_a/users.dbtable')
    const text = await readFile(file, 'utf8')
    assert.equal((await stat(file)).mode & 0o077, 0)
    const own = await loadTab(orca(), text)
    assert.ok(own)
    const changed = JSON.stringify({ ...JSON.parse(text), where: 'pg_sleep(9) is null' })
    assert.equal(await loadTab(orca(), changed), null)
    assert.equal(await loadTab(orca(), '{"kind":"home"}'), null)
    await adoptTab(orca(), changed)
    assert.notEqual((await loadTab(orca(), changed))?.tab, own.tab)
    await assert.rejects(saveTab(orca(), own.tab, 'guess', {}), /may not save/)
  })
  test('keeps a long text in pieces, in storage alone', async () => {
    const id = (await loadTab(orca(), await readFile(path.join(ws, '.db-tools/_a/users.dbtable'), 'utf8')))!
    const text = 'ў'.repeat(150_000)
    await saveTab(orca(), id.tab, id.pass, { text, cache: 'no' })
    for (const [k, v] of storage) assert.ok(Buffer.byteLength(JSON.stringify(v)) < 64_000, k)
    // Another 70 tabs push it out of memory
    for (let i = 0; i < 70; i++) { const t = JSON.stringify({ i }); await adoptTab(orca(), t); const x = (await loadTab(orca(), t))!; await saveTab(orca(), x.tab, x.pass, {}) }
    assert.deepEqual(await loadTab(orca(), await readFile(path.join(ws, '.db-tools/_a/users.dbtable'), 'utf8')), { ...id, state: { text } })
  })
  test('does not follow links or climb out of the workspace', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'dbtools-out-'))
    try {
      await writeFile(path.join(outside, 'victim'), 'keep')
      await rm(path.join(ws, '.db-tools/_a/users.dbtable'))
      await symlink(path.join(outside, 'victim'), path.join(ws, '.db-tools/_a/users.dbtable'))
      await assert.rejects(openTab(orca(), spec, 'A', false), /is a link/)
      assert.equal(await readFile(path.join(outside, 'victim'), 'utf8'), 'keep')
      await openTab(orca(), { kind: 'object', conn: '..', schema: 'public', name: '../../../x', objectKind: '../../../out' as never, id: 'x' }, 'A', false)
      await rm(path.join(ws, '.db-tools'), { recursive: true })
      await mkdir(path.join(outside, 'd'))
      await symlink(path.join(outside, 'd'), path.join(ws, '.db-tools'))
      await assert.rejects(openTab(orca(), spec, 'A', false), /is a link/)
    } finally { await rm(outside, { recursive: true, force: true }) }
  })
  test('a DDEV name cannot become an option', () => assert.rejects(describeProject('--help'), /not the name/))
})
