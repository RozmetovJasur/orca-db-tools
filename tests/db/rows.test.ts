import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { applyChanges, keyColumnsOf, previewChanges, readCell, readRows } from '../../src/rows'
import type { TableChanges } from '../../src/protocol'
import { tableStructure } from '../../src/introspect'
import { createDb } from '../../src/conn'
import { available, MY, PG, scratch } from './env'

for (const c of [PG, MY]) {
  describe(`grid: ${c.type}`, { skip: (await available(c)) ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    const read = async (extra = {}) => readRows(s.db, await tableStructure(s.db, s.schema, 'Item s'), { schema: s.schema, table: 'Item s', limit: 10, offset: 0, count: true, ...extra })
    const cols = async (t = 'Item s') => (await tableStructure(s.db, s.schema, t)).columns
    const q = c.type === 'postgres' ? '"Item s"' : '`Item s`'
    before(async () => {
      s = await scratch(c, 'rows')
      await s.exec(`CREATE TABLE ${q} (id int PRIMARY KEY, name varchar(50) DEFAULT 'new', qty int)`,
        `INSERT INTO ${q} VALUES (1,'100%',5),(2,'a_b',5),(3,'it''s | x',NULL),(4,'Дори',1)`,
        'CREATE TABLE nokey (a int, b int)', 'CREATE TABLE uniq (a int NOT NULL, b int)', 'CREATE UNIQUE INDEX uniq_a ON uniq (a)')
    })
    after(() => s.done())

    test('pages, sorts with the key as tie breaker, counts', async () => {
      const r = await read({ limit: 2, orderBy: [{ column: 'qty', dir: 'desc' }], where: 'qty IS NOT NULL -- note' })
      assert.deepEqual(r.rows.map((x) => x[0]), ['1', '2']); assert.equal(r.total, 3); assert.deepEqual(r.keyColumns, ['id'])
      assert.deepEqual((await read({ orderText: 'ORDER BY id DESC;' })).rows.map((x) => x[0]), ['4', '3', '2', '1'])
    })
    test('search takes % _ | and quotes literally', async () => {
      for (const [text, id] of [['0%', '1'], ['a_', '2'], ["'s | ", '3'], ['дори', '4']]) {
        const r = await read({ search: text })
        assert.deepEqual(r.rows.map((x) => x[0]), [id], text)
        assert.deepEqual((await s.db.query(r.sql)).rows.map((x) => x[0]), [id], `open in console: ${text}`)
      }
    })
    test('which columns identify a row', async () => {
      assert.deepEqual(keyColumnsOf(await tableStructure(s.db, s.schema, 'nokey')), [])
      assert.deepEqual(keyColumnsOf(await tableStructure(s.db, s.schema, 'uniq')), ['a'])
    })
    test('applies edits, NULL and DEFAULT together; the preview is the same SQL', async () => {
      const changes: TableChanges = {
        updates: [{ key: { id: '1' }, set: { name: "o'k \\ x", qty: null } }, { key: { id: '2' }, set: { name: { default: true as const } } }],
        deletes: [{ key: { id: '4' } }], inserts: [{ id: '10', name: 'ten' }, { id: '11' }]
      }
      const preview = previewChanges(c.type, await cols(), s.schema, 'Item s', changes)
      assert.equal(preview.length, 5)
      assert.deepEqual(await applyChanges(s.db, await cols(), s.schema, 'Item s', changes), { updated: 2, deleted: 1, inserted: 2 })
      const after1 = (await read()).rows
      assert.deepEqual(after1, [['1', "o'k \\ x", null], ['2', 'new', '5'], ['3', "it's | x", null], ['10', 'ten', null], ['11', 'new', null]])
      await s.exec(`DELETE FROM ${q}`, `INSERT INTO ${q} VALUES (1,'100%',5),(2,'a_b',5),(3,'it''s | x',NULL),(4,'Дори',1)`, ...preview.map((x) => x.replace(/;$/, '')))
      assert.deepEqual((await read()).rows, after1)
      assert.equal(await readCell(s.db, c.type, await cols(), s.schema, 'Item s', 'name', { id: '1' }), "o'k \\ x")
    })
    test('saves the same value again without an error, and nothing when one change fails', async () => {
      await applyChanges(s.db, await cols(), s.schema, 'Item s', { updates: [{ key: { id: '10' }, set: { name: 'ten' } }], deletes: [], inserts: [] })
      await assert.rejects(applyChanges(s.db, await cols(), s.schema, 'Item s', { updates: [{ key: { id: '10' }, set: { name: 'X' } }], deletes: [{ key: { id: '999' } }], inserts: [] }), /no longer exists/)
      assert.equal(await readCell(s.db, c.type, await cols(), s.schema, 'Item s', 'name', { id: '10' }), 'ten')
    })
    test('a "?" in the condition does not take the place of the searched text', async () => {
      const r = await read({ where: "name <> '?'", search: "it's" })
      assert.deepEqual(r.rows.map((x) => x[0]), ['3'])
    })
    test('bytes and bits survive being written back, also as a key', { skip: c.type === 'postgres' }, async () => {
      await s.exec('CREATE TABLE bin (id binary(16) PRIMARY KEY, data blob, flags bit(8), name varchar(20))', "INSERT INTO bin VALUES (UNHEX('00112233445566778899AABBCCDDEEFF'), UNHEX('89504E47FF'), b'101', 'a'), (UNHEX('10112233445566778899AABBCCDDEEFF'), '0x41', b'1', 'b')")
      const t = await tableStructure(s.db, s.schema, 'bin')
      const r = await readRows(s.db, t, { schema: s.schema, table: 'bin', limit: 9, offset: 0, count: false })
      assert.deepEqual(r.rows[0], ['0x00112233445566778899aabbccddeeff', '0x89504e47ff', '5', 'a'])
      assert.equal(r.rows[1][1], '0x30783431', 'bytes that spell 0x41 are shown as bytes')
      const copy = (id: string, row: typeof r.rows[0]) => ({ id, data: row[1], flags: row[2], name: 'copy' })
      await applyChanges(s.db, t.columns, s.schema, 'bin', { updates: [{ key: { id: r.rows[0][0] }, set: { name: 'changed', flags: '7' } }], deletes: [], inserts: [copy('0x20112233445566778899aabbccddeeff', r.rows[0]), copy('0x30112233445566778899aabbccddeeff', r.rows[1])] })
      const after1 = (await s.db.query(`SELECT HEX(id), HEX(data), flags+0, name FROM ${s.schema}.bin ORDER BY id`)).rows
      assert.deepEqual(after1.map((x) => x.slice(1)), [['89504E47FF', '7', 'changed'], ['30783431', '1', 'b'], ['89504E47FF', '5', 'copy'], ['30783431', '1', 'copy']])
    })
    test('read-only connections refuse', async () => {
      const ro = createDb({ ...c, readOnly: true })
      await assert.rejects(applyChanges(ro, await cols(), s.schema, 'Item s', { updates: [], deletes: [{ key: { id: '1' } }], inserts: [] }), /Read-only/)
      await ro.close()
    })
  })
}
