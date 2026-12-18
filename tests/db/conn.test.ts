import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createDb } from '../../src/conn'
import { available, MY, PG, scratch } from './env'

for (const c of [PG, MY]) {
  const up = await available(c)
  describe(`connection: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    const t = () => `${s.schema}.t`
    before(async () => { s = await scratch(c, 'conn'); await s.exec('CREATE TABLE t (id int PRIMARY KEY, v varchar(20))', "INSERT INTO t VALUES (1,'a'),(2,NULL),(3,'ў')") })
    after(() => s.done())

    test('values are text, fields have types', async () => {
      const r = await s.db.query(`SELECT id, v FROM ${t()} ORDER BY id`)
      assert.deepEqual(r.rows, [['1', 'a'], ['2', null], ['3', 'ў']])
      assert.match(r.fields[0].type, /int/)
    })
    test('maxRows stops early and says so', async () => {
      const r = await s.db.query(`SELECT * FROM ${t()} ORDER BY id`, [], { maxRows: 2 })
      assert.equal(r.rows.length, 2); assert.equal(r.truncated, true)
      assert.equal((await s.db.query(`SELECT * FROM ${t()}`, [], { maxRows: 3 })).truncated, false)
      assert.equal((await s.db.query(`SELECT * FROM ${t()}`)).rows.length, 3, 'the limit does not stick')
    })
    test('a WITH that changes data says how many rows, not a row', async () => {
      const r = await s.db.query(c.type === 'postgres' ? `WITH a AS (SELECT 1 AS id) UPDATE ${t()} SET v = v FROM a WHERE ${t().split('.')[1]}.id = a.id` : `WITH a AS (SELECT 1 AS id) UPDATE ${t()} x JOIN a ON a.id = x.id SET x.v = x.v`, [], { maxRows: 10 })
      assert.deepEqual([r.fields, r.rows, r.rowCount], [[], [], 1])
    })
    test('refuses two statements in one query', async () => {
      await assert.rejects(s.db.query('SELECT 1; SELECT 2'))
      await assert.rejects(s.db.query('SELECT 1; SELECT 2', [], { maxRows: 5 }))
    })
    test('streams in batches; leaving early frees the connection', async () => {
      const many = c.type === 'postgres' ? 'SELECT g, md5(g::text) AS h FROM generate_series(1, 30000) g' : 'WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 30000) SELECT /*+ SET_VAR(cte_max_recursion_depth = 40000) */ n AS g, md5(n) AS h FROM g'
      const x = await s.db.session()
      let n = 0; let batches = 0
      for await (const b of x.stream(many, [], 1000)) { n += b.rows.length; batches++; assert.ok(b.rows.length <= 1000); assert.deepEqual(b.fields.map((f) => f.name), ['g', 'h']) }
      assert.equal(n, 30000); assert.ok(batches >= 30)
      for await (const b of x.stream(many, [], 100)) { assert.equal(b.rows[0][0], '1'); break }
      assert.deepEqual((await x.query('SELECT 7')).rows, [['7']])
      await assert.rejects((async () => { for await (const _ of x.stream('SELECT nothing_like_this', [], 10)) { /* never */ } })())
      assert.deepEqual((await x.query('SELECT 8')).rows, [['8']])
      await x.close()
    })
    test('tx rolls back on error', async () => {
      await assert.rejects(s.db.tx(async (q) => { await q.query(`DELETE FROM ${t()}`); throw new Error('stop') }), /stop/)
      assert.equal((await s.db.query(`SELECT * FROM ${t()}`)).rows.length, 3)
    })
    test('a read-only connection refuses writes in queries, transactions and sessions', async () => {
      const ro = createDb({ ...c, readOnly: true })
      try {
        const write = `DELETE FROM ${t()}`
        await assert.rejects(ro.query(write), /read.only/i)
        await assert.rejects(ro.tx((q) => q.query(write)), /read.only/i)
        const x = await ro.session()
        await assert.rejects(x.query(write), /read.only/i)
        await x.close()
      } finally { await ro.close() }
    })
    test('cancel stops a running statement and keeps the session', async () => {
      const x = await s.db.session()
      const slow = x.query(c.type === 'postgres' ? 'SELECT pg_sleep(20)' : `SELECT count(*) FROM ${t()} a, information_schema.columns b, information_schema.columns c, information_schema.columns d WHERE sleep(0.01)=0`)
      const started = Date.now()
      const failed = assert.rejects(slow)
      for (let tries = 0; tries < 50; tries++) { await new Promise((r) => setTimeout(r, 100)); await x.cancel(); if (await Promise.race([failed.then(() => true), new Promise((r) => setTimeout(() => r(false), 50))])) break }
      await failed
      assert.ok(Date.now() - started < 10000)
      assert.deepEqual((await x.query('SELECT 1')).rows, [['1']])
      await x.close()
    })
  })
}
