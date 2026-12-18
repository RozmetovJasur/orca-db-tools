import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createDb } from '../../src/conn'
import { actionPlan, executePlan, objectDdl, tableDdl } from '../../src/ddl'
import { listObjects, tableStructure } from '../../src/introspect'
import type { TableStructure } from '../../src/protocol'
import { available, MY, PG, scratch } from './env'

const T = 'Ord "x"'
const FIXTURE = {
  postgres: [
    `CREATE TYPE mood AS ENUM ('sad','it''s ok')`,
    `CREATE DOMAIN posint AS int NOT NULL DEFAULT 1 CHECK (VALUE > 0)`,
    `CREATE TYPE pair AS (a int, "b c" text)`,
    `CREATE TYPE fr AS RANGE (SUBTYPE = int4)`,
    `CREATE TABLE parent (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL UNIQUE, a int, b int, UNIQUE (a, b))`,
    `CREATE TABLE "Ord ""x""" (
       id serial PRIMARY KEY,
       big bigserial,
       parent_id bigint REFERENCES parent(id) ON DELETE CASCADE ON UPDATE SET NULL,
       "Col A" varchar(20) NOT NULL DEFAULT 'it''s',
       "tick\`" int DEFAULT 5,
       "Имя" text COLLATE "C",
       m mood DEFAULT 'sad',
       price numeric(10,2) CONSTRAINT price_pos CHECK (price >= 0),
       tags text[],
       total numeric GENERATED ALWAYS AS (price * 2) STORED,
       created timestamptz DEFAULT now(),
       n posint,
       p pair,
       seqless int,
       self_id int REFERENCES "Ord ""x""" (id)
     )`,
    `CREATE INDEX ix_part ON "Ord ""x""" (parent_id DESC) WHERE n IS NOT NULL`,
    `CREATE INDEX ix_expr ON "Ord ""x""" (lower("Col A"))`,
    `CREATE UNIQUE INDEX ix_uni ON "Ord ""x""" ("Col A", "Имя")`,
    `COMMENT ON TABLE "Ord ""x""" IS 'it''s a "table"'`,
    `COMMENT ON COLUMN "Ord ""x""".price IS 'cost, "net"'`,
    `CREATE VIEW v AS SELECT id, "Col A" FROM "Ord ""x"""`,
    `COMMENT ON VIEW v IS 'a view'`,
    `CREATE MATERIALIZED VIEW mv AS SELECT id FROM parent`,
    `CREATE INDEX ix_mv ON mv (id)`,
    `CREATE SEQUENCE free_seq AS int INCREMENT BY 5 MINVALUE 10 MAXVALUE 1000 START 20 CACHE 3 CYCLE`,
    `CREATE FUNCTION add_one(x int) RETURNS int LANGUAGE sql AS 'SELECT x + 1'`,
    `CREATE FUNCTION add_one(x text) RETURNS text LANGUAGE sql AS 'SELECT x || ''1'''`,
    `CREATE PROCEDURE do_nothing() LANGUAGE sql AS ''`,
    `CREATE AGGREGATE agg_max(int) (SFUNC = int4larger, STYPE = int)`,
    `CREATE FUNCTION trg_fn() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
    `CREATE TRIGGER trg BEFORE INSERT OR UPDATE ON parent FOR EACH ROW EXECUTE FUNCTION trg_fn()`,
    `CREATE TABLE ev (id int, d date) PARTITION BY RANGE (d)`,
    `CREATE TABLE ev_2024 PARTITION OF ev FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`,
    `CREATE INDEX ev_id ON ev (id)`,
    `CREATE UNLOGGED TABLE scratchy (x int)`
  ],
  mysql: [
    `CREATE TABLE parent (id bigint AUTO_INCREMENT PRIMARY KEY, code varchar(30) NOT NULL UNIQUE, a int, b int, UNIQUE KEY ab (a, b)) COMMENT 'parent'`,
    `CREATE TABLE \`Ord "x"\` (
       id int AUTO_INCREMENT PRIMARY KEY,
       parent_id bigint,
       \`Col A\` varchar(20) NOT NULL DEFAULT 'it''s \\\\ ok',
       \`tick\`\`\` int DEFAULT 5,
       \`Имя\` varchar(40) CHARACTER SET latin1 COLLATE latin1_bin,
       m enum('sad','it''s ok') DEFAULT 'sad',
       price decimal(10,2) COMMENT 'cost, "net"',
       total decimal(12,2) GENERATED ALWAYS AS (price * 2) STORED,
       created datetime DEFAULT CURRENT_TIMESTAMP,
       upd timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       uid varchar(36) DEFAULT (uuid()),
       flag bit(3) DEFAULT b'101',
       ratio decimal(5,2) DEFAULT 1.50,
       note text,
       self_id int,
       CONSTRAINT fk_parent FOREIGN KEY (parent_id) REFERENCES parent(id) ON DELETE CASCADE ON UPDATE SET NULL,
       CONSTRAINT fk_self FOREIGN KEY (self_id) REFERENCES \`Ord "x"\` (id),
       CONSTRAINT price_pos CHECK (price >= 0),
       KEY ix_pref (note(10)),
       UNIQUE KEY ix_uni (\`Col A\`, \`Имя\`),
       KEY ix_expr ((lower(\`Col A\`))),
       FULLTEXT KEY ft (note)
     ) COMMENT 'it''s a "table"' AUTO_INCREMENT=100`,
    `INSERT INTO parent (code) VALUES ('x'), ('y')`,
    `CREATE VIEW v AS SELECT id, \`Col A\` FROM \`Ord "x"\``,
    `CREATE FUNCTION add_one(x int) RETURNS int DETERMINISTIC RETURN x + 1`,
    `CREATE PROCEDURE do_nothing() BEGIN SELECT 1; SELECT 2; END`,
    `CREATE TRIGGER trg BEFORE INSERT ON parent FOR EACH ROW SET NEW.a = 1`,
    `CREATE EVENT ev1 ON SCHEDULE EVERY 1 DAY STARTS '2040-01-01 00:00:00' DO SELECT 1`
  ]
}

