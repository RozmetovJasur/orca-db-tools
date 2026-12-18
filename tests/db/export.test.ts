import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { discardExports, keepExport, readExportChunk, runExport } from '../../src/export'
import { addChunk, discardUploads, previewImport, runImport, runScript } from '../../src/import'
import { cancelJob, startJob, waitJob, type JobContext } from '../../src/jobs'
import type { ExportOptions, ExportSource } from '../../src/protocol'
import { ident, qualified } from '../../src/sqltext'
import { available, MY, PG, scratch } from './env'

const ctx = (): JobContext => ({ signal: new AbortController().signal, progress() {} })
const noDdl = async (): Promise<string> => { throw new Error('no ddl expected') }
const read = async (file: string): Promise<string> => {
  const parts: Buffer[] = []
  for (let off = 0; ;) {
    const r = await readExportChunk(file, off)
    parts.push(Buffer.from(r.base64, 'base64'))
    if (r.next === null) break
    off = r.next
  }
  return Buffer.concat(parts).toString('utf8')
}
let uploads = 0
const upload = async (text: string): Promise<string> => {
  const id = `upload-${process.pid}-${++uploads}`
  await addChunk(id, Buffer.from(text).toString('base64'), true)
  return id
}

let home = ''

const ROWS: Array<[string, string | null, string | null, string | null, string | null, string | null, string | null, string | null, string | null, string | null]> = [
  // id, note, n, big, flag, doc, d, ts, bin, f
  ['1', 'plain', '1.5000000000', '9223372036854775807', '1', '{"a": [1, 2, {"b": null}]}', '2024-02-29', '2024-02-29 13:14:15', 'deadbeef00ff', '0.1'],
  ['2', null, null, null, null, null, null, null, null, null],
  ['3', '', '0.0000000000', '0', '0', '[]', '1999-12-31', '1999-12-31 23:59:59', '', '-2.5'],
  ['4', 'He said "hi"', '-12345678901234567890.1234567890', '-1', '1', '"text"', '2000-01-01', '2000-01-01 00:00:00', '00', '1e-7'],
  ['5', 'line1\nline2\r\nline3', null, null, null, null, null, null, null, null],
  ['6', 'a,b;c\td|e', null, null, null, null, null, null, null, null],
  ['7', 'Привет, мир 😀 ўзбек', null, null, null, null, null, null, null, null],
  ['8', 'NULL', null, null, null, null, null, null, null, null],
  ['9', '  spaced  ', null, null, null, null, null, null, null, null],
  ['10', "back\\slash 'quote' \\N", null, null, null, null, null, null, null, null]
]

// A temp folder of its own: other tests export at the same time
process.env.TMPDIR = mkdtempSync(path.join(os.tmpdir(), 'dbtools-test-'))
process.on('exit', () => rmSync(process.env.TMPDIR as string, { recursive: true, force: true }))

