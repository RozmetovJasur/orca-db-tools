import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createDb } from '../../src/conn'
import { kill, sessions } from '../../src/admin'
import { qualified } from '../../src/sqltext'
import { available, MY, PG, scratch } from './env'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

for (const c of [PG, MY]) {
  const pg = c.type === 'postgres'
  const up = await available(c)
  describe(`admin: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    const t = () => qualified(c.type, s.schema, 't')
    const nap = pg ? 'SELECT pg_sleep(30)' : 'SELECT SLEEP(30)'
    const waitFor = async <T>(fn: () => Promise<T | undefined>): Promise<T> => {
      for (let i = 0; i < 50; i++) { const v = await fn(); if (v !== undefined) return v; await sleep(100) }
      throw new Error('did not happen in time')
    }
    before(async () => { s = await scratch(c, 'admin'); await s.exec('CREATE TABLE t (id int PRIMARY KEY, v int)', 'INSERT INTO t VALUES (1, 1)') })
    after(() => s.done())

    test('lists sessions: ours is marked, the running one comes first, with its query and seconds', async () => {
      const x = await s.db.session()
      const running = x.query(nap).catch(() => undefined)
      try {
      const mine = await waitFor(async () => (await sessions(s.db)).find((r) => r.id === x.pid && r.state === 'active'))
      assert.ok(mine.query!.includes('SLEEP') || mine.query!.includes('pg_sleep'))
      assert.equal(typeof mine.seconds, 'number')
      assert.equal(mine.self, true)
      assert.equal(mine.user.length > 0, true)
      const all = await sessions(s.db)
      assert.ok(all.length >= 2)
      const firstIdle = all.findIndex((r) => r.state !== 'active')
      assert.ok(firstIdle < 0 || all.slice(firstIdle).every((r) => r.state !== 'active'), 'active ones first')
      } finally { await kill(s.db, x.pid, 'terminate').catch(() => undefined); await running; await x.close() }
    })

    test('shows who blocks whom', async () => {
      const a = await s.db.session()
      const b = await s.db.session()
      await a.query(pg ? 'BEGIN' : 'START TRANSACTION')
      await a.query(`UPDATE ${t()} SET v = 2 WHERE id = 1`)
      const waiting = b.query(`UPDATE ${t()} SET v = 3 WHERE id = 1`).catch(() => undefined)
      const row = await waitFor(async () => (await sessions(s.db)).find((r) => r.id === b.pid && r.blockedBy))
      assert.equal(row.blockedBy, a.pid)
      assert.equal((await sessions(s.db)).find((r) => r.id === a.pid)!.blockedBy, null)
      await a.query('ROLLBACK')
      await waiting
      await a.close(); await b.close()
    })

    test('cancel stops the statement, terminate ends the session', async () => {
      const x = await s.db.session()
      const running = x.query(nap).then(() => 'finished', () => 'stopped')
      await waitFor(async () => (await sessions(s.db)).find((r) => r.id === x.pid && r.state === 'active'))
      await kill(s.db, x.pid, 'cancel')
      // MySQL's SLEEP answers 1 when interrupted instead of failing
      assert.ok(['stopped', 'finished'].includes(await running))
      assert.deepEqual((await x.query('SELECT 1')).rows, [['1']], 'the session lives on')
      await kill(s.db, x.pid, 'terminate')
      await waitFor(async () => ((await sessions(s.db)).some((r) => r.id === x.pid) ? undefined : true))
      await assert.rejects(x.query('SELECT 1'))
      await x.close()
    })

    test('bad ids, unknown sessions and read-only connections are refused', async () => {
      await assert.rejects(kill(s.db, '1; SELECT 1', 'cancel'), /not a session number/)
      await assert.rejects(kill(s.db, '', 'terminate'), /not a session number/)
      await assert.rejects(kill(s.db, '-5', 'terminate'), /not a session number/)
      if (pg) await assert.rejects(kill(s.db, '2000000000', 'terminate'), /did not stop session/)
      const ro = createDb({ ...c, readOnly: true })
      try { await assert.rejects(kill(ro, '1', 'cancel'), /^Error: Read-only connection: /) } finally { await ro.close() }
    })
  })
}
