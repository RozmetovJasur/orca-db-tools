import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { JobContext } from '../../src/jobs'
import { searchData } from '../../src/search'
import { available, MY, PG, scratch } from './env'

const ctx = (log: string[] = []): JobContext => ({ signal: new AbortController().signal, progress(_d, _t, m) { if (m) log.push(m) } })

for (const c of [PG, MY]) {
  const pg = c.type === 'postgres'
  const up = await available(c)
  describe(`search: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    before(async () => {
      s = await scratch(c, 'search')
      await s.exec(
        pg ? 'CREATE TABLE people (id int PRIMARY KEY, name text, age int, born date, extra jsonb, bin bytea)'
          : 'CREATE TABLE people (id int PRIMARY KEY, name text, age int, born date, extra json, bin blob)',
        "INSERT INTO people (id, name, age, born, extra) VALUES (1, 'Anna Karenina', 33, '1990-05-17', '{\"city\": \"Tashkent\"}'), (2, 'Bob', 7, '2000-01-01', NULL), (3, 'ANNA lower?', 42, NULL, NULL)",
        'CREATE TABLE pairs (a int, b int, note varchar(50), PRIMARY KEY (a, b))',
        "INSERT INTO pairs VALUES (1, 1, 'Anna in pairs'), (1, 2, 'nothing'), (2, 1, '100% sure_')",
        'CREATE TABLE nokey (t text)',
        `INSERT INTO nokey VALUES ('${'z'.repeat(300)}needle${'y'.repeat(300)}')`,
        'CREATE TABLE only_blob (b ' + (pg ? 'bytea' : 'blob') + ')'
      )
    })
    after(() => s.done())
    const find = (text: string, o: Partial<Parameters<typeof searchData>[1]> = {}, log: string[] = []) => searchData(s.db, { schema: s.schema, text, ...o }, ctx(log))

    test('finds text in any text, number, date or json column, with the key of the row', async () => {
      const r = await find('anna')
      assert.deepEqual(r.skipped, [])
      assert.deepEqual(r.hits.map((h) => `${h.table}.${h.column}:${JSON.stringify(h.key)}`).sort(),
        ['pairs.note:{"a":"1","b":"1"}', 'people.name:{"id":"1"}', 'people.name:{"id":"3"}'])
      assert.deepEqual((await find('Tashkent')).hits.map((h) => [h.table, h.column, h.key.id]), [['people', 'extra', '1']])
      assert.deepEqual((await find('1990-05')).hits.map((h) => [h.column, h.key.id]), [['born', '1']])
      assert.deepEqual((await find('42')).hits.map((h) => [h.column, h.key.id]), [['age', '3']])
    })
    test('case sensitive, exact, and wildcards are plain text', async () => {
      assert.deepEqual((await find('Anna', { caseSensitive: true })).hits.map((h) => h.table).sort(), ['pairs', 'people'])
      assert.deepEqual((await find('bob', { exact: true })).hits.map((h) => h.key.id), ['2'])
      assert.deepEqual((await find('bob', { exact: true, caseSensitive: true })).hits, [])
      assert.deepEqual((await find('100%')).hits.map((h) => h.table), ['pairs'])
      assert.deepEqual((await find('%')).hits.map((h) => h.table), ['pairs'])
      assert.deepEqual((await find('sure_')).hits.length, 1)
      assert.deepEqual((await find('s_re')).hits.length, 0)
    })
    test('a table without a key gives an empty key; a long value is cut around the match', async () => {
      const [h] = (await find('needle', { tables: ['nokey'] })).hits
      assert.deepEqual(h.key, {})
      assert.ok(h.value.length <= 202 && h.value.includes('needle'))
      assert.ok(h.value.startsWith('…') && h.value.endsWith('…'))
    })
    test('limits: 50 a table, tables can be picked, progress names the table', async () => {
      await s.exec('CREATE TABLE many (id int PRIMARY KEY, t text)')
      await s.db.query(pg ? `INSERT INTO ${s.schema}.many SELECT g, 'hit ' || g FROM generate_series(1, 120) g`
        : `INSERT INTO \`${s.schema}\`.many WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 120) SELECT n, CONCAT('hit ', n) FROM g`)
      const log: string[] = []
      const r = await find('hit', { tables: ['many'] }, log)
      assert.equal(r.hits.length, 50)
      assert.ok(log.some((m) => m.includes('many')))
      assert.equal((await find('hit', { tables: ['people'] })).hits.length, 0)
    })
    test('a table that does not answer in 15 seconds is skipped with the reason; the others still answer', async (t) => {
      // MySQL's MAX_EXECUTION_TIME does not cover waiting for a lock and nothing here scans slowly enough: PostgreSQL only
      if (!pg) return t.skip('needs a table that stays busy')
      await s.exec('CREATE TABLE slow (id int PRIMARY KEY, t text)', "INSERT INTO slow VALUES (1, 'anna')")
      const holder = await s.db.session()
      await holder.query('BEGIN')
      await holder.query(`LOCK TABLE ${s.schema}.slow IN ACCESS EXCLUSIVE MODE`)
      try {
        const r = await find('anna')
        assert.deepEqual(r.skipped, ['slow: took longer than 15 seconds'])
        assert.ok(r.hits.some((h) => h.table === 'people'))
      } finally { await holder.query('ROLLBACK'); await holder.close() }
    })
    test('cancel ends the search', async () => {
      const ac = new AbortController()
      const run = searchData(s.db, { schema: s.schema, text: 'zzz' }, { signal: ac.signal, progress() { ac.abort() } })
      await assert.rejects(run, (e: Error) => e.name === 'AbortError')
    })
  })
}
