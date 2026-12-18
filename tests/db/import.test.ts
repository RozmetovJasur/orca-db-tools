import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createDb } from '../../src/conn'
import { addChunk, discardUploads, previewImport, runImport, runScript } from '../../src/import'
import type { JobContext } from '../../src/jobs'
import type { ImportOptions, ImportTarget } from '../../src/protocol'
import { qualified } from '../../src/sqltext'
import { available, MY, PG, scratch } from './env'

const ctx = (): JobContext => ({ signal: new AbortController().signal, progress() {} })
let n = 0
const upload = async (data: string | Buffer, pieces = 1): Promise<string> => {
  const id = `import-${process.pid}-${++n}`
  const buf = Buffer.from(data)
  const size = Math.ceil(buf.length / pieces)
  for (let i = 0; i < pieces; i++) await addChunk(id, buf.subarray(i * size, (i + 1) * size).toString('base64'), i === 0)
  return id
}
const opts: ImportOptions = { header: true }

for (const c of [PG, MY]) {
  const pg = c.type === 'postgres'
  const up = await available(c)
  describe(`import: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    const q = (t: string) => qualified(c.type, s.schema, t)
    const rows = async (t: string, cols = '*') => (await s.db.query(`SELECT ${cols} FROM ${q(t)} ORDER BY 1`)).rows
    const existing = (table: string, columns: string[], truncate = false): ImportTarget => ({ type: 'existing', schema: s.schema, table, mapping: columns.map((column, field) => ({ field, column })), truncate })
    before(async () => { s = await scratch(c, 'import') })
    after(async () => { await s.done(); await discardUploads() })

    test('preview guesses the delimiter, strips a BOM, reads windows-1251, suggests types', async () => {
      const text = '\ufeffid;name;price;day;at;ok;zip;big\n1;Анна;1.50;2024-01-31;2024-01-31 10:00:00;true;007;12345678901\n2;Bob;2;2024-02-01;2024-02-01T10:00:00Z;false;010;5\n3;;;;;;;\n'
      const pv = await previewImport(await upload(text), opts)
      assert.equal(pv.delimiter, ';')
      assert.deepEqual(pv.fields, ['id', 'name', 'price', 'day', 'at', 'ok', 'zip', 'big'])
      assert.deepEqual(pv.suggestedTypes, ['integer', 'text', 'numeric', 'date', 'timestamptz', 'boolean', 'text', 'bigint'])
      assert.equal(pv.rows.length, 3); assert.deepEqual(pv.rows[2], ['3', null, null, null, null, null, null, null])
      assert.equal(pv.bytes, Buffer.byteLength(text))
    })
    test('preview of windows-1251 text and of a file split in the middle of a letter', async () => {
      const win = Buffer.concat([Buffer.from('a\tb\n1\t'), Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), Buffer.from('\n')])
      const pv = await previewImport(await upload(win), opts)
      assert.deepEqual(pv.rows, [['1', 'Привет']]); assert.equal(pv.delimiter, '\t')
      const pv2 = await previewImport(await upload('a,b\n1,Привет мир 😀\n', 3), opts)
      assert.deepEqual(pv2.rows, [['1', 'Привет мир 😀']])
      assert.deepEqual((await previewImport(await upload('1,2\n3,4\n'), { header: false })).fields, ['column_1', 'column_2'])
    })

    test('quotes, doubled quotes, embedded newlines, CRLF, NULL rules, partial and reordered mapping', async () => {
      await s.exec(pg ? 'CREATE TABLE t1 (id int, name text, note text, n int, extra text)' : 'CREATE TABLE t1 (id int, name text, note text, n int, extra text)')
      const csv = 'n,id,note\r\n5,1,"say ""hi""\r\nsecond line, with comma"\r\n,2,\r\n7,3,""\r\n\r\n8,4,NULL\r\n'
      const r = await runImport(s.db, await upload(csv), { header: true, nullText: '' }, { type: 'existing', schema: s.schema, table: 't1', mapping: [{ field: 1, column: 'id' }, { field: 2, column: 'note' }, { field: 0, column: 'n' }], truncate: false }, ctx())
      assert.equal(r.rows, 4)
      assert.deepEqual(await rows('t1', 'id, note, n, extra'), [['1', 'say "hi"\r\nsecond line, with comma', '5', null], ['2', null, null, null], ['3', '', '7', null], ['4', 'NULL', '8', null]])
      // Without a NULL text an empty text is text
      await s.db.query(`DELETE FROM ${q('t1')}`)
      await runImport(s.db, await upload('id,note,n\n1,,\n'), { header: true }, existing('t1', ['id', 'note', 'n']), ctx())
      assert.deepEqual(await rows('t1', 'id, note, n'), [['1', '', null]])
      // With a NULL text, an unquoted empty text stays empty and the NULL text becomes NULL
      await s.db.query(`DELETE FROM ${q('t1')}`)
      await runImport(s.db, await upload('id,note,n\n1,,\n2,NULL,NULL\n3,"NULL",1\n'), { header: true, nullText: 'NULL' }, existing('t1', ['id', 'note', 'n']), ctx())
      assert.deepEqual(await rows('t1', 'id, note, n'), [['1', '', null], ['2', null, null], ['3', 'NULL', '1']])
    })

    test('new table: created from the suggested types, then filled', async () => {
      const csv = 'id,name,price,day,at,ok,big\n1,Анна,1.50,2024-01-31,2024-01-31 10:00:00,true,12345678901\n2,,2,2024-02-01,2024-02-01 11:30:00,false,5\n'
      const id = await upload(csv)
      const pv = await previewImport(id, opts)
      const r = await runImport(s.db, id, { ...opts, nullText: '' }, { type: 'new', schema: s.schema, table: 'made', columns: pv.fields.map((name, field) => ({ field, name, type: pv.suggestedTypes[field] })) }, ctx())
      assert.equal(r.rows, 2)
      assert.deepEqual(await rows('made', 'id, name, price, day, big'), [['1', 'Анна', '1.5000000000'.slice(0, pg ? 4 : 12), '2024-01-31', '12345678901'], ['2', null, pg ? '2' : '2.0000000000', '2024-02-01', '5']].map((x) => x))
      assert.deepEqual((await rows('made', 'ok, id')).sort((a, b) => Number(a[1]) - Number(b[1])).map((x) => x[0]), pg ? ['t', 'f'] : ['1', '0'])
    })

    test('a bad row imports nothing, says which line, and the table stays as it was', async () => {
      await s.exec('CREATE TABLE t2 (id int PRIMARY KEY, v int)', 'INSERT INTO t2 VALUES (100, 1)')
      const lines = Array.from({ length: 1200 }, (_, i) => `${i + 1001},${i + 1}`)
      lines[899] = '1900,abc'
      const bad = lines.join('\n') + '\n'
      for (const truncate of [false, true]) {
        await assert.rejects(runImport(s.db, await upload('id,v\n' + bad), opts, existing('t2', ['id', 'v'], truncate), ctx()),
          (e: Error) => /^Line 901: /.test(e.message) && /abc/.test(e.message) && /Nothing was imported/.test(e.message))
        assert.deepEqual(await rows('t2'), [['100', '1']])
      }
      // A duplicate key inside one batch is found too
      await assert.rejects(runImport(s.db, await upload('id,v\n1,1\n2,2\n1,3\n'), opts, existing('t2', ['id', 'v']), ctx()), /Line 4: /)
      assert.deepEqual(await rows('t2'), [['100', '1']])
      // A row with the wrong number of fields
      await assert.rejects(runImport(s.db, await upload('id,v\n1,1\n2\n'), opts, existing('t2', ['id', 'v']), ctx()), /Line 3: .*1 fields/)
      // A new table that fails is gone again
      await assert.rejects(runImport(s.db, await upload('a\n1\nx\n'), opts, { type: 'new', schema: s.schema, table: 'ghost', columns: [{ field: 0, name: 'a', type: 'integer' }] }, ctx()), /Line 3/)
      assert.equal((await s.db.query(`SELECT count(*) FROM information_schema.tables WHERE table_schema = ${pg ? '$1' : '?'} AND table_name = 'ghost'`, [s.schema])).rows[0][0], '0')
    })

    test('many rows and many columns stay under the parameter limit; truncate replaces', async () => {
      const wide = Array.from({ length: 200 }, (_, i) => `c${i}`)
      await s.exec(`CREATE TABLE wide (${wide.map((x) => `${x} int`).join(', ')})`)
      const body = Array.from({ length: 700 }, (_, r) => wide.map((_, i) => r + i).join(',')).join('\n')
      const w = await runImport(s.db, await upload(wide.join(',') + '\n' + body + '\n'), opts, existing('wide', wide), ctx())
      assert.equal(w.rows, 700)
      assert.equal((await rows('wide', 'count(*)'))[0][0], '700')
      await s.exec('CREATE TABLE tall (a int, b text)')
      const tall = Array.from({ length: 6000 }, (_, i) => `${i},x${i}`).join('\n')
      assert.equal((await runImport(s.db, await upload('a,b\n' + tall), opts, existing('tall', ['a', 'b']), ctx())).rows, 6000)
      assert.equal((await runImport(s.db, await upload('a,b\n1,one\n2,two\n'), opts, existing('tall', ['a', 'b'], true), ctx())).rows, 2)
      assert.deepEqual(await rows('tall'), [['1', 'one'], ['2', 'two']])
    })

    test('scripts: statements run one by one; the first error says which, where and why', async () => {
      const script = `-- comment\nCREATE TABLE s1 (id int, t text);\n${pg ? '\\connect nothing\n' : ''}INSERT INTO s1 VALUES (1, 'a;b'), (2, 'it''s');\n/* block; */ INSERT INTO s1 VALUES (3, NULL);\nSELECT 1;\n`
      const r = await runScript(s.db, await upload(script), s.schema, ctx())
      assert.equal(r.statements, 4)
      assert.deepEqual(await rows('s1'), [['1', 'a;b'], ['2', "it's"], ['3', null]])
      const bad = 'INSERT INTO s1 VALUES (4, \'ok\');\n\n\nINSERT INTO nowhere VALUES (1);\nINSERT INTO s1 VALUES (5, \'never\');\n'
      await assert.rejects(runScript(s.db, await upload(bad), s.schema, ctx()), (e: Error) => /^Statement 2 \(line 4\): /.test(e.message) && /nowhere/.test(e.message))
      assert.deepEqual((await rows('s1', 'id')).map((x) => x[0]), ['1', '2', '3', '4'])
    })
    test('a script bigger than one read is cut at statement ends', async () => {
      await s.exec('CREATE TABLE s2 (id int, t text)')
      const text = Array.from({ length: 3000 }, (_, i) => `INSERT INTO s2 VALUES (${i}, 'row ${i} ${'x'.repeat(400)};');`).join('\n')
      assert.ok(text.length > 1024 * 1024)
      assert.equal((await runScript(s.db, await upload(text), s.schema, ctx())).statements, 3000)
      assert.equal((await rows('s2', 'count(*)'))[0][0], '3000')
    })
    test('pg_dump COPY blocks become INSERTs; MySQL DELIMITER routines run', async () => {
      if (pg) {
        await s.exec('CREATE TABLE c1 (id int, name text, note text)')
        const copyRows = Array.from({ length: 30000 }, (_, i) => `${i + 1000}\tn${i}\tpad ${'y'.repeat(20)}`).join('\n')
        const script = `SET statement_timeout = 0;\nCOPY c1 (id, name, note) FROM stdin;\n1\tAnna\t\\N\n2\ta\\tb\\nc\t\\\\x \\\\N\n3\t\t\n${copyRows}\n\\.\n\nSELECT 1;\nINSERT INTO c1 VALUES (99, 'after', NULL);\n`
        const r = await runScript(s.db, await upload(script), s.schema, ctx())
        assert.equal(r.statements, 4)
        assert.deepEqual((await s.db.query(`SELECT id, name, note FROM ${q('c1')} WHERE id < 10 OR id = 99 ORDER BY id`)).rows,
          [['1', 'Anna', null], ['2', 'a\tb\nc', '\\x \\N'], ['3', '', ''], ['99', 'after', null]])
        assert.equal((await rows('c1', 'count(*)'))[0][0], String(30004))
        await assert.rejects(runScript(s.db, await upload('COPY c1 (id, name) FROM stdin;\n1\tx\ty\n\\.\n'), s.schema, ctx()), /Statement 1 \(line 2\): .*3 values/)
      } else {
        await s.exec('CREATE TABLE c1 (id int)')
        const script = 'DELIMITER $$\nCREATE PROCEDURE add_one(IN x int)\nBEGIN\n  INSERT INTO c1 VALUES (x);\n  INSERT INTO c1 VALUES (x + 1);\nEND $$\nDELIMITER ;\nCALL add_one(5);\n'
        assert.equal((await runScript(s.db, await upload(script), s.schema, ctx())).statements, 2)
        assert.deepEqual(await rows('c1'), [['5'], ['6']])
      }
    })

    test('a transaction the script opened is never committed by us: an error rolls it back and the message says what took effect', async () => {
      await s.exec('CREATE TABLE tx1 (id int PRIMARY KEY)')
      const begin = pg ? 'BEGIN' : 'START TRANSACTION'
      const many = Array.from({ length: 700 }, (_, i) => `INSERT INTO tx1 VALUES (${i + 10});`).join('\n')
      await assert.rejects(runScript(s.db, await upload(`INSERT INTO tx1 VALUES (1);\n${begin};\nINSERT INTO tx1 VALUES (2);\n${many}\nINSERT INTO tx1 VALUES (2);\nINSERT INTO tx1 VALUES (3);\n`), s.schema, ctx()),
        (e: Error) => /^Statement 704 \(line 704\): /.test(e.message) && /open transaction the script began at statement 2 was rolled back/.test(e.message) && /1 earlier statement took effect/.test(e.message))
      assert.deepEqual(await rows('tx1'), [['1']])
      await assert.rejects(runScript(s.db, await upload('INSERT INTO tx1 VALUES (5);\nINSERT INTO tx1 VALUES (1);\n'), s.schema, ctx()), /1 earlier statement took effect/)
      assert.deepEqual(await rows('tx1'), [['1'], ['5']])
      // A transaction left open at the end is not kept either
      await assert.rejects(runScript(s.db, await upload(`${begin};\nINSERT INTO tx1 VALUES (6);\n`), s.schema, ctx()), /never committed/)
      assert.deepEqual(await rows('tx1'), [['1'], ['5']])
      if (!pg) {
        await assert.rejects(runScript(s.db, await upload('SET autocommit = 0;\nINSERT INTO tx1 VALUES (7);\nINSERT INTO tx1 VALUES (8);\nINSERT INTO tx1 VALUES (1);\n'), s.schema, ctx()), /rolled back; 1 earlier statement took effect/)
        assert.deepEqual(await rows('tx1'), [['1'], ['5']])
      }
    })

    test('COPY into a GENERATED ALWAYS identity column', async (t) => {
      if (!pg) return t.skip('PostgreSQL only')
      await s.exec('CREATE TABLE ida (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, v text)')
      await runScript(s.db, await upload('COPY ida (id, v) FROM stdin;\n5\tx\n6\ty\n\\.\n'), s.schema, ctx())
      assert.deepEqual(await rows('ida'), [['5', 'x'], ['6', 'y']])
      await runImport(s.db, await upload('id,v\n9,z\n'), opts, existing('ida', ['id', 'v']), ctx())
      assert.equal((await rows('ida', 'count(*)'))[0][0], '3')
    })

    test('the whole file decides the encoding; bad bytes are never replaced silently', async () => {
      const line = 'plain ascii and Привет,1\n'
      const text = Buffer.from('a,b\n' + line.repeat(60000))
      assert.ok(text.length > 1024 * 1024)
      const data = Buffer.concat([text, Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from(',2\n')])
      await s.exec('CREATE TABLE enc (a text, b int)')
      await runImport(s.db, await upload(data), opts, existing('enc', ['a', 'b'], true), ctx())
      const all = await rows('enc', 'a')
      assert.equal(all.length, 60001)
      assert.ok(all.every((r) => !String(r[0]).includes('\ufffd')))
      assert.ok(all.some((r) => r[0] === 'cafй'), 'read as windows-1251 from the first byte on')
      await assert.rejects(runImport(s.db, await upload(data), { ...opts, encoding: 'utf-8' }, existing('enc', ['a', 'b']), ctx()), /first bad byte is on line 60002/)
      assert.equal((await rows('enc', 'count(*)'))[0][0], '60001')
    })

    test('a script is never guessed: a bad byte stops it before anything runs, with its line', async () => {
      await s.exec('CREATE TABLE enc2 (t text)')
      const data = Buffer.concat([Buffer.from("INSERT INTO enc2 VALUES ('Привет');\nINSERT INTO enc2 VALUES ('caf"), Buffer.from([0xe9]), Buffer.from("');\n")])
      await assert.rejects(runScript(s.db, await upload(data), s.schema, ctx()), /not valid UTF-8: the first bad byte is on line 2\. Nothing was run/)
      assert.equal((await rows('enc2', 'count(*)'))[0][0], '0')
      await runScript(s.db, await upload("INSERT INTO enc2 VALUES ('Привет 😀');\n"), s.schema, ctx())
      assert.deepEqual(await rows('enc2'), [['Привет 😀']])
    })

    test('script messages say only what is true: a finished transaction is not rolled back, work the script undid is not counted', async () => {
      await s.exec('CREATE TABLE tx2 (id int PRIMARY KEY)')
      const begin = pg ? 'BEGIN' : 'SET AUTOCOMMIT=0'
      // A /*! … */ comment is a statement only to MySQL
      await assert.rejects(runScript(s.db, await upload(`${begin};\nINSERT INTO tx2 VALUES (1);\nCOMMIT;\n/*!40101 SET @x = 1 */;\nINSERT INTO tx2 VALUES (1);\n`), s.schema, ctx()),
        (e: Error) => e.message.startsWith(`Statement ${pg ? 4 : 5} `) && !/rolled back/.test(e.message) && e.message.endsWith(`${pg ? 3 : 4} earlier statements took effect`))
      assert.deepEqual(await rows('tx2'), [['1']])
      await assert.rejects(runScript(s.db, await upload(`${pg ? 'BEGIN' : 'START TRANSACTION'};\nSAVEPOINT a;\nINSERT INTO tx2 VALUES (20);\nROLLBACK TO SAVEPOINT a;\nCOMMIT;\nINSERT INTO tx2 VALUES (1);\n`), s.schema, ctx()),
        (e: Error) => /Statement 6/.test(e.message) && /rolled some work back itself/.test(e.message) && !/took effect/.test(e.message))
      assert.deepEqual(await rows('tx2'), [['1']])
    })

    test('MySQL: a batch the server took back is not reported as saved (lost connection, deadlock)', async (t) => {
      if (pg) return t.skip('MySQL only')
      await s.exec('CREATE TABLE lostt (id int PRIMARY KEY)')
      const rows = async () => (await s.db.query(`SELECT count(*) FROM ${s.schema}.lostt`)).rows[0][0]
      const marker = `lost_${process.pid}`
      const run = runScript(s.db, await upload(`INSERT INTO lostt VALUES (1);\nINSERT INTO lostt VALUES (2);\nINSERT INTO lostt SELECT 3 + sleep(20) /* ${marker} */;\n`), s.schema, ctx())
      const failed = assert.rejects(run, (e: Error) => /^Statement 3 /.test(e.message) && /Statements 1 to 2 were rolled back by the server too; 0 earlier statements took effect$/.test(e.message))
      for (let i = 0; i < 100; i++) {
        const p = (await s.db.query(`SELECT ID FROM information_schema.PROCESSLIST WHERE INFO LIKE '%${marker}%' AND INFO NOT LIKE '%PROCESSLIST%'`)).rows[0]
        if (p) { await s.db.query(`KILL ${p[0]}`); break }
        await new Promise((r) => setTimeout(r, 50))
      }
      await failed
      assert.equal(await rows(), '0')
      // The other session has written more, so the server picks the script as the victim of the deadlock
      const other = await s.db.session()
      await other.begin()
      await other.query(`INSERT INTO ${s.schema}.lostt VALUES ${Array.from({ length: 200 }, (_, i) => `(${i + 100})`).join(',')}`)
      const second = assert.rejects(runScript(s.db, await upload('INSERT INTO lostt VALUES (1);\nINSERT INTO lostt VALUES (2);\nINSERT INTO lostt VALUES (100);\n'), s.schema, ctx()), (e: Error) => /deadlock/i.test(e.message) && /0 earlier statements took effect$/.test(e.message))
      for (let i = 0; i < 100; i++) {
        if (Number((await s.db.query("SELECT count(*) FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'")).rows[0][0])) break
        await new Promise((r) => setTimeout(r, 50))
      }
      await other.query(`INSERT INTO ${s.schema}.lostt VALUES (2)`)
      await second
      await other.end('rollback'); await other.close()
      assert.equal(await rows(), '0')
    })
    test('work committed by the way (DDL, a second START TRANSACTION, COMMIT AND CHAIN) is reported as saved', async () => {
      await s.exec('CREATE TABLE impl (id int PRIMARY KEY)')
      const ids = async () => (await s.db.query(`SELECT id FROM ${s.schema}.impl ORDER BY id`)).rows.map((r) => Number(r[0]))
      const go = async (text: string) => { let m = ''; await runScript(s.db, await upload(text), s.schema, ctx()).catch((e: Error) => { m = e.message }); return m }
      assert.match(await go('START TRANSACTION;\nINSERT INTO impl VALUES (1);\nCOMMIT AND CHAIN;\nINSERT INTO impl VALUES (2);\nINSERT INTO impl VALUES (1);\n'), /began at statement 3 was rolled back; 3 earlier statements took effect$/)
      assert.deepEqual(await ids(), [1])
      if (pg) return
      assert.match(await go('START TRANSACTION;\nINSERT INTO impl VALUES (10);\nCREATE TABLE impl (x int);\n'), /^Statement 3 .*2 earlier statements took effect$/s)
      assert.deepEqual(await ids(), [1, 10])
      assert.match(await go('START TRANSACTION;\nINSERT INTO impl VALUES (20);\nSTART TRANSACTION;\nINSERT INTO impl VALUES (21);\nINSERT INTO impl VALUES (1);\n'), /began at statement 3 was rolled back; 2 earlier statements took effect$/)
      assert.deepEqual(await ids(), [1, 10, 20])
    })
    test('PostgreSQL: a COPY that fails leaves none of its rows', async (t) => {
      if (!pg) return t.skip('PostgreSQL only')
      await s.exec('CREATE TABLE copyt (id int PRIMARY KEY)')
      const lines = [...Array.from({ length: 1200 }, (_, i) => String(i)), '5']
      await assert.rejects(runScript(s.db, await upload(`CREATE TABLE copy_before (a int);\nCOPY copyt (id) FROM stdin;\n${lines.join('\n')}\n\\.\n`), s.schema, ctx()), /^Error: Statement 2 \(line 1203\).*1 earlier statement took effect$/s)
      assert.equal((await s.db.query(`SELECT count(*) FROM ${s.schema}.copyt`)).rows[0][0], '0')
    })
    test('MySQL: a mysqldump-like script runs, and what it committed is reported as committed', async (t) => {
      if (pg) return t.skip('MySQL only')
      const dump = [
        '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;', '/*!40101 SET NAMES utf8mb4 */;', '/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;',
        'SET @@SESSION.SQL_LOG_BIN= 0;', 'DROP TABLE IF EXISTS dumpt;', 'CREATE TABLE dumpt (id int PRIMARY KEY, v text);',
        'LOCK TABLES `dumpt` WRITE;', '/*!40000 ALTER TABLE `dumpt` DISABLE KEYS */;', "INSERT INTO `dumpt` VALUES (1,'a'),(2,'b');", "INSERT INTO `dumpt` VALUES (3,'c');",
        '/*!40000 ALTER TABLE `dumpt` ENABLE KEYS */;', 'UNLOCK TABLES;', 'SET autocommit=0;', "INSERT INTO dumpt VALUES (4,'d');", 'COMMIT;', 'SET autocommit=1;',
        "INSERT INTO dumpt VALUES (5,'e');", '/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;', '/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;', ''
      ].join('\n')
      await runScript(s.db, await upload(dump), s.schema, ctx())
      assert.deepEqual((await rows('dumpt', 'id')).map((r) => r[0]), ['1', '2', '3', '4', '5'])
      // What was committed before the failing statement stays, also when autocommit was switched on in between
      await assert.rejects(runScript(s.db, await upload("INSERT INTO dumpt VALUES (10,'x');\nSET autocommit = 1;\nINSERT INTO dumpt VALUES (10,'y');\n"), s.schema, ctx()),
        (e: Error) => e.message.startsWith('Statement 3 ') && e.message.endsWith('2 earlier statements took effect'))
      assert.deepEqual((await rows('dumpt', 'id')).map((r) => r[0]), ['1', '2', '3', '4', '5', '10'])
      await assert.rejects(runScript(s.db, await upload("INSERT INTO dumpt VALUES (11,'x');\nINSERT INTO dumpt VALUES (11,'y');\n"), s.schema, ctx()), /1 earlier statement took effect/)
      assert.ok((await rows('dumpt', 'id')).some((r) => r[0] === '11'))
    })

    test('a bad COPY row inside a transaction reports the real error', async (t) => {
      if (!pg) return t.skip('PostgreSQL only')
      await s.exec('CREATE TABLE cp (id int PRIMARY KEY)')
      await assert.rejects(runScript(s.db, await upload('BEGIN;\nCOPY cp (id) FROM stdin;\n1\n1\n\\.\nCOMMIT;\n'), s.schema, ctx()),
        (e: Error) => /duplicate key/.test(e.message) && !/aborted/.test(e.message) && /Statement 2 \(line 4\)/.test(e.message))
      assert.deepEqual(await rows('cp'), [])
    })

    test('MySQL: TIMESTAMP values keep the server zone; only values with an offset are converted into it', async (t) => {
      if (pg) return t.skip('MySQL only')
      await s.exec('CREATE TABLE zt (id int, a timestamp NULL, b datetime NULL)')
      const old = (await s.db.query('SELECT @@global.time_zone')).rows[0][0]!
      await s.db.query("SET GLOBAL time_zone = '+03:00'")
      const db2 = createDb(c)
      try {
        const csv = 'id,a,b\n1,2024-01-31T10:00:00+05:00,2024-01-31 10:00:00Z\n2,2024-01-31 10:00:00,2024-01-31 10:00:00\n'
        await runImport(db2, await upload(csv), opts, existing('zt', ['id', 'a', 'b']), ctx())
        assert.deepEqual((await db2.query(`SELECT id, a, b FROM ${q('zt')} ORDER BY id`)).rows,
          [['1', '2024-01-31 08:00:00', '2024-01-31 13:00:00'], ['2', '2024-01-31 10:00:00', '2024-01-31 10:00:00']])
      } finally { await s.db.query(`SET GLOBAL time_zone = '${old}'`); await db2.close() }
    })

    test('time zone offsets: kept for timestamptz in PostgreSQL, converted to UTC in MySQL', async () => {
      const id = await upload('ts\n2024-01-31T10:00:00+05:00\n2024-01-31 10:00:00Z\n')
      const pv = await previewImport(id, opts)
      assert.deepEqual(pv.suggestedTypes, ['timestamptz'])
      await runImport(s.db, id, opts, { type: 'new', schema: s.schema, table: 'zones', columns: [{ field: 0, name: 'ts', type: pv.suggestedTypes[0] }] }, ctx())
      const utc = pg ? "to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')" : "DATE_FORMAT(ts, '%Y-%m-%d %H:%i:%s')"
      assert.deepEqual((await s.db.query(`SELECT ${utc} FROM ${q('zones')} ORDER BY 1`)).rows, [['2024-01-31 05:00:00'], ['2024-01-31 10:00:00']])
      if (pg) assert.match((await s.db.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'zones'`, [s.schema])).rows[0][0]!, /with time zone/)
    })

    test('read-only connections refuse at once; bad ids and missing uploads are explained', async () => {
      const ro = createDb({ ...c, readOnly: true })
      try {
        const id = await upload('a\n1\n')
        await assert.rejects(runImport(ro, id, opts, existing('t1', ['id']), ctx()), /^Error: Read-only connection: /)
        await assert.rejects(runScript(ro, id, null, ctx()), /^Error: Read-only connection: /)
      } finally { await ro.close() }
      await assert.rejects(addChunk('../etc/passwd', '', true), /not valid/)
      await assert.rejects(addChunk('short', '', true), /not valid/)
      await assert.rejects(previewImport('nothing-here-1', opts), /upload it again/)
      await assert.rejects(addChunk('later-chunk-1', 'AAAA', false), /did not start/)
    })

    test('cancel stops an import and rolls it back', async () => {
      await s.exec('CREATE TABLE t3 (a int)')
      const ac = new AbortController()
      const big = 'a\n' + Array.from({ length: 200000 }, (_, i) => i).join('\n')
      const run = runImport(s.db, await upload(big), opts, existing('t3', ['a']), { signal: ac.signal, progress: (done) => { if (done >= 1000) ac.abort() } })
      await assert.rejects(run, (e: Error) => e.name === 'AbortError' || /cancel/i.test(e.message))
      assert.equal((await rows('t3', 'count(*)'))[0][0], '0')
    })
  })
}