for (const c of [PG, MY]) {
  const pg = c.type === 'postgres'
  const up = await available(c)
  describe(`export: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    let s2: Awaited<ReturnType<typeof scratch>>
    const q = (n: string) => qualified(c.type, s.schema, n)
    const cols = 'id, note, n, big, flag, doc, d, ts, f'
    const ddlOf = (name: string) => pg
      ? `CREATE TABLE ${ident(c.type, name)} (id bigint PRIMARY KEY, note text, n numeric(30,10), big bigint, flag boolean, doc jsonb, d date, ts timestamp, bin bytea, f double precision)`
      : `CREATE TABLE ${ident(c.type, name)} (id bigint PRIMARY KEY, note text, n decimal(30,10), big bigint, flag tinyint(1), doc json, d date, ts datetime, bin blob, f double)`
    const fill = async (name: string) => {
      for (const r of ROWS) {
        const p = pg ? r.map((v, i) => (i === 4 && v !== null ? (v === '1' ? 'true' : 'false') : i === 8 && v !== null ? `\\x${v}` : v)) : r
        await s.db.query(`INSERT INTO ${q(name)} VALUES (${pg ? p.map((_, i) => `$${i + 1}`).join(',') : '?,?,?,?,?,?,?,?,UNHEX(?),?'})`, p)
      }
    }
    const dump = async (t: string, columns = cols) => (await s.db.query(`SELECT ${columns} FROM ${q(t)} ORDER BY id`)).rows
    const exp = (source: ExportSource, options: ExportOptions, ddl: (schema: string, name: string) => Promise<string> = noDdl) => runExport(s.db, source, options, ctx(), ddl)
    const table = (t: string, extra: Partial<Extract<ExportSource, { type: 'table' }>> = {}): ExportSource => ({ type: 'table', schema: s.schema, table: t, ...extra })

    before(async () => {
      home = mkdtempSync(path.join(os.tmpdir(), 'dbtools-home-'))
      process.env.HOME = home
      s = await scratch(c, 'export')
      s2 = await scratch(c, 'export2')
      await s.exec(ddlOf('src'), ddlOf('dst'))
      await fill('src')
    })
    after(async () => { rmSync(home, { recursive: true, force: true }); await s.done(); await s2.done(); await discardExports(); await discardUploads() })

    const roundTrip = async (nullText: string | undefined, delimiter?: string) => {
      await s.db.query(`DELETE FROM ${q('dst')}`)
      const r = await exp(table('src', { columns: cols.split(', ') }), { format: 'csv', nullText, delimiter })
      assert.equal(r.rows, ROWS.length)
      const id = await upload(await read(r.file))
      const opts = { header: true, nullText: nullText ?? '', delimiter }
      const pv = await previewImport(id, opts)
      assert.deepEqual(pv.fields, cols.split(', '))
      const n = await runImport(s.db, id, opts, { type: 'existing', schema: s.schema, table: 'dst', mapping: pv.fields.map((column, field) => ({ field, column })), truncate: true }, ctx())
      assert.equal(n.rows, ROWS.length)
      assert.deepEqual(await dump('dst'), await dump('src'))
    }
    test('csv round trip keeps NULL, empty text, quotes, newlines, Cyrillic, emoji, big numbers, json, dates', () => roundTrip(undefined))
    test('csv round trip with a NULL text and with a semicolon delimiter', async () => { await roundTrip('NULL'); await roundTrip('\\N', ';') })

    test('sql-insert (with DDL first) restores every value, binary included', async () => {
      const r = await exp(table('src'), { format: 'sql-insert', batch: 3, withDdl: true }, async () => 'SELECT 42 AS first_statement')
      const text = await read(r.file)
      assert.ok(text.startsWith('SELECT 42 AS first_statement;'))
      assert.equal(text.match(/INSERT INTO/g)!.length, 4)
      const before = await dump('src', `${cols}, ${pg ? "encode(bin, 'hex')" : 'HEX(bin)'}`)
      await s.db.query(`DELETE FROM ${q('src')}`)
      const id = await upload(text)
      assert.equal((await runScript(s.db, id, s.schema, ctx())).statements, 1 + 4)
      assert.deepEqual(await dump('src', `${cols}, ${pg ? "encode(bin, 'hex')" : 'HEX(bin)'}`), before)
    })

    test('sql-update puts values back; a table without a primary key is refused clearly', async () => {
      const r = await exp(table('src', { columns: ['id', 'note', 'n'] }), { format: 'sql-update' })
      const text = await read(r.file)
      assert.match(text, /^UPDATE .* SET .* WHERE .*id.* = 1;/)
      const before = await dump('src', 'id, note, n')
      await s.db.query(`UPDATE ${q('src')} SET note = 'broken', n = 7`)
      await runScript(s.db, await upload(text), s.schema, ctx())
      assert.deepEqual(await dump('src', 'id, note, n'), before)
      await s.exec('CREATE TABLE nokey (a int)')
      await assert.rejects(exp(table('nokey'), { format: 'sql-update' }), /primary key/)
    })

    test('formats: json typed values, jsonl, tsv, markdown, html, xml', async () => {
      const sql = pg
        ? "SELECT 1 AS i, 9007199254740993::bigint AS big, 1.5::numeric AS n, '10.50'::numeric AS price, true AS b, NULL::text AS x, '{\"a\":[1]}'::jsonb AS j, 'a|b\nc <&> \"q\"'::text AS t, 0.5::float8 AS f"
        : "SELECT 1 AS i, 9007199254740993 AS big, 1.5 AS n, 10.50 AS price, 1 AS b, NULL AS x, CAST('{\"a\":[1]}' AS JSON) AS j, 'a|b\nc <&> \"q\"' AS t, 0.5E0 AS f"
      const run = async (format: ExportOptions['format'], extra: Partial<ExportOptions> = {}) => read((await exp({ type: 'query', sql }, { format, ...extra })).file)
      const j = JSON.parse(await run('json'))
      assert.equal(j.length, 1)
      assert.equal(j[0].i, 1); assert.equal(j[0].big, '9007199254740993'); assert.equal(j[0].n, 1.5); assert.equal(j[0].price, '10.50')
      assert.equal(j[0].x, null); assert.deepEqual(j[0].j, { a: [1] }); assert.equal(j[0].t, 'a|b\nc <&> "q"'); assert.equal(j[0].f, 0.5)
      if (pg) assert.equal(j[0].b, true)
      assert.deepEqual(JSON.parse((await run('jsonl')).trim()), j[0])
      // TSV is CSV with a tab: quoted where needed, NULL empty, no backslash escapes
      const tsv = await run('tsv')
      assert.match(tsv, /\t"a\|b\nc <&> ""q"""\t/); assert.match(tsv, /\t\t/); assert.ok(!tsv.includes('\\n'))
      assert.match(await run('markdown'), /\| i \| big .*\n\| --- /)
      assert.match(await run('markdown'), /a\\\|b<br>c/)
      assert.match(await run('html'), /<td>a\|b\nc &lt;&amp;&gt; &quot;q&quot;<\/td>/)
      assert.match(await run('html'), /<em>NULL<\/em>/)
      assert.match(await run('xml'), /<field name="x" null="true"\/>/)
      assert.match(await run('xml'), /c &lt;&amp;&gt; &quot;q&quot;/)
      assert.equal((await run('csv', { header: false })).split('\r\n')[0].startsWith('1,'), true)
      assert.match(await run('csv', { delimiter: ';' }), /^i;big;/)
    })

    test('where, search and order go in; a query must be exactly one SELECT', async () => {
      const f = async (source: ExportSource) => JSON.parse(await read((await exp(source, { format: 'json' })).file)) as Array<{ id: number | string }>
      assert.deepEqual((await f(table('src', { where: 'id > 8', orderText: 'id DESC', columns: ['id'] }))).map((x) => Number(x.id)), [10, 9])
      assert.deepEqual((await f(table('src', { search: 'ПРИВЕТ', columns: ['id'] }))).map((x) => Number(x.id)), [7])
      assert.deepEqual((await f(table('src', { search: '%', columns: ['id'] }))).length, 0)
      assert.deepEqual((await f(table('src', { orderBy: [{ column: 'id', dir: 'desc' }], where: 'id < 4', columns: ['id'] }))).map((x) => Number(x.id)), [3, 2, 1])
      assert.equal((await f({ type: 'query', sql: 'SELECT 1 AS a;' })).length, 1)
      await assert.rejects(exp({ type: 'query', sql: 'SELECT 1; SELECT 2' }, { format: 'csv' }), /exactly one statement/)
      await assert.rejects(exp({ type: 'query', sql: `DELETE FROM ${q('src')}` }, { format: 'csv' }), /returns rows/)
      assert.equal((await dump('src')).length, ROWS.length)
    })

    test('a big table with a composite key is read page by page, in order, with and without a custom sort', async () => {
      await s.exec(
        'CREATE TABLE big (a int, b int, v varchar(20), PRIMARY KEY (a, b))',
        pg ? "INSERT INTO big SELECT g / 100, g % 100, 'v' || g FROM generate_series(1, 4999) g"
          : 'SET SESSION cte_max_recursion_depth = 10000',
        ...(pg ? [] : ["INSERT INTO big WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 4999) SELECT n DIV 100, n % 100, CONCAT('v', n) FROM g"])
      )
      for (const extra of [{}, { orderText: 'b DESC' }, { orderBy: [{ column: 'v', dir: 'asc' as const }] }, { columns: ['v'] }]) {
        const r = await exp(table('big', extra), { format: 'jsonl' })
        const lines = (await read(r.file)).trim().split('\n').map((l) => JSON.parse(l))
        assert.equal(r.rows, 4999); assert.equal(lines.length, 4999)
        assert.equal(new Set(lines.map((l) => l.v)).size, 4999, 'no row twice, none missing')
        if (!('orderText' in extra) && !('orderBy' in extra) && pg === false) assert.equal(lines[0].v, 'v1')
      }
    })

    test('a big export arrives in 512 KiB pieces', async () => {
      const r = await exp({ type: 'query', sql: pg ? "SELECT g, repeat('x', 200) FROM generate_series(1, 10000) g" : `SELECT * FROM ${q('big')} a, ${q('big')} b LIMIT 10000` }, { format: 'csv' })
      assert.ok(r.bytes > 1024 * 1024 / 2 || !pg)
      const first = await readExportChunk(r.file, 0)
      assert.ok(first.next === null || first.next === 512 * 1024)
      assert.equal(Buffer.byteLength(await read(r.file)), r.bytes)
      assert.equal(r.name, 'query.csv'); assert.equal(r.mime, 'text/csv')
    })

    test('dump: parents first, drop, structure, data, sequences; loads into another schema', async () => {
      const defs: Record<string, string[]> = pg
        ? {
            parent: ['CREATE TABLE "parent" (id serial PRIMARY KEY, name text NOT NULL)'],
            child: ['CREATE TABLE "child" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, parent_id integer NOT NULL REFERENCES "parent"(id), note text)'],
            // A foreign key that comes as a statement of its own
            ref: ['CREATE TABLE "ref" (id integer PRIMARY KEY, child_id integer)', 'ALTER TABLE ONLY "ref" ADD CONSTRAINT ref_fk FOREIGN KEY (child_id) REFERENCES "child"(id)']
          }
        : {
            parent: ['CREATE TABLE `parent` (id int AUTO_INCREMENT PRIMARY KEY, name varchar(50) NOT NULL)'],
            child: ['CREATE TABLE `child` (id int AUTO_INCREMENT PRIMARY KEY, parent_id int NOT NULL, note text, FOREIGN KEY (parent_id) REFERENCES `parent`(id))'],
            ref: ['CREATE TABLE `ref` (id int PRIMARY KEY, child_id int, FOREIGN KEY (child_id) REFERENCES `child`(id))']
          }
      // Like the real thing, the stub names the schema
      const ddl = async (schema: string, name: string) => defs[name].map((d) => d.replace(/(TABLE (?:ONLY )?)([`"]\w+[`"])/, (_m, a, t) => `${a}${qualified(c.type, schema, t.slice(1, -1))}`)
        .replace(/REFERENCES ([`"])(\w+)[`"]/, (_m, _q, t) => `REFERENCES ${qualified(c.type, schema, t)}`)).join(';\n') + ';'
      await s.exec(...Object.values(defs).flat())
      await s.exec(
        "INSERT INTO parent (name) VALUES ('Анна 😀'), ('it''s')",
        "INSERT INTO child (parent_id, note) VALUES (1, 'a\nb'), (2, NULL), (2, '')",
        'INSERT INTO ref VALUES (1, 3), (2, 1)'
      )
      const r = await exp({ type: 'dump', schema: s.schema, tables: ['ref', 'child', 'parent'], structure: true, data: true, drop: true }, { format: 'sql-insert' }, ddl)
      const text = await read(r.file)
      assert.equal(r.name, `${s.schema}.sql`)
      assert.ok(text.indexOf('CREATE TABLE "parent"'.replace(/"/g, pg ? '"' : '`')) < text.indexOf(ident(c.type, 'child') + ' ('), 'parent before child')
      assert.ok(!text.includes(s.schema + '"') && !text.includes('`' + s.schema), 'no schema names inside')
      assert.match(text, pg ? /^BEGIN;/m : /FOREIGN_KEY_CHECKS = 0/)
      if (pg) assert.ok(text.lastIndexOf('FOREIGN KEY') > text.lastIndexOf('INSERT INTO'), 'foreign key after the data')
      const id = await upload(text)
      const n = await runScript(s2.db, id, s2.schema, ctx())
      assert.ok(n.statements > 8)
      for (const t of ['parent', 'child', 'ref']) assert.deepEqual((await s2.db.query(`SELECT * FROM ${qualified(c.type, s2.schema, t)} ORDER BY id`)).rows, (await s.db.query(`SELECT * FROM ${q(t)} ORDER BY id`)).rows, t)
      // Counters go on after the loaded rows
      await s2.db.query(`INSERT INTO ${qualified(c.type, s2.schema, 'parent')} (name) VALUES ('new')`)
      assert.equal((await s2.db.query(`SELECT max(id) FROM ${qualified(c.type, s2.schema, 'parent')}`)).rows[0][0], '3')
      // And a second load over the first works because of the DROPs
      await runScript(s2.db, await upload(text), s2.schema, ctx())
    })

    test('TSV written by our export is read back, quotes and backslashes included; a foreign TSV keeps its backslashes', async () => {
      await s.db.query(`DELETE FROM ${q('dst')}`)
      const r = await exp(table('src', { columns: cols.split(', ') }), { format: 'tsv' })
      const id = await upload(await read(r.file))
      const pv = await previewImport(id, { header: true, nullText: '' })
      assert.equal(pv.delimiter, '\t'); assert.deepEqual(pv.fields, cols.split(', '))
      await runImport(s.db, id, { header: true, nullText: '' }, { type: 'existing', schema: s.schema, table: 'dst', mapping: pv.fields.map((column, field) => ({ field, column })), truncate: true }, ctx())
      assert.deepEqual(await dump('dst'), await dump('src'))
      // Windows paths and quotes from another program: read as they are
      await s.exec('CREATE TABLE foreign_tsv (a text, b text)')
      await runImport(s.db, await upload('a\tb\nC:\\temp\\new\t"x y"\n5" pipe\tz\n'), { header: true }, { type: 'existing', schema: s.schema, table: 'foreign_tsv', mapping: [{ field: 0, column: 'a' }, { field: 1, column: 'b' }], truncate: false }, ctx())
      assert.deepEqual((await s.db.query(`SELECT a, b FROM ${q('foreign_tsv')} ORDER BY a`)).rows, [['5" pipe', 'z'], ['C:\\temp\\new', 'x y']])
    })

    test('our CSV and TSV come back exactly for every NULL text, \\N included: quoted \\N is text, bare \\N is NULL', async () => {
      await s.exec('CREATE TABLE odd (id int PRIMARY KEY, v text)', 'CREATE TABLE odd2 (id int PRIMARY KEY, v text)')
      const values = ['tab\there', 'line\nbreak', 'say "hi"', 'back\\slash', 'C:\\temp\\new', '\\N', 'NULL', '', ' ', '\\t', null, 'a,b;c']
      for (const [i, v] of values.entries()) await s.db.query(`INSERT INTO ${q('odd')} VALUES (${pg ? '$1, $2' : '?, ?'})`, [String(i), v])
      for (const format of ['csv', 'tsv'] as const) for (const nullText of ['', '\\N', 'NULL']) {
        await s.db.query(`DELETE FROM ${q('odd2')}`)
        const r = await exp(table('odd'), { format, nullText })
        const id = await upload(await read(r.file))
        await runImport(s.db, id, { header: true, nullText, delimiter: format === 'tsv' ? '\t' : ',' }, { type: 'existing', schema: s.schema, table: 'odd2', mapping: [{ field: 0, column: 'id' }, { field: 1, column: 'v' }], truncate: false }, ctx())
        assert.deepEqual((await s.db.query(`SELECT id, v FROM ${q('odd2')} ORDER BY id`)).rows, (await s.db.query(`SELECT id, v FROM ${q('odd')} ORDER BY id`)).rows, `${format} with NULL text ${JSON.stringify(nullText)}`)
      }
    })

    test('an enum in the key, and a table without a key, give every row exactly once', async () => {
      await s.exec(
        pg ? "CREATE TYPE kind3 AS ENUM ('a', 'b', 'c')" : 'SELECT 1',
        pg ? 'CREATE TABLE ek (m kind3, n int, PRIMARY KEY (m, n))' : "CREATE TABLE ek (m enum('a','b','c'), n int, PRIMARY KEY (m, n))",
        pg ? "INSERT INTO ek SELECT (ARRAY['a','b','c'])[1 + g % 3]::kind3, g FROM generate_series(1, 2700) g" : 'SET SESSION cte_max_recursion_depth = 10000',
        ...(pg ? [] : ["INSERT INTO ek WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 2700) SELECT ELT(1 + n % 3, 'a', 'b', 'c'), n FROM g"]),
        'CREATE TABLE nk (a int, b int)',
        pg ? 'INSERT INTO nk SELECT g % 7, g FROM generate_series(1, 9000) g' : 'SET SESSION cte_max_recursion_depth = 10000',
        ...(pg ? [] : ['INSERT INTO nk WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 9000) SELECT n % 7, n FROM g'])
      )
      const cases: Array<[string, Partial<Extract<ExportSource, { type: 'table' }>>, number]> = [['ek', {}, 2700], ['nk', {}, 9000], ['nk', { orderText: 'a' }, 9000], ['nk', { orderBy: [{ column: 'a', dir: 'desc' }] }, 9000]]
      for (const [t, extra, n] of cases) {
        const r = await exp(table(t, extra), { format: 'jsonl' })
        const lines = (await read(r.file)).trim().split('\n')
        assert.equal(r.rows, n); assert.equal(lines.length, n)
        if (t === 'nk') assert.equal(new Set(lines.map((l) => JSON.parse(l).b)).size, n)
        if (t === 'ek') assert.equal(new Set(lines.map((l) => l)).size, n)
      }
    })

    test('JSON keeps every digit: big integers and inexact numbers are strings, json columns embed their own text', async () => {
      const sql = pg
        ? "SELECT 9007199254740992::bigint AS a, 9007199254740993::bigint AS b, 9007199254740991::bigint AS ok, '1.0000000000000000001'::numeric AS c, '{\"x\": 12345678901234567890,\n \"y\": [1.10]}'::json AS j, '{\"x\": 12345678901234567890}'::jsonb AS jb"
        : "SELECT 9007199254740992 AS a, 9007199254740993 AS b, 9007199254740991 AS ok, 1.0000000000000000001 AS c, CAST('{\"x\": 12345678901234567890, \"y\": [1.10]}' AS JSON) AS j"
      const text = await read((await exp({ type: 'query', sql }, { format: 'json' })).file)
      assert.match(text, /"a":"9007199254740992"/); assert.match(text, /"b":"9007199254740993"/); assert.match(text, /"ok":9007199254740991\b/)
      assert.match(text, /"c":"1\.0000000000000000001"/)
      assert.match(text, /"x": ?12345678901234567890[,}]/); assert.match(text, pg ? /1\.10/ : /1\.1\b/)
      assert.equal(JSON.parse(text).length, 1)
    })

    test('partitions and inheritance: each row once in a dump, a single table shows everything', async (t) => {
      if (!pg) return t.skip('PostgreSQL only')
      await s.exec(
        'CREATE TABLE pt (id int, k int) PARTITION BY RANGE (id)', 'CREATE TABLE pt1 PARTITION OF pt FOR VALUES FROM (0) TO (10)', 'CREATE TABLE pt2 PARTITION OF pt FOR VALUES FROM (10) TO (20)',
        'INSERT INTO pt VALUES (1, 1), (2, 2), (11, 3), (12, 4), (13, 5)',
        'CREATE TABLE par (id int)', 'CREATE TABLE kid () INHERITS (par)', 'INSERT INTO par VALUES (1)', 'INSERT INTO kid VALUES (2), (3)'
      )
      const rowsOf = async (source: ExportSource) => (await exp(source, { format: 'sql-insert' }, async () => '-- ddl')).rows
      assert.equal((await exp(table('pt'), { format: 'csv' })).rows, 5)
      assert.equal((await exp(table('par'), { format: 'csv' })).rows, 3)
      const dumpOf = (tables: string[]): ExportSource => ({ type: 'dump', schema: s.schema, tables, structure: false, data: true, drop: false })
      assert.equal(await rowsOf(dumpOf(['pt', 'pt1', 'pt2', 'par', 'kid'])), 8)
      assert.equal(await rowsOf(dumpOf(['pt'])), 5, 'no partition dumped: the parent carries the rows')
      // A partition that holds rows is not in the list: the parent is dumped with everything, and a listed partition is not written twice
      assert.equal(await rowsOf(dumpOf(['pt', 'pt2'])), 5)
      assert.equal(await rowsOf(dumpOf(['pt2'])), 3)
      assert.equal(await rowsOf(dumpOf(['par'])), 3, 'a child that is not listed: its rows come with the parent')
      assert.equal(await rowsOf(dumpOf(['par', 'kid'])), 3, 'a child that is listed stands for itself')
      // A child in another schema counts as not listed
      await s2.exec(`CREATE TABLE far () INHERITS (${q('par')})`, 'INSERT INTO far VALUES (7)')
      assert.equal(await rowsOf(dumpOf(['par', 'kid'])), 4, 'rows of a child elsewhere come with the parent; the listed child is not written twice')
      assert.equal(await rowsOf(dumpOf(['pt', 'pt1', 'pt2', 'par', 'kid'])), 2 + 3 + 4)
      // A foreign key to a partitioned table does not make it a "child"
      await s.exec('CREATE TABLE ptk (id int PRIMARY KEY) PARTITION BY RANGE (id)', 'CREATE TABLE ptk1 PARTITION OF ptk FOR VALUES FROM (0) TO (100)', 'CREATE TABLE refk (pid int REFERENCES ptk(id))',
        'INSERT INTO ptk VALUES (1), (2)', 'INSERT INTO refk VALUES (1)')
      assert.equal(await rowsOf(dumpOf(['ptk', 'refk'])), 3)
    })

    test('a selected child keeps its own columns; unselected descendants go into their nearest selected parent', async (t) => {
      if (!pg) return t.skip('PostgreSQL only')
      await s.exec(
        'CREATE TABLE base (id int)', 'CREATE TABLE kid1 (extra text) INHERITS (base)', 'CREATE TABLE grand (extra2 int) INHERITS (kid1)', 'CREATE TABLE kid2 () INHERITS (base)',
        "INSERT INTO base VALUES (1)", "INSERT INTO kid1 VALUES (2, 'k1')", "INSERT INTO grand VALUES (3, 'k1', 30)", 'INSERT INTO kid2 VALUES (4)'
      )
      await s2.exec(`CREATE TABLE far2 (z int) INHERITS (${q('kid2')})`, 'INSERT INTO far2 VALUES (5, 9)')
      const ddl = async (_s: string, name: string) => name === 'base' ? 'CREATE TABLE "base" (id int)' : 'CREATE TABLE "kid1" (extra text) INHERITS ("base")'
      const r = await exp({ type: 'dump', schema: s.schema, tables: ['kid1', 'base'], structure: true, data: true, drop: false }, { format: 'sql-insert' }, ddl)
      const text = await read(r.file)
      assert.equal(r.rows, 5)
      assert.match(text, /-- Data of base \(with the rows of tables that are not in this dump: kid2, [^,\n]*far2\)/)
      assert.match(text, /-- Data of kid1 \(with the rows of tables that are not in this dump: grand\)/)
      const to = await scratch(c, 'export4')
      try {
        await runScript(to.db, await upload(text), to.schema, ctx())
        const get = async (sql: string) => (await to.db.query(sql)).rows
        assert.deepEqual(await get(`SELECT id FROM ONLY ${qualified(c.type, to.schema, 'base')} ORDER BY id`), [['1'], ['4'], ['5']])
        assert.deepEqual(await get(`SELECT id, extra FROM ONLY ${qualified(c.type, to.schema, 'kid1')} ORDER BY id`), [['2', 'k1'], ['3', 'k1']])
      } finally { await to.done() }
    })

    test('PostgreSQL bit strings and enum, domain and composite types survive a dump', async (t) => {
      if (!pg) return t.skip('PostgreSQL only')
      await s.exec(
        "CREATE TYPE mood AS ENUM ('sad', 'ok', 'it''s fine')", 'CREATE DOMAIN posint AS integer CHECK (VALUE > 0)', 'CREATE TYPE pair AS (a posint, b mood)',
        `CREATE TYPE "z""q" AS ENUM ('x')`, `CREATE TYPE aa AS (v "z""q")`, "CREATE TYPE unrelated_e AS ENUM ('u')",
        'CREATE TABLE tt (id int PRIMARY KEY, m mood, d posint, c pair, bits bit(5), vb varbit, q aa)',
        "INSERT INTO tt VALUES (1, 'ok', 5, '(3,sad)', B'10101', B'01', '(x)'), (2, NULL, NULL, NULL, NULL, B'', NULL)"
      )
      const ddl = async (schema: string, name: string) => `CREATE TABLE ${ident(c.type, name)} (id int PRIMARY KEY, m ${qualified(c.type, schema, 'mood')}, d ${qualified(c.type, schema, 'posint')}, c ${qualified(c.type, schema, 'pair')}, bits bit(5), vb varbit, q ${qualified(c.type, schema, 'aa')})`
      const ins = await read((await exp(table('tt'), { format: 'sql-insert' })).file)
      assert.match(ins, /B'10101'/); assert.match(ins, /B'01'/)
      const text = await read((await exp({ type: 'dump', schema: s.schema, tables: ['tt'], structure: true, data: true, drop: true }, { format: 'sql-insert' }, ddl)).file)
      assert.ok(text.indexOf('CREATE TYPE "mood"') < text.indexOf('CREATE TYPE "pair"') && text.indexOf('CREATE DOMAIN "posint"') < text.indexOf('CREATE TYPE "pair"'))
      assert.ok(text.indexOf('CREATE TYPE "pair"') < text.indexOf('CREATE TABLE "tt"'))
      assert.ok(text.indexOf('CREATE TYPE "z""q"') < text.indexOf('CREATE TYPE "aa"'))
      assert.ok(!text.includes('unrelated_e'), 'types the tables do not use stay out')
      await runScript(s2.db, await upload(text), s2.schema, ctx())
      const get = async (db: typeof s.db, sch: string) => (await db.query(`SELECT id, m::text, d::text, c::text, bits::text, vb::text, q::text FROM ${qualified(c.type, sch, 'tt')} ORDER BY id`)).rows
      assert.deepEqual(await get(s2.db, s2.schema), await get(s.db, s.schema))
      await runScript(s2.db, await upload(text), s2.schema, ctx())
    })

    test('MySQL: id 0 stays 0 and binary values that look like text stay exact through a dump', async (t) => {
      if (pg) return t.skip('MySQL only')
      await s.exec(
        'CREATE TABLE zero (id int AUTO_INCREMENT PRIMARY KEY, v text)', "SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_AUTO_VALUE_ON_ZERO')", "INSERT INTO zero VALUES (0, 'zero'), (1, 'one')",
        'CREATE TABLE bin (id int PRIMARY KEY, b varbinary(20), c blob)',
        "INSERT INTO bin VALUES (1, '0xcafe', 'plain'), (2, UNHEX('FF00'), NULL), (3, '', '0x'), (4, 'abc', UNHEX('00'))"
      )
      const ddl = async (_s: string, name: string) => name === 'zero' ? 'CREATE TABLE `zero` (id int AUTO_INCREMENT PRIMARY KEY, v text)' : 'CREATE TABLE `bin` (id int PRIMARY KEY, b varbinary(20), c blob)'
      const text = await read((await exp({ type: 'dump', schema: s.schema, tables: ['zero', 'bin'], structure: true, data: true, drop: true }, { format: 'sql-insert' }, ddl)).file)
      assert.match(text, /NO_AUTO_VALUE_ON_ZERO/)
      await runScript(s2.db, await upload(text), s2.schema, ctx())
      const get = async (db: typeof s.db, sch: string) => [(await db.query(`SELECT * FROM ${qualified(c.type, sch, 'zero')} ORDER BY id`)).rows, (await db.query(`SELECT id, HEX(b), HEX(c) FROM ${qualified(c.type, sch, 'bin')} ORDER BY id`)).rows]
      assert.deepEqual(await get(s2.db, s2.schema), await get(s.db, s.schema))
      assert.equal((await get(s2.db, s2.schema))[1][0][1], Buffer.from('0xcafe').toString('hex').toUpperCase())
    })

    test('a dump keeps schema names inside strings and comments, and drops them from object names', async () => {
      const sch = s.schema
      const ddl = async (schema: string, name: string) => pg
        ? `CREATE TABLE ${qualified(c.type, schema, name)} (a text DEFAULT '${sch}.keep', b int) /* ${sch}.note */; COMMENT ON TABLE ${qualified(c.type, schema, name)} IS 'in ${sch}.x'`
        : `CREATE TABLE ${qualified(c.type, schema, name)} (a varchar(40) DEFAULT '${sch}.keep', b int) /* ${sch}.note */ COMMENT = 'in ${sch}.x'`
      const text = await read((await exp({ type: 'dump', schema: sch, tables: ['src'], structure: true, data: false, drop: false }, { format: 'sql-insert' }, ddl)).file)
      assert.ok(text.includes(`'${sch}.keep'`) && text.includes(`'in ${sch}.x'`) && text.includes(`${sch}.note`))
      assert.ok(text.includes(`CREATE TABLE ${ident(c.type, 'src')} (`), 'the name itself is bare')
    })

    test('a big value is not turned into NULL, and INSERT statements are cut by size', async () => {
      await s.exec(pg ? 'CREATE TABLE fat (id int, t text)' : 'CREATE TABLE fat (id int, t longtext, b longblob)',
        pg ? "INSERT INTO fat SELECT g, repeat('y', 300000) FROM generate_series(1, 8) g" : "INSERT INTO fat SELECT 1, REPEAT('y', 300000), REPEAT('z', 300000)",
        ...(pg ? [] : ["INSERT INTO fat SELECT 2, REPEAT('y', 300000), REPEAT('z', 300000)", "INSERT INTO fat SELECT 3, REPEAT('y', 300000), REPEAT('z', 300000)", "INSERT INTO fat SELECT 4, REPEAT('y', 300000), REPEAT('z', 300000)"]))
      const r = await exp(table('fat'), { format: 'sql-insert', batch: 100 })
      const text = await read(r.file)
      assert.ok(text.match(/INSERT INTO/g)!.length >= 2, 'one statement would be too big for the server')
      if (!pg) assert.ok(text.includes('0x' + '7a'.repeat(1000)) && !/, NULL\)/.test(text))
    })

    test('MySQL: a blob bigger than the packet limit (40 MB) is written, not NULL', async (t) => {
      if (pg) return t.skip('MySQL only')
      await s.exec('CREATE TABLE huge (id int, b longblob)', "INSERT INTO huge SELECT 1, REPEAT('x', 41943040)")
      const r = await exp(table('huge'), { format: 'sql-insert' })
      assert.ok(r.bytes > 2 * 41943040 && r.bytes < 2 * 41943040 + 1000, `got ${r.bytes}`)
      const first = Buffer.from((await readExportChunk(r.file, 0)).base64, 'base64').toString()
      assert.match(first, /VALUES\n\(1, 0x78787878/)
    })

    test('cancel stops a running export and leaves no file behind', async () => {
      const sql = pg ? 'SELECT g, md5(g::text) FROM generate_series(1, 50000000) g' : 'SELECT SLEEP(30)'
      const files = () => readdirSync(os.tmpdir()).filter((f) => f.startsWith('dbtools-export-')).flatMap((d) => readdirSync(path.join(os.tmpdir(), d)))
      const before = files().length
      const id = startJob((jc) => runExport(s.db, { type: 'query', sql }, { format: 'csv' }, jc, noDdl))
      await new Promise((r) => setTimeout(r, 700))
      const t = Date.now()
      cancelJob(id)
      assert.equal((await waitJob(id, 20000)).state, 'cancelled')
      assert.ok(Date.now() - t < 10000)
      assert.equal(files().length, before)
    })

    test('the temp folder and its files are private to this user', async () => {
      const dirs = readdirSync(os.tmpdir()).filter((f) => f.startsWith('dbtools-export-')).map((d) => path.join(os.tmpdir(), d))
      assert.ok(dirs.length > 0)
      for (const d of dirs) {
        assert.equal(statSync(d).mode & 0o077, 0)
        for (const f of readdirSync(d)) assert.equal(statSync(path.join(d, f)).mode & 0o077, 0)
      }
    })

    test('keepExport copies to Downloads under a free, clean name and never overwrites', async () => {
      const r = await exp(table('src', { columns: ['id'] }), { format: 'csv' })
      const a = await keepExport(r.file, 'rows.csv')
      const b = await keepExport(r.file, 'rows.csv')
      const evil = await keepExport(r.file, '../../etc/passwd')
      assert.equal(a.path, path.join(home, 'Downloads', 'rows.csv'))
      assert.equal(b.path, path.join(home, 'Downloads', 'rows (2).csv'))
      assert.equal(path.dirname(evil.path), path.join(home, 'Downloads'))
      assert.equal(readFileSync(a.path, 'utf8'), await read(r.file))
      await assert.rejects(keepExport('nope', 'x'), /expired/)
      await assert.rejects(readExportChunk('nope', 0), /expired/)
    })
  })
}
