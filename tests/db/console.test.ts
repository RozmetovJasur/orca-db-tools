import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createDb } from '../../src/conn'
import { closeConsole, closeConsolesOf, consoleState, endTransaction, explain, resultRows, runConsole, shutdownConsoles, treePlan, type RunInput } from '../../src/console'
import { assertReading } from '../../src/readonly'
import { available, MY, PG, scratch } from './env'

const ctx = () => { const a = new AbortController(); return { signal: a.signal, progress: () => undefined, abort: () => a.abort() } }

for (const c of [PG, MY]) {
  describe(`console: ${c.type}`, { skip: (await available(c)) ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    const run = (sql: string, extra: Partial<RunInput> = {}, x = ctx()) => runConsole(s.db, { tab: 'a', conn: 'x', sql, from: 0, schema: s.schema, mode: 'auto', limit: 500, ...extra }, x)
    const count = async () => Number((await s.db.query(`SELECT count(*) FROM ${s.schema}.t`)).rows[0][0])
    before(async () => { s = await scratch(c, 'console'); await s.exec('CREATE TABLE t (id int PRIMARY KEY, v varchar(20))', "INSERT INTO t VALUES (1,'a'),(2,'b')") })
    after(async () => { await shutdownConsoles(); await s.done() })

    test('runs several statements, one result each', async () => {
      const r = await run('select id from t order by id; update t set v = v; select 5 as five')
      assert.deepEqual(r.results.map((x) => x.kind), ['rows', 'command', 'rows'])
      const first = r.results[0]
      assert.ok(first.kind === 'rows'); assert.deepEqual(resultRows(first.resultId).rows, [['1'], ['2']])
    })
    test('stops at the first error and says where it is', async () => {
      const r = await run('select 1; selec 2; select 3')
      assert.deepEqual(r.results.map((x) => x.kind), ['rows', 'error'])
      const e = r.results[1]
      assert.ok(e.kind === 'error'); assert.equal(e.from, 10); assert.ok(e.position !== null)
    })
    test('keeps the session between runs', async () => {
      await run('create temporary table tmp1 (a int)')
      assert.equal((await run('select * from tmp1')).results[0].kind, 'rows')
    })
    test('manual transaction: invisible outside until commit, gone after rollback', async () => {
      assert.equal((await run("insert into t values (3,'c')", { mode: 'manual' })).inTransaction, true)
      assert.equal(await count(), 2)
      await endTransaction('a', 'rollback'); assert.equal(await count(), 2)
      await run("insert into t values (3,'c')", { mode: 'manual' })
      await endTransaction('a', 'commit'); assert.equal(await count(), 3)
      assert.equal(consoleState('a').inTransaction, false)
    })
    test('typed BEGIN and COMMIT are followed', async () => {
      assert.equal((await run('begin; delete from t where id = 3')).inTransaction, true)
      assert.equal((await run('rollback')).inTransaction, false)
      assert.equal(await count(), 3)
    })
    test('closing the tab rolls back', async () => {
      await run('delete from t', { mode: 'manual', tab: 'b' }); await closeConsole('b')
      assert.equal(await count(), 3)
    })
    test('the transaction state is the server\'s: implicit commits and errors do not fool it', async () => {
      await run('create table if not exists side (a int)')
      await run("insert into t values (50,'x')", { mode: 'manual', tab: 'm' })
      if (c.type === 'mysql') {
        // A temporary table does not commit; real DDL does, even when it fails
        assert.equal((await run('create temporary table tt (a int)', { mode: 'manual', tab: 'm' })).inTransaction, true)
        await endTransaction('m', 'rollback')
        assert.equal(await count(), 3)
        await run("insert into t values (50,'x')", { mode: 'manual', tab: 'm' })
        assert.equal((await run('create table side (a int)', { mode: 'manual', tab: 'm' })).inTransaction, false)
        await assert.rejects(endTransaction('m', 'commit'), /No transaction is open/)
        await run('delete from t where id = 50', { tab: 'm' })
      } else {
        assert.equal((await run('selec 1', { mode: 'manual', tab: 'm' })).inTransaction, true)
        await assert.rejects(endTransaction('m', 'commit'), /had failed/)
      }
      assert.equal(await count(), 3)
      await closeConsole('m')
    })
    test('ANALYZE TABLE ends the transaction and that shows', { skip: c.type !== 'mysql' }, async () => {
      await run('update t set v = v', { mode: 'manual', tab: 'an' })
      assert.equal((await run('analyze table t', { tab: 'an', mode: 'manual' })).inTransaction, false)
      await closeConsole('an')
    })
    test('Stop works in a transaction that outlived its connection pool', async () => {
      const own = createDb(c)
      const go = (sql: string, x = ctx()) => runConsole(own, { tab: 'st', conn: 'st', sql, from: 0, schema: s.schema, mode: 'manual', limit: 10 }, x)
      await go('select 1; update t set v = v')
      await own.close()
      const x = ctx()
      setTimeout(x.abort, 300)
      const t0 = Date.now()
      await go(c.type === 'postgres' ? 'select pg_sleep(20)' : 'select sleep(20)', x)
      assert.ok(Date.now() - t0 < 5000)
      await closeConsole('st')
    })
    test('a connection that dies during a SELECT ends the run with an error', async () => {
      const pid = (await run(c.type === 'postgres' ? 'select pg_backend_pid()' : 'select connection_id()', { tab: 'di' })).results[0]
      assert.ok(pid.kind === 'rows')
      const id = resultRows(pid.resultId).rows[0][0]
      setTimeout(() => { s.db.query(c.type === 'postgres' ? `select pg_terminate_backend(${id})` : `KILL ${id}`).catch(() => undefined) }, 300)
      const r = await Promise.race([run(c.type === 'postgres' ? 'select pg_sleep(20)' : 'select sleep(20) from t', { tab: 'di' }), new Promise<null>((ok) => { setTimeout(() => ok(null), 5000).unref() })])
      assert.equal(r?.results[0].kind, 'error')
      assert.equal((await run('select 1', { tab: 'di' })).results[0].kind, 'rows')
      await closeConsole('di')
    })
    test('a lost session never says "Committed"', async () => {
      await run("insert into t values (60,'x')", { mode: 'manual', tab: 'l' })
      await closeConsolesOf(() => true)
      await assert.rejects(endTransaction('l', 'commit'), /rolled back because the connection was closed/)
      await run("insert into t values (60,'x')", { mode: 'manual', tab: 'l' })
      const pid = (await run(c.type === 'postgres' ? 'select pg_backend_pid()' : 'select connection_id()', { tab: 'l' })).results[0]
      assert.ok(pid.kind === 'rows')
      await s.db.query(c.type === 'postgres' ? `select pg_terminate_backend(${resultRows(pid.resultId).rows[0][0]})` : `KILL ${resultRows(pid.resultId).rows[0][0]}`)
      await new Promise((r) => setTimeout(r, 200))
      await assert.rejects(run('select 1', { tab: 'l' }), /rolled back because the connection was lost/)
      assert.equal((await run('select 1', { tab: 'l' })).results[0].kind, 'rows')
      assert.equal(await count(), 3)
      await closeConsole('l')
    })
    test('the schema follows the server after a rollback and after USE or SET search_path', async () => {
      const other = `${s.schema}_b`
      await s.db.query(`CREATE SCHEMA ${other}`)
      try {
        await run('select 1', { mode: 'manual', tab: 's' })
        await run('select 1', { mode: 'manual', tab: 's', schema: other })
        await endTransaction('s', 'rollback')
        const now = async (schema: string | null) => { const r = await run(c.type === 'postgres' ? 'select current_schema()' : 'select database()', { tab: 's', schema }); const x = r.results[0]; assert.ok(x.kind === 'rows'); return resultRows(x.resultId).rows[0][0] }
        assert.equal(await now(other), other)
        assert.equal((await run(c.type === 'postgres' ? `set search_path = ${s.schema}` : `use ${s.schema}`, { tab: 's', schema: other })).schema, s.schema)
        assert.equal(await now(s.schema), s.schema)
      } finally { await closeConsole('s'); await s.db.query(`DROP SCHEMA ${other}`) }
    })
    test('questions about the statement before get an answer', { skip: c.type !== 'mysql' }, async () => {
      const r = await run('update t set v = concat(v, 1) where id = 1; select row_count()', { tab: 'q' })
      const x = r.results[1]
      assert.ok(x.kind === 'rows'); assert.deepEqual(resultRows(x.resultId).rows, [['1']])
      const w = await run("select 1/0; show warnings", { tab: 'q' })
      const y = w.results[1]
      assert.ok(y.kind === 'rows'); assert.equal(resultRows(y.resultId).rows.length, 1)
      await closeConsole('q')
    })
    test('a stopped run keeps what it had done', async () => {
      const x = ctx()
      setTimeout(x.abort, 400)
      const r = await run(`update t set v = v where id = 1; ${c.type === 'postgres' ? 'select pg_sleep(20)' : 'select sleep(20) from t'}; select 3`, { tab: 'c' }, x)
      assert.equal(r.results[0].kind, 'command'); assert.ok(r.results.length < 3)
      await closeConsole('c')
    })
    test('cancel ends the statement, the console goes on', async () => {
      const x = ctx()
      const slow = c.type === 'postgres' ? 'select pg_sleep(20)' : 'select sleep(20)'
      const started = Date.now()
      setTimeout(x.abort, 300)
      await run(slow, {}, x)
      assert.ok(Date.now() - started < 5000)
      assert.equal((await run('select 1')).results[0].kind, 'rows')
    })
    test('explain shows a plan; ANALYZE leaves the data alone', async () => {
      const q = { tab: 'a', conn: 'x', schema: s.schema }
      const p = await explain(s.db, { ...q, sql: 'select * from t where id = 1', analyze: true }, ctx())
      assert.ok(p.plan?.label); assert.notEqual(p.plan?.actualRows ?? p.plan?.children[0]?.actualRows, null)
      const del = explain(s.db, { ...q, sql: 'delete from t', analyze: true }, ctx())
      if (c.type === 'postgres') await del
      else await assert.rejects(del, /SELECT only/)
      assert.equal(await count(), 3)
    })
    test('a read-only connection refuses writes however they are written', async () => {
      const ro = createDb({ ...c, readOnly: true })
      const on = (sql: string) => runConsole(ro, { tab: 'ro', conn: 'ro', sql, from: 0, schema: s.schema, mode: 'auto', limit: 10 }, ctx())
      const bad = c.type === 'postgres'
        ? ['delete from t', 'set default_transaction_read_only = off', "select set_config('default_transaction_read_only','off',false)", 'select "set_config"(\'a\',\'b\',false)', 'select 1; drop table t', 'begin read write', 'reset all']
        : ['delete from t', 'set session transaction read write', 'start transaction read write', '/*!40000 drop table t */', 'select 1 into outfile "/tmp/x"']
      for (const sql of bad) await assert.rejects(on(sql), /Read-only/, sql)
      // Written as a SELECT, so the session itself has to refuse
      const cte = c.type === 'postgres' ? 'with x as (delete from t returning *) select * from x' : null
      if (cte) { const r = await on(cte); assert.equal(r.results[0].kind, 'error') }
      await closeConsole('ro'); await ro.close()
      assert.equal(await count(), 3)
    })
  })
}

test('read-only guard lets reading through', () => {
  for (const sql of ['select 1', "select 'set_config('", '(select 1) union (select 2)', 'with a as (select 1) select * from a', 'show tables', 'explain select 1']) assertReading(sql, 'mysql')
})
test('MySQL tree plans nest by indentation', () => {
  const p = treePlan('-> Nested loop inner join  (cost=1.5 rows=2) (actual time=0.1..0.2 rows=3 loops=1)\n    -> Table scan on a  (cost=1 rows=2)\n    -> Filter: (b.x = 1)  (cost=0.2 rows=1)\n        -> Index lookup on b using i (x=a.x)  (cost=0.2 rows=1)')
  assert.equal(p?.children.length, 2); assert.equal(p?.actualRows, 3); assert.equal(p?.children[1].children[0].label, 'Index lookup on b using i (x=a.x)')
})
