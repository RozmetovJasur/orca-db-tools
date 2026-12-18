import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { completion, databases, graph, listObjects, schemas, tableStructure, parseCreate } from '../../src/introspect'
import { available, MY, PG, scratch } from './env'

const FIXTURE = {
  postgres: [
    `CREATE TYPE mood AS ENUM ('sad','it''s ok')`,
    `CREATE DOMAIN posint AS int CHECK (VALUE > 0)`,
    `CREATE TABLE parent (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL UNIQUE, a int, b int, UNIQUE (a, b))`,
    `CREATE TABLE "Ord ""x""" (
       id serial PRIMARY KEY,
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
       self_id int REFERENCES "Ord ""x""" (id)
     )`,
    `CREATE INDEX ix_part ON "Ord ""x""" (parent_id) WHERE n IS NOT NULL`,
    `CREATE INDEX ix_expr ON "Ord ""x""" (lower("Col A"))`,
    `CREATE UNIQUE INDEX ix_uni ON "Ord ""x""" ("Col A", "Имя")`,
    `COMMENT ON TABLE "Ord ""x""" IS 'it''s a "table"'`,
    `COMMENT ON COLUMN "Ord ""x""".price IS 'cost, "net"'`,
    `CREATE VIEW v AS SELECT id, "Col A" FROM "Ord ""x"""`,
    `CREATE MATERIALIZED VIEW mv AS SELECT id FROM parent`,
    `CREATE SEQUENCE free_seq`,
    `CREATE FUNCTION add_one(x int) RETURNS int LANGUAGE sql AS 'SELECT x + 1'`,
    `CREATE FUNCTION add_one(x text) RETURNS text LANGUAGE sql AS 'SELECT x || ''1'''`,
    `CREATE PROCEDURE do_nothing() LANGUAGE sql AS ''`,
    `CREATE FUNCTION trg_fn() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
    `CREATE TRIGGER trg BEFORE INSERT OR UPDATE ON parent FOR EACH ROW EXECUTE FUNCTION trg_fn()`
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
     ) COMMENT 'it''s a "table"'`,
    `CREATE VIEW v AS SELECT id, \`Col A\` FROM \`Ord "x"\``,
    `CREATE FUNCTION add_one(x int) RETURNS int DETERMINISTIC RETURN x + 1`,
    `CREATE PROCEDURE do_nothing() BEGIN END`,
    `CREATE TRIGGER trg BEFORE INSERT ON parent FOR EACH ROW SET NEW.a = 1`
  ]
}