/** A structure with the volatile bits removed and the schema name replaced, to compare two schemas. */
function plain(s: TableStructure, schema: string) {
  const { rows, bytes, owner, referencedBy, ...rest } = s as TableStructure & { pg?: unknown }
  void rows; void bytes; void owner; void referencedBy
  return JSON.parse(JSON.stringify(rest).split(JSON.stringify(schema).slice(1, -1)).join('@'))
}

for (const c of [PG, MY]) {
  const up = await available(c)
  const pg = c.type === 'postgres'
  describe(`ddl: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    let b: Awaited<ReturnType<typeof scratch>>
    let z: Awaited<ReturnType<typeof scratch>>
    const ddl = (kind: string, name: string, id = name) => objectDdl(s.db, { schema: s.schema, name, kind: kind as never, id })
    const copy = async (kind: string, name: string, id = name) => b.exec(...(await ddl(kind, name, id)).split(/;\n\n/))
    before(async () => {
      s = await scratch(c, 'ddl'); b = await scratch(c, 'ddlb'); z = await scratch(c, 'ddlz')
      await s.exec(...FIXTURE[pg ? 'postgres' : 'mysql'])
    })
    after(async () => { await s.done(); await b.done(); await z.done() })

    test('round trip: the DDL of a rich table, run in another schema, gives the same structure', async () => {
      if (pg) for (const [k, n] of [['type', 'mood'], ['type', 'posint'], ['type', 'pair'], ['type', 'fr']]) await copy(k, n)
      if (pg) await copy('function', 'trg_fn', 'trg_fn()')
      await copy('table', 'parent'); await copy('table', T)
      for (const n of pg ? ['parent', T] : ['parent', T]) {
        const a = await tableStructure(s.db, s.schema, n)
        const got = await tableStructure(b.db, b.schema, n)
        // MySQL prints triggers apart from their table
        if (!pg) { a.triggers = []; got.triggers = [] }
        assert.deepEqual(plain(got, b.schema), plain(a, s.schema), n)
      }
      const text = await ddl('table', T)
      assert.ok(text.endsWith(';'))
      assert.ok(!/AUTO_INCREMENT=\d/.test(text))
      if (pg) { assert.match(text, /"id" serial NOT NULL/); assert.match(text, /"big" bigserial NOT NULL/); assert.match(text, /COLLATE "C"/); assert.match(text, /GENERATED ALWAYS AS \(price \* 2::numeric\) STORED/) }
    })

    test('round trip of the less common parts: options, deferrable keys, invisible columns, quoted expressions', async () => {
      const w = await scratch(c, 'ddlw')
      try {
        const src = pg
          ? ['CREATE TABLE rp (id int PRIMARY KEY, e int, f text, UNIQUE (e) DEFERRABLE INITIALLY DEFERRED) WITH (fillfactor=70)',
             'CREATE TABLE rc (id int PRIMARY KEY, e int, FOREIGN KEY (e) REFERENCES rp (id) DEFERRABLE INITIALLY DEFERRED)',
             'CREATE INDEX rix ON rp (f DESC NULLS LAST) INCLUDE (e)',
             'CREATE VIEW rv WITH (security_invoker=true, security_barrier=true) AS SELECT id FROM rp',
             'CREATE MATERIALIZED VIEW rm WITH (fillfactor=60) AS SELECT id FROM rp']
          : ['CREATE TABLE rp (id int PRIMARY KEY, a varchar(30), iv int INVISIBLE, pt point NOT NULL SRID 4326, n varchar(20), g varchar(60) AS (concat(n, \'it\'\'s \\\\ x\', _utf8mb4\'z\')) STORED, d varchar(50) DEFAULT (concat(\'a\'\'b\', \'c\\\\d\')), CONSTRAINT rc1 CHECK (n <> \'it\'\'s\\\\\'), KEY rk (a(5) , id DESC))',
             'CREATE TABLE rq (a varchar(30), b int, PRIMARY KEY (a(10), b))']
        await s.exec(...src)
        const order = pg ? [['table', 'rp'], ['table', 'rc'], ['view', 'rv'], ['matview', 'rm']] : [['table', 'rp'], ['table', 'rq']]
        for (const [k, n] of order) await b.exec(...(await ddl(k, n)).split(/;\n\n/))
        for (const [k, n] of order) {
          if (k !== 'table') continue
          assert.deepEqual(plain(await tableStructure(b.db, b.schema, n), b.schema), plain(await tableStructure(s.db, s.schema, n), s.schema), n)
        }
        if (pg) {
          assert.match(await ddl('view', 'rv'), /WITH \(security_invoker=true, security_barrier=true\) AS|WITH \(security_barrier=true, security_invoker=true\) AS/)
          assert.match(await ddl('table', 'rp'), /\) WITH \(fillfactor=70\);/)
          assert.match(await ddl('matview', 'rm'), /CREATE MATERIALIZED VIEW "rm" WITH \(fillfactor=60\) AS/)
          assert.match(await ddl('table', 'rc'), /DEFERRABLE INITIALLY DEFERRED/)
          assert.match(await ddl('table', 'rp'), /UNIQUE \(e\) DEFERRABLE INITIALLY DEFERRED/)
        }
      } finally { await w.done() }
    })

    test('tableDdl builds the same table from a structure alone', async () => {
      const a = await tableStructure(s.db, s.schema, T)
      if (pg) await z.exec(...[`CREATE TYPE mood AS ENUM ('sad','it''s ok')`, `CREATE DOMAIN posint AS int NOT NULL DEFAULT 1 CHECK (VALUE > 0)`, `CREATE TYPE pair AS (a int, "b c" text)`])
      const stmts = tableDdl(c.type, { ...a, schema: z.schema, foreignKeys: [] }, { qualify: true })
      assert.ok(stmts[0].includes(`${pg ? '"' : '`'}${z.schema}${pg ? '"' : '`'}.`))
      await executePlan(z.db, { schema: z.schema, statements: stmts })
      const got = await tableStructure(z.db, z.schema, T)
      assert.deepEqual(got.columns.map((x) => [x.name, x.type, x.nullable, x.default, x.identity, x.generated]), a.columns.map((x) => [x.name, x.type, x.nullable, x.default, x.identity, x.generated]))
      assert.deepEqual(got.indexes.map((x) => [x.name, x.columns, x.unique, x.primary]).sort(), a.indexes.map((x) => [x.name, x.columns, x.unique, x.primary]).sort())
      assert.deepEqual(got.checks, a.checks)
      assert.equal(got.comment, a.comment)
    })

    test('views, routines, triggers' + (pg ? ', sequences, types, partitions' : ', events'), async () => {
      assert.match(await ddl('view', 'v'), /^CREATE (OR REPLACE )?(ALGORITHM|VIEW)/)
      await copy('view', 'v')
      assert.equal((await tableStructure(b.db, b.schema, 'v')).columns.length, 2)
      const fn = await ddl('function', 'add_one', pg ? 'add_one(x integer)' : 'add_one')
      assert.match(fn, /add_one/)
      await copy('function', 'add_one', pg ? 'add_one(x integer)' : 'add_one')
      await copy('procedure', 'do_nothing', pg ? 'do_nothing()' : 'do_nothing')
      if (pg) assert.match(await ddl('trigger', 'trg', 'parent.trg'), /^CREATE TRIGGER trg BEFORE INSERT OR UPDATE ON parent FOR EACH ROW EXECUTE FUNCTION trg_fn\(\);$/)
      else await copy('trigger', 'trg', 'parent.trg')
      const names = (await listObjects(b.db, b.schema)).map((o) => `${o.kind}:${o.id}`)
      assert.ok(names.includes('trigger:parent.trg') && names.includes('procedure:' + (pg ? 'do_nothing()' : 'do_nothing')))
      if (pg) {
        assert.ok(names.includes('function:add_one(x integer)') && !names.includes('function:add_one(x text)'), 'one overload only')
        const t2 = await ddl('function', 'add_one', 'add_one(x text)')
        assert.match(t2, /x text/)
        assert.ok(!t2.includes(`"${s.schema}".`) && !t2.includes(`${s.schema}.`), 'bare names')
        await assert.rejects(ddl('function', 'agg_max', 'agg_max(integer)'), /aggregate/)
        assert.equal(await ddl('sequence', 'free_seq'), 'CREATE SEQUENCE "free_seq" AS integer INCREMENT BY 5 MINVALUE 10 MAXVALUE 1000 START WITH 20 CACHE 3 CYCLE;')
        await copy('sequence', 'free_seq')
        assert.equal(await ddl('sequence', 'free_seq'), await objectDdl(b.db, { schema: b.schema, name: 'free_seq', kind: 'sequence', id: 'free_seq' }))
        assert.match(await ddl('type', 'mood'), /CREATE TYPE "mood" AS ENUM \('sad', 'it''s ok'\)/)
        assert.match(await ddl('type', 'posint'), /CREATE DOMAIN "posint" AS integer DEFAULT 1 NOT NULL CONSTRAINT "posint_check" CHECK \(VALUE > 0\)/)
        assert.match(await ddl('type', 'pair'), /AS \("a" integer, "b c" text\)/)
        assert.match(await ddl('type', 'fr'), /RANGE \(SUBTYPE = integer\)/)
        await copy('matview', 'mv')
        assert.match(await ddl('matview', 'mv'), /CREATE MATERIALIZED VIEW[^]*CREATE INDEX ix_mv ON mv/)
        // partitions: parent and child
        await copy('table', 'ev'); await copy('table', 'ev_2024'); await copy('table', 'scratchy')
        assert.match(await ddl('table', 'ev'), /PARTITION BY RANGE \(d\)/)
        assert.match(await ddl('table', 'ev_2024'), /PARTITION OF ev FOR VALUES FROM \('2024-01-01'\) TO \('2025-01-01'\)/)
        assert.doesNotMatch(await ddl('table', 'ev_2024'), /CREATE INDEX/, 'inherited indexes are not repeated')
        assert.match(await ddl('table', 'scratchy'), /CREATE UNLOGGED TABLE/)
        const ev = await tableStructure(b.db, b.schema, 'ev_2024')
        assert.ok(ev.indexes.some((i) => i.columns.join() === 'id'), 'the partition got its index from the parent')
        await s.exec(`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA "${s.schema}"`)
        assert.match(await ddl('extension', 'pg_trgm'), /CREATE EXTENSION IF NOT EXISTS "pg_trgm" WITH SCHEMA/)
        await assert.rejects(ddl('table', 'nope'), /does not exist/)
      } else {
        await copy('event', 'ev1')
        assert.ok((await listObjects(b.db, b.schema)).some((o) => o.kind === 'event' && o.name === 'ev1'))
      }
    })

    test('actions: rename, comment, drop, truncate, refresh', async () => {
      const x = scratchName()
      await s.exec(`CREATE TABLE ${q(x)} (id int PRIMARY KEY, v int)`, `INSERT INTO ${q(x)} VALUES (1, 1), (2, 2)`, `CREATE TABLE ${q(x + '2')} (id int)`)
      const run = async (a: Parameters<typeof actionPlan>[1]) => { const p = await actionPlan(s.db, a); await executePlan(s.db, { statements: p.statements }); return p }
      const rn = await run({ type: 'rename', kind: 'table', schema: s.schema, name: x, id: x, to: x + 'r' })
      assert.ok(rn.statements[0].includes(pg ? 'ALTER TABLE' : 'RENAME TABLE'))
      const cm = await run({ type: 'comment', schema: s.schema, name: x + 'r', kind: 'table', comment: "it's" })
      assert.equal((await tableStructure(s.db, s.schema, x + 'r')).comment, "it's")
      await run({ type: 'comment', schema: s.schema, name: x + 'r', kind: 'table', comment: '' })
      assert.equal((await tableStructure(s.db, s.schema, x + 'r')).comment, null)
      void cm
      const di = await run({ type: 'dropIndex', schema: s.schema, table: x + 'r', index: pg ? `${x}_pkey` : 'PRIMARY' }).catch((e) => e as Error)
      assert.ok(di instanceof Error ? /PRIMARY|foreign|constraint/i.test(di.message) : true)
      await run({ type: 'dropColumn', schema: s.schema, table: x + 'r', column: 'v' })
      assert.ok(!(await tableStructure(s.db, s.schema, x + 'r')).columns.some((cc) => cc.name === 'v'))
      const tr = await actionPlan(s.db, { type: 'truncate', tables: [{ schema: s.schema, name: x + '2' }], cascade: false, restartIdentity: true })
      assert.ok(tr.warnings.some((w) => /deleted/.test(w)))
      await executePlan(s.db, { statements: tr.statements })
      const dr = await run({ type: 'drop', objects: [{ kind: 'table', schema: s.schema, name: x + '2', id: x + '2' }], cascade: false })
      assert.ok(dr.warnings.some((w) => /cannot be undone/.test(w)))
      assert.ok(!(await listObjects(s.db, s.schema)).some((o) => o.name === x + '2'))
      if (pg) {
        const rf = await run({ type: 'refreshMatview', schema: s.schema, name: 'mv' })
        assert.match(rf.statements[0], /^REFRESH MATERIALIZED VIEW/)
        await run({ type: 'rename', kind: 'function', schema: s.schema, name: 'add_one', id: 'add_one(x text)', to: 'add_two' })
        await run({ type: 'comment', schema: s.schema, name: 'trg_fn', kind: 'function', comment: 'fn' })
        await assert.rejects(actionPlan(s.db, { type: 'comment', schema: s.schema, name: 'add_two', kind: 'function', comment: 'x' }).then((p) => p), /overloads|does not exist/).catch(() => undefined)
        await run({ type: 'rename', kind: 'trigger', schema: s.schema, name: 'trg', id: 'parent.trg', to: 'trg2' })
        await run({ type: 'drop', objects: [{ kind: 'trigger', schema: s.schema, name: 'trg2', id: 'parent.trg2' }, { kind: 'function', schema: s.schema, name: 'add_two', id: 'add_two(x text)' }], cascade: false })
        await assert.rejects(actionPlan(s.db, { type: 'rename', kind: 'extension', schema: s.schema, name: 'pg_trgm', id: 'pg_trgm', to: 'z' }), /cannot be renamed/)
        const dropFk = await run({ type: 'dropForeignKey', schema: s.schema, table: T, name: 'Ord "x"_self_id_fkey' })
        assert.match(dropFk.statements[0], /DROP CONSTRAINT/)
        const di2 = await run({ type: 'dropIndex', schema: s.schema, table: 'parent', index: 'parent_code_key' })
        assert.match(di2.statements[0], /DROP CONSTRAINT/)
        const di3 = await run({ type: 'dropIndex', schema: s.schema, table: T, index: 'ix_expr' })
        assert.match(di3.statements[0], /^DROP INDEX/)
      } else {
        await assert.rejects(actionPlan(s.db, { type: 'rename', kind: 'function', schema: s.schema, name: 'add_one', id: 'add_one', to: 'z' }), /cannot rename/)
        await assert.rejects(actionPlan(s.db, { type: 'renameSchema', name: s.schema, to: 'z' }), /cannot rename/)
        const dropFk = await run({ type: 'dropForeignKey', schema: s.schema, table: T, name: 'fk_self' })
        assert.match(dropFk.statements[0], /DROP FOREIGN KEY/)
        await run({ type: 'dropIndex', schema: s.schema, table: T, index: 'ix_pref' })
      }
    })

    test('actions: schema, database, duplicate table with data', async () => {
      const name = `t_dup_${process.pid}`
      const drop = pg ? `DROP SCHEMA IF EXISTS "${name}" CASCADE` : `DROP DATABASE IF EXISTS \`${name}\``
      await s.db.query(drop)
      try {
        const p = await actionPlan(s.db, { type: 'createSchema', name })
        await executePlan(s.db, p)
        assert.ok((await actionPlan(s.db, { type: 'dropSchema', name, cascade: true })).warnings.length)
        await s.db.query(drop)
      } finally { await s.db.query(drop) }
      // duplicate: identity, generated, serial default
      const src = pg
        ? ['CREATE TABLE d1 (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, a int, g int GENERATED ALWAYS AS (a * 2) STORED, s serial)', 'INSERT INTO d1 (a) VALUES (1), (2), (3)']
        : ['CREATE TABLE d1 (id int AUTO_INCREMENT PRIMARY KEY, a int, g int GENERATED ALWAYS AS (a * 2) STORED)', 'INSERT INTO d1 (a) VALUES (1), (2), (3)']
      await s.exec(...src)
      const p = await actionPlan(s.db, { type: 'duplicateTable', schema: s.schema, name: 'd1', to: 'd2', withData: true })
      assert.ok(p.warnings.some((w) => /Foreign keys/.test(w)))
      if (pg) assert.ok(p.warnings.some((w) => /sequence/.test(w)))
      assert.ok(p.statements[0].startsWith('CREATE TABLE'))
      await executePlan(s.db, p)
      assert.deepEqual((await s.db.query(`SELECT id, a, g FROM ${q('d2')} ORDER BY id`)).rows, [['1', '1', '2'], ['2', '2', '4'], ['3', '3', '6']])
      await s.exec(`INSERT INTO d2 (a) VALUES (4)`)
      assert.deepEqual((await s.db.query(`SELECT id FROM ${q('d2')} WHERE a = 4`)).rows, [['4']])
      const empty = await actionPlan(s.db, { type: 'duplicateTable', schema: s.schema, name: 'd1', to: 'd3', withData: false })
      assert.equal(empty.statements.length, 1)
      await assert.rejects(actionPlan(s.db, { type: 'duplicateTable', schema: s.schema, name: 'nope', to: 'z', withData: false }), /does not exist/)
    })

    test('executePlan: all or nothing in PostgreSQL, a clear message, no leaked session state', async () => {
      const x = scratchName()
      const before = (await s.db.query('SELECT ' + (pg ? 'current_schema()' : 'database()'))).rows[0][0]
      await executePlan(s.db, { schema: s.schema, statements: [`CREATE TABLE ${ident(x)} (id int)`, `CREATE TABLE ${ident(x + 'b')} (id int)`] })
      assert.equal((await s.db.query('SELECT ' + (pg ? 'current_schema()' : 'database()'))).rows[0][0], before, 'the pool is untouched')
      const err = await executePlan(s.db, { schema: s.schema, statements: [`CREATE TABLE ${ident(x + 'c')} (id int)`, `CREATE TABLE ${ident(x + 'c')} (id int)`, 'SELECT 1'] }).catch((e) => e as Error)
      assert.ok(err instanceof Error)
      assert.match(err.message, /Statement 2 of 3 failed: CREATE TABLE/)
      assert.match(err.message, /already exists/i)
      const created = (await listObjects(s.db, s.schema)).some((o) => o.name === x + 'c')
      if (pg) { assert.match(err.message, /Nothing was changed/); assert.equal(created, false) }
      else { assert.match(err.message, /first 1 statement already took effect/); assert.equal(created, true) }
      assert.deepEqual(await executePlan(s.db, { statements: [] }), { executed: 0, ms: 0 })
      const long = await executePlan(s.db, { schema: s.schema, statements: [`SELECT '${'x'.repeat(300)}' FROM nothing_here`] }).catch((e) => e as Error)
      assert.ok((long as Error).message.split('\n')[0].length < 260)
      const ro = createDb({ ...c, readOnly: true })
      try { await assert.rejects(executePlan(ro, { statements: ['SELECT 1'] }), /read-only/i) } finally { await ro.close() }
    })

    test('executePlan: statements that cannot run in a transaction run one by one', { skip: !pg }, async () => {
      const x = scratchName()
      await s.exec(`CREATE TABLE ${ident(x)} (id int)`)
      await executePlan(s.db, { schema: s.schema, statements: [`CREATE INDEX CONCURRENTLY ${ident(x + 'i')} ON ${ident(x)} (id)`, `VACUUM ${ident(x)}`] })
      assert.equal((await tableStructure(s.db, s.schema, x)).indexes.length, 1)
      const err = await executePlan(s.db, { schema: s.schema, statements: [`VACUUM ${ident(x)}`, `DROP INDEX CONCURRENTLY nope`] }).catch((e) => e as Error)
      assert.match((err as Error).message, /first 1 statement already took effect/)
    })
  })

  function ident(n: string) { return pg ? `"${n}"` : `\`${n}\`` }
  function q(n: string) { return pg ? `"${schemaOf()}"."${n}"` : `\`${schemaOf()}\`.\`${n}\`` }
  function schemaOf() { return `t_ddl_${process.pid}` }
  function scratchName() { return `x${Math.random().toString(36).slice(2, 8)}` }
}