for (const c of [PG, MY]) {
  const up = await available(c)
  const pg = c.type === 'postgres'
  const T = pg ? 'Ord "x"' : 'Ord "x"'
  describe(`introspect: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let s: Awaited<ReturnType<typeof scratch>>
    before(async () => { s = await scratch(c, 'intro'); await s.exec(...FIXTURE[pg ? 'postgres' : 'mysql']) })
    after(() => s.done())

    test('schemas and databases', async () => {
      const all = await schemas(s.db)
      assert.ok(all.some((x) => x.name === s.schema && !x.system))
      assert.ok(all.some((x) => x.system && /information_schema/.test(x.name)))
      assert.equal(all.filter((x) => x.isDefault).length, 1)
      const dbs = await databases(s.db)
      if (pg) assert.ok(dbs.some((d) => d.name === 'shop' && d.current))
      else assert.deepEqual(dbs, [])
    })

    test('lists every kind of object', async () => {
      const objs = await listObjects(s.db, s.schema)
      const has = (kind: string, name: string) => objs.find((o) => o.kind === kind && o.name === name)
      assert.ok(has('table', 'parent')); assert.ok(has('table', T)); assert.ok(has('view', 'v'))
      assert.ok(has('function', 'add_one')); assert.ok(has('procedure', 'do_nothing'))
      assert.equal(has('trigger', 'trg')?.id, 'parent.trg')
      assert.equal(has('table', 'parent')?.comment, pg ? null : 'parent')
      if (pg) {
        assert.ok(has('matview', 'mv')); assert.ok(has('sequence', 'free_seq'))
        assert.equal(objs.filter((o) => o.kind === 'function').map((o) => o.id).sort().join('|'), 'add_one(x integer)|add_one(x text)|trg_fn()')
        assert.ok(has('type', 'mood')); assert.equal(has('type', 'posint')?.detail, 'integer')
        assert.deepEqual(objs.filter((o) => o.kind === 'sequence').map((o) => o.name), ['free_seq'], 'serial and identity sequences are not objects')
        assert.ok(!objs.some((o) => o.kind === 'type' && /^_|Ord/.test(o.name)), 'no row or array types')
      }
    })

    test('table structure: columns', async () => {
      const t = await tableStructure(s.db, s.schema, T)
      const col = (n: string) => t.columns.find((x) => x.name === n)!
      assert.equal(t.comment, 'it\'s a "table"')
      assert.deepEqual(t.columns.map((x) => x.name).slice(0, 4), ['id', 'parent_id', 'Col A', 'tick`'])
      assert.equal(col('id').pk, true)
      assert.equal(col('id').identity, pg ? null : 'auto_increment')
      assert.equal(col('Col A').nullable, false)
      assert.equal(col('Col A').default, pg ? `'it''s'::character varying` : `'it''s \\\\ ok'`)
      assert.equal(col('tick`').default, '5')
      assert.equal(col('price').comment, 'cost, "net"')
      assert.equal(col('total').generated, pg ? 'price * 2::numeric' : '(`price` * 2)')
      assert.equal(col('total').generatedKind, 'STORED')
      assert.equal(col('total').default, null)
      assert.equal(col('created').default, pg ? 'now()' : 'CURRENT_TIMESTAMP')
      assert.deepEqual(col('m').enumValues, ['sad', "it's ok"])
      assert.equal(col('m').default, pg ? "'sad'::mood" : "'sad'")
      assert.equal(col('Имя').collation, pg ? 'C' : 'latin1_bin')
      assert.equal(col('note')?.default ?? null, null)
      if (pg) {
        assert.equal(col('tags').type, 'text[]')
        assert.equal(col('id').default, "nextval('\"Ord \"\"x\"\"_id_seq\"'::regclass)")
        assert.equal(col('n').type, 'posint')
      } else {
        assert.equal(col('upd').onUpdate, 'CURRENT_TIMESTAMP'); assert.equal(col('upd').nullable, true)
        assert.equal(col('uid').default, '(uuid())')
        assert.equal(col('flag').default, "b'101'"); assert.equal(col('ratio').default, '1.50')
        assert.equal(col('Имя').charset, 'latin1')
        assert.equal(t.engine, 'InnoDB'); assert.match(t.collation!, /utf8mb4/)
      }
    })

    test('table structure: keys', async () => {
      const t = await tableStructure(s.db, s.schema, T)
      const ix = (n: string) => t.indexes.find((x) => x.name === n)!
      assert.deepEqual(t.indexes.find((x) => x.primary)!.columns, ['id'])
      assert.deepEqual(ix('ix_uni').columns, ['Col A', 'Имя']); assert.equal(ix('ix_uni').unique, true)
      assert.equal(ix('ix_expr').columns.length, 1); assert.match(ix('ix_expr').columns[0], /^\(.*lower.*\)$/)
      assert.equal(ix('ix_expr').method, pg ? 'btree' : 'BTREE')
      if (pg) { assert.equal(ix('ix_part').where, 'n IS NOT NULL'); assert.match(ix('ix_part').definition!, /^CREATE INDEX ix_part ON "Ord ""x""" USING btree/) }
      else { assert.deepEqual(ix('ix_pref').columns, ['note']); assert.deepEqual((ix('ix_pref') as unknown as { suffix?: string[] }).suffix, ['(10)']); assert.equal(ix('ft').method, 'FULLTEXT') }
      const fk = t.foreignKeys.find((f) => f.columns[0] === 'parent_id')!
      assert.deepEqual([fk.refTable, fk.refColumns, fk.onDelete, fk.onUpdate], ['parent', ['id'], 'CASCADE', 'SET NULL'])
      const self = t.foreignKeys.find((f) => f.columns[0] === 'self_id')!
      assert.deepEqual([self.refSchema, self.refTable], [s.schema, T])
      assert.deepEqual(t.checks.map((x) => x.name), ['price_pos'])
      assert.match(t.checks[0].expression, /price.*>=.*0/)
      const parent = await tableStructure(s.db, s.schema, 'parent')
      assert.equal(parent.referencedBy.filter((r) => r.table === T).length, 1)
      assert.deepEqual(parent.referencedBy[0].refColumns, ['id'])
      assert.equal(parent.triggers[0].name, 'trg'); assert.equal(parent.triggers[0].timing, 'BEFORE')
      if (pg) {
        assert.equal(ix('ix_uni').constraint, null)
        assert.equal(parent.indexes.find((i) => i.columns.join() === 'a,b')!.constraint !== null, true)
        assert.equal(parent.columns[0].identity, 'identity always')
      }
    })

    test('views and a missing table', async () => {
      const v = await tableStructure(s.db, s.schema, 'v')
      assert.equal(v.kind, 'view'); assert.deepEqual(v.columns.map((x) => x.name), ['id', 'Col A'])
      await assert.rejects(tableStructure(s.db, s.schema, 'nope'), /does not exist/)
    })

    test('graph reads all tables at once', async () => {
      const g = await graph(s.db, s.schema)
      assert.deepEqual(g.map((x) => x.name).sort(), ['Ord "x"', 'parent'].sort())
      const o = g.find((x) => x.name === T)!
      assert.equal(o.columns.length, (await tableStructure(s.db, s.schema, T)).columns.length)
      assert.equal(g.find((x) => x.name === 'parent')!.referencedBy.length, 1)
      // a handful of queries, whatever the number of tables
      let n = 0
      const counted = { ...s.db, query: (...a: Parameters<typeof s.db.query>) => { n++; return s.db.query(...a) }, tx: (f: Parameters<typeof s.db.tx>[0]) => s.db.tx((q) => f({ query: (...a) => { n++; return q.query(...a) } })) }
      await graph(Object.assign(Object.create(Object.getPrototypeOf(s.db)), counted), s.schema)
      assert.ok(n <= 12, `${n} queries`)
    })

    test('index extras: DESC, INCLUDE, operator class, NULLS, prefix lengths, deferrable keys', async () => {
      if (pg) {
        await s.exec('CREATE TABLE ix1 (id int PRIMARY KEY, a text, b text, c int, d int, e int, f int)', 'CREATE INDEX ix_x ON ix1 (a DESC NULLS LAST, b text_pattern_ops, d NULLS FIRST) INCLUDE (c)',
          'ALTER TABLE ix1 ADD CONSTRAINT uq1 UNIQUE (e) DEFERRABLE INITIALLY DEFERRED', 'ALTER TABLE ix1 ADD CONSTRAINT uq2 UNIQUE (f) DEFERRABLE',
          'CREATE TABLE ix2 (id int PRIMARY KEY, e int, FOREIGN KEY (e) REFERENCES ix1 (id) DEFERRABLE INITIALLY DEFERRED)')
        const t = await tableStructure(s.db, s.schema, 'ix1')
        const x = t.indexes.find((i) => i.name === 'ix_x') as unknown as { suffix: string[]; include: string[] }
        assert.deepEqual(x.suffix, ['DESC NULLS LAST', 'text_pattern_ops', 'NULLS FIRST'])
        assert.deepEqual(x.include, ['c'])
        assert.equal((t.indexes.find((i) => i.name === 'uq1') as unknown as { deferrable: string }).deferrable, 'DEFERRABLE INITIALLY DEFERRED')
        assert.equal((t.indexes.find((i) => i.name === 'uq2') as unknown as { deferrable: string }).deferrable, 'DEFERRABLE')
        assert.equal(((await tableStructure(s.db, s.schema, 'ix2')).foreignKeys[0] as unknown as { deferrable: string }).deferrable, 'DEFERRABLE INITIALLY DEFERRED')
      } else {
        await s.exec('CREATE TABLE pkp (a varchar(30), b int, PRIMARY KEY (a(10), b))', 'CREATE TABLE ix1 (a varchar(30), b int, KEY k (a(5), b DESC))')
        const t = await tableStructure(s.db, s.schema, 'pkp')
        assert.deepEqual(t.indexes[0].columns, ['a', 'b'], 'plain column names, also for the primary key')
        assert.deepEqual((t.indexes[0] as unknown as { suffix: string[] }).suffix, ['(10)', ''])
        assert.deepEqual(t.columns.map((x) => x.pk), [true, true])
        assert.deepEqual((await tableStructure(s.db, s.schema, 'ix1')).indexes[0].columns, ['a', 'b'])
        assert.deepEqual(((await tableStructure(s.db, s.schema, 'ix1')).indexes[0] as unknown as { suffix: string[] }).suffix, ['(5)', 'DESC'])
        assert.match((t.indexes[0].definition ?? ''), /^PRIMARY KEY \(`a`\(10\), `b`\)$/)
      }
    })

    test('MySQL: expressions with quotes, backslashes and introducers read back as runnable SQL', { skip: pg }, async () => {
      await s.exec("CREATE TABLE ex (id int PRIMARY KEY, n varchar(20), g varchar(60) AS (concat(n, 'it''s \\\\ x', _utf8mb4'z')) STORED, d varchar(50) DEFAULT (concat('a''b', 'c\\\\d')), CONSTRAINT c1 CHECK (n <> 'it''s\\\\'))")
      const t = await tableStructure(s.db, s.schema, 'ex')
      const g = t.columns.find((x) => x.name === 'g')!
      assert.ok(!/\\\\'/.test(g.generated!) && /_utf8mb4'it\\'s/.test(g.generated!), g.generated!)
      assert.match(t.columns.find((x) => x.name === 'd')!.default!, /^\(concat\(_utf8mb4'a\\'b'/)
      assert.match(t.checks[0].expression, /^\(`n` <> _utf8mb4'it\\'s\\\\'\)$/)
    })

    test('MySQL: INVISIBLE and SRID columns are reported', { skip: pg }, async () => {
      await s.exec('CREATE TABLE inv (id int PRIMARY KEY, iv int INVISIBLE, pt point NOT NULL SRID 4326, plain int)')
      const t = await tableStructure(s.db, s.schema, 'inv')
      const c = (n: string) => t.columns.find((x) => x.name === n) as unknown as { invisible: boolean; srid: number | null }
      assert.deepEqual([c('iv').invisible, c('plain').invisible, c('pt').srid, c('plain').srid], [true, false, 4326, null])
    })

    test('PostgreSQL: view options and storage parameters are read', { skip: !pg }, async () => {
      await s.exec('CREATE TABLE st (id int) WITH (fillfactor=70)', 'CREATE VIEW sv WITH (security_invoker=true, security_barrier=true) AS SELECT id FROM st')
      assert.deepEqual(((await tableStructure(s.db, s.schema, 'st')) as unknown as { pg: { reloptions: string[] } }).pg.reloptions, ['fillfactor=70'])
      assert.deepEqual(((await tableStructure(s.db, s.schema, 'sv')) as unknown as { pg: { reloptions: string[] } }).pg.reloptions.sort(), ['security_barrier=true', 'security_invoker=true'])
    })

    test('completion lists user schemas only', async () => {
      const m = await completion(s.db)
      assert.deepEqual(m.schemas[s.schema].parent.slice(0, 2), ['id', 'code'])
      assert.ok(!('information_schema' in m.schemas) && !('pg_catalog' in m.schemas) && !('mysql' in m.schemas))
      assert.ok(m.functions.includes('add_one'))
    })
  })
}

test('SHOW CREATE TABLE: a comment cannot pass for a default or an expression', () => {
  const p = parseCreate("CREATE TABLE `t` (\n  `a` varchar(20) DEFAULT 'a''b\\\\' COMMENT 'x DEFAULT (uuid()) AS (1)',\n  `b` int DEFAULT (1 + 2) COMMENT 'DEFAULT (3)'\n) ENGINE=InnoDB")
  assert.deepEqual(p.columns.get('a'), { gen: undefined, def: undefined })
  assert.equal(p.columns.get('b')?.def, '1 + 2')
})
