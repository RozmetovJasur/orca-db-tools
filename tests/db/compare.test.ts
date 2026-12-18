import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { compareSchemas } from '../../src/compare'
import { executePlan } from '../../src/ddl'
import type { CompareItem } from '../../src/protocol'
import { available, MY, PG, scratch } from './env'

const T = 'Ord "x"'
const RICH = {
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


const A = {
  postgres: [
    `CREATE TYPE mood AS ENUM ('a','b','c')`,
    `CREATE SEQUENCE s1 INCREMENT BY 2`,
    `CREATE FUNCTION f1() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
    `CREATE TABLE parent (id serial PRIMARY KEY, name text NOT NULL, m mood, "Odd ""col" int)`,
    `CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent(id) ON DELETE CASCADE, qty numeric(10,2) DEFAULT 1, note text, CONSTRAINT qty_ck CHECK (qty > 0))`,
    `CREATE INDEX ix_child_q ON child (qty)`,
    `COMMENT ON TABLE child IS 'the child'`,
    `CREATE TABLE only_b (id int PRIMARY KEY)`,
    `CREATE TABLE only_a (id int PRIMARY KEY, b_id int REFERENCES only_b(id))`,
    `ALTER TABLE only_b ADD COLUMN a_id int REFERENCES only_a(id)`,
    `CREATE VIEW v1 AS SELECT id, name FROM parent`,
    `CREATE VIEW v2 AS SELECT id FROM v1`,
    `CREATE MATERIALIZED VIEW mv AS SELECT id FROM parent`,
    `CREATE FUNCTION trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
    `CREATE TRIGGER t1 BEFORE INSERT ON child FOR EACH ROW EXECUTE FUNCTION trg()`
  ],
  mysql: [
    `CREATE FUNCTION f1() RETURNS int DETERMINISTIC RETURN 1`,
    `CREATE TABLE parent (id int AUTO_INCREMENT PRIMARY KEY, name varchar(50) NOT NULL, m enum('a','b'), \`Odd "col\` int)`,
    `CREATE TABLE child (id int PRIMARY KEY, parent_id int, qty decimal(10,2) DEFAULT 1, note text, CONSTRAINT qty_ck CHECK (qty > 0), KEY ix_child_q (qty), CONSTRAINT fk_p FOREIGN KEY (parent_id) REFERENCES parent (id) ON DELETE CASCADE) COMMENT 'the child'`,
    `CREATE TABLE only_b (id int PRIMARY KEY)`,
    `CREATE TABLE only_a (id int PRIMARY KEY, b_id int, CONSTRAINT fk_b FOREIGN KEY (b_id) REFERENCES only_b (id))`,
    `ALTER TABLE only_b ADD COLUMN a_id int, ADD CONSTRAINT fk_a FOREIGN KEY (a_id) REFERENCES only_a (id)`,
    `CREATE VIEW v1 AS SELECT id, name FROM parent`,
    `CREATE VIEW v2 AS SELECT id FROM v1`,
    `CREATE TRIGGER t1 BEFORE INSERT ON child FOR EACH ROW SET NEW.note = 'x'`
  ]
}
const B = {
  postgres: [
    `CREATE TYPE mood AS ENUM ('a','b')`,
    `CREATE FUNCTION f1() RETURNS int LANGUAGE sql AS 'SELECT 2'`,
    `CREATE TABLE parent (id serial PRIMARY KEY, name text)`,
    `CREATE TABLE child (id int PRIMARY KEY, parent_id int, qty numeric(12,2) DEFAULT 2, extra int, CONSTRAINT qty_ck CHECK (qty > 1))`,
    `CREATE TABLE only_tgt (id int)`,
    `CREATE VIEW v1 AS SELECT id FROM parent`,
    `CREATE SEQUENCE s_extra`,
    `CREATE TYPE extra_t AS ENUM ('x')`
  ],
  mysql: [
    `CREATE FUNCTION f1() RETURNS int DETERMINISTIC RETURN 2`,
    `CREATE TABLE parent (id int AUTO_INCREMENT PRIMARY KEY, name varchar(50))`,
    `CREATE TABLE child (id int PRIMARY KEY, parent_id int, qty decimal(12,2) DEFAULT 2, extra int, CONSTRAINT qty_ck CHECK (qty > 1))`,
    `CREATE TABLE only_tgt (id int)`,
    `CREATE VIEW v1 AS SELECT id FROM parent`
  ]
}

for (const c of [PG, MY]) {
  const up = await available(c)
  const pg = c.type === 'postgres'
  const kind = pg ? 'postgres' : 'mysql'
  describe(`compare: ${c.type}`, { skip: up ? false : 'database is down' }, () => {
    let a: Awaited<ReturnType<typeof scratch>>
    let b: Awaited<ReturnType<typeof scratch>>
    before(async () => { a = await scratch(c, 'cmpa'); b = await scratch(c, 'cmpb') })
    after(async () => { await a.done(); await b.done() })

    test('two identical schemas with different names give nothing', async () => {
      await a.exec(...RICH[kind]); await b.exec(...RICH[kind])
      assert.deepEqual((await compareSchemas(a.db, a.schema, b.db, b.schema)).map((i) => `${i.status} ${i.kind} ${i.name}: ${i.details.join('; ')}`), [])
      assert.deepEqual(await compareSchemas(b.db, b.schema, a.db, a.schema), [])
    })

    test('different schemas: found, ordered, applied, and then equal', async () => {
      const x = await scratch(c, 'cmpx'); const y = await scratch(c, 'cmpy')
      try {
        await x.exec(...A[kind]); await y.exec(...B[kind])
        const seen: string[] = []
        const items = await compareSchemas(x.db, x.schema, y.db, y.schema, (d, t, m) => { assert.ok(d <= t); seen.push(m) })
        assert.ok(seen.length > 5)
        const find = (k: string, n: string) => items.find((i) => i.kind === k && i.name === n)
        const status = (k: string, n: string) => find(k, n)?.status
        assert.equal(status('table', 'parent'), 'different')
        assert.ok(find('table', 'parent')!.details.some((d) => /column name: NULL -> NOT NULL/.test(d)), find('table', 'parent')!.details.join('|'))
        assert.ok(find('table', 'parent')!.details.some((d) => /column m: added/.test(d)))
        assert.equal(status('table', 'child'), 'different')
        const child = find('table', 'child')!.details.join('|')
        assert.match(child, /column qty: (numeric\(12,2\)|decimal\(12,2\)) -> (numeric\(10,2\)|decimal\(10,2\))/)
        assert.match(child, /column note: added/); assert.match(child, /column extra: removed/); assert.match(child, /index ix_child_q: added/)
        assert.match(child, /check qty_ck: changed/); assert.match(child, /table comment: none -> the child/)
        assert.match(child, /foreign key (fk_p|child_parent_id_fkey): added/)
        assert.equal(status('table', 'only_a'), 'missing'); assert.equal(status('table', 'only_b'), 'missing')
        assert.equal(status('table', 'only_tgt'), 'extra')
        assert.equal(status('view', 'v1'), 'different'); assert.equal(status('view', 'v2'), 'missing')
        assert.equal(status('function', 'f1'), 'different'); assert.equal(status('trigger', 't1'), 'missing')
        assert.equal(find('function', 'f1')!.sourceDdl!.includes('1'), true)
        assert.match(find('table', 'only_a')!.sourceDdl!, /CREATE TABLE/)
        if (pg) {
          assert.equal(status('type', 'mood'), 'different'); assert.match(find('type', 'mood')!.statements.join(), /ADD VALUE 'c' AFTER 'b'/)
          assert.equal(status('sequence', 's1'), 'missing'); assert.equal(status('matview', 'mv'), 'missing')
          assert.equal(status('sequence', 's_extra'), 'extra'); assert.equal(status('type', 'extra_t'), 'extra')
        }
        // order: what others need comes first, drops come last
        const pos = (k: string, n: string) => items.indexOf(find(k, n)!)
        if (pg) assert.ok(pos('type', 'mood') < pos('table', 'parent') && pos('sequence', 's1') < pos('table', 'only_a'))
        assert.ok(pos('table', 'only_a') < pos('table', 'parent') || pos('table', 'only_b') < pos('table', 'parent'), 'missing tables before changed ones')
        assert.ok(pos('view', 'v1') < pos('view', 'v2'), 'a view after the one it reads')
        const extras = items.filter((i) => i.status === 'extra')
        assert.ok(extras.length && items.slice(-extras.length).every((i) => i.status === 'extra'), 'drops last')
        // the cycle: one of the two tables carries the other's foreign key
        const cyc = [find('table', 'only_a')!, find('table', 'only_b')!].map((i) => i.statements.join('\n'))
        assert.ok(cyc.some((s) => /ALTER TABLE/.test(s) && /FOREIGN KEY/.test(s)), cyc.join('\n---\n'))
        // run item by item, the way the panel does
        for (const i of items) await executePlan(y.db, { schema: y.schema, statements: i.statements }).catch((e) => { throw new Error(`${i.kind} ${i.name}: ${e.message}`) })
        const again = await compareSchemas(x.db, x.schema, y.db, y.schema)
        assert.deepEqual(again.map((i) => `${i.status} ${i.kind} ${i.name}: ${i.details.join('; ')}`), [])
      } finally { await x.done(); await y.done() }
    })

    test('things that used to compare equal: generation, collation, deferrable, constraint vs index, index options, enum case, invisible', async () => {
      const x = await scratch(c, 'cmpx2'); const y = await scratch(c, 'cmpy2')
      try {
        if (pg) {
          await x.exec('CREATE TABLE g (id int PRIMARY KEY, a int, b int GENERATED ALWAYS AS (a * 2) STORED, c text COLLATE "C")', 'CREATE TABLE p (id int PRIMARY KEY)',
            'CREATE TABLE k (id int PRIMARY KEY, p_id int, u int, v text, w int, CONSTRAINT fk_p FOREIGN KEY (p_id) REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED, CONSTRAINT uq UNIQUE (u))',
            'CREATE INDEX ix_v ON k (v text_pattern_ops DESC NULLS LAST) INCLUDE (w)')
          await y.exec('CREATE TABLE g (id int PRIMARY KEY, a int, b int, c text)', 'CREATE TABLE p (id int PRIMARY KEY)',
            'CREATE TABLE k (id int PRIMARY KEY, p_id int, u int, v text, w int, CONSTRAINT fk_p FOREIGN KEY (p_id) REFERENCES p (id))',
            'CREATE UNIQUE INDEX uq ON k (u)', 'CREATE INDEX ix_v ON k (v)')
        } else {
          await x.exec("CREATE TABLE g (id int PRIMARY KEY, a int, b int GENERATED ALWAYS AS (a * 2) STORED, c varchar(10) CHARACTER SET latin1, e enum('a','B'), k int, iv int INVISIBLE, KEY ix (k DESC))")
          await y.exec("CREATE TABLE g (id int PRIMARY KEY, a int, b int, c varchar(10), e enum('a','b'), k int, iv int, KEY ix (k))")
        }
        const items = await compareSchemas(x.db, x.schema, y.db, y.schema)
        const text = items.map((i) => `${i.name}: ${i.details.join('; ')}`).join('\n')
        const g = items.find((i) => i.name === 'g')!
        assert.ok(g, text)
        assert.ok(g.details.some((d) => /column b: generation changed/.test(d)), text)
        assert.ok(g.details.some((d) => /column c: collation/.test(d)), text)
        if (pg) {
          const k = items.find((i) => i.name === 'k')!.details.join('|')
          assert.match(k, /foreign key fk_p: changed/); assert.match(k, /index uq: changed/); assert.match(k, /index ix_v: changed/)
        } else {
          assert.ok(g.details.some((d) => /column e: /.test(d)), text)
          assert.ok(g.details.some((d) => /column iv: invisible/.test(d)), text)
          assert.ok(g.details.some((d) => /index ix: changed/.test(d)), text)
        }
        for (const i of items) await executePlan(y.db, { schema: y.schema, statements: i.statements })
        assert.deepEqual((await compareSchemas(x.db, x.schema, y.db, y.schema)).map((i) => `${i.name}: ${i.details.join('; ')}`), [])
      } finally { await x.done(); await y.done() }
    })

    test('a generated column that differs keeps its index and unique key through the change', async () => {
      const x = await scratch(c, 'cmpx4'); const y = await scratch(c, 'cmpy4')
      try {
        await x.exec('CREATE TABLE d (id int PRIMARY KEY, a int, b int GENERATED ALWAYS AS (a * 2) STORED, c int, CONSTRAINT du UNIQUE (b, c))', 'CREATE INDEX di ON d (b)')
        await y.exec('CREATE TABLE d (id int PRIMARY KEY, a int, b int, c int, CONSTRAINT du UNIQUE (b, c))', 'CREATE INDEX di ON d (b)')
        const items = await compareSchemas(x.db, x.schema, y.db, y.schema)
        assert.equal(items.length, 1)
        for (const i of items) await executePlan(y.db, { schema: y.schema, statements: i.statements })
        assert.deepEqual(await compareSchemas(x.db, x.schema, y.db, y.schema), [])
      } finally { await x.done(); await y.done() }
    })

    test('PostgreSQL: an EXCLUDE constraint is carried over, missing or different', { skip: !pg }, async () => {
      const x = await scratch(c, 'cmpx5'); const y = await scratch(c, 'cmpy5')
      try {
        await x.exec('CREATE TABLE e1 (id int PRIMARY KEY, r int4range, CONSTRAINT e1_r EXCLUDE USING gist (r WITH &&))', 'CREATE TABLE e2 (id int PRIMARY KEY, r int4range, CONSTRAINT e2_r EXCLUDE USING gist (r WITH &&))')
        await y.exec('CREATE TABLE e1 (id int PRIMARY KEY, r int4range)')
        const items = await compareSchemas(x.db, x.schema, y.db, y.schema)
        assert.match(items.find((i) => i.name === 'e1')!.statements.join('\n'), /ADD CONSTRAINT "e1_r" EXCLUDE USING gist/)
        assert.match(items.find((i) => i.name === 'e2')!.statements.join('\n'), /CONSTRAINT "e2_r" EXCLUDE USING gist/)
        for (const i of items) await executePlan(y.db, { schema: y.schema, statements: i.statements })
        assert.deepEqual(await compareSchemas(x.db, x.schema, y.db, y.schema), [])
        for (const n of ['e1', 'e2']) assert.ok(((await (await import('../../src/introspect')).tableStructure(y.db, y.schema, n)).indexes).some((i) => i.constraint === `${n}_r`))
      } finally { await x.done(); await y.done() }
    })

    test('warnings: dropped columns, a rename that looks like drop and add, dropped tables and views', async () => {
      const x = await scratch(c, 'cmpx3'); const y = await scratch(c, 'cmpy3')
      try {
        await x.exec('CREATE TABLE r (id int PRIMARY KEY, newname int)')
        await y.exec('CREATE TABLE r (id int PRIMARY KEY, oldname int)', 'CREATE TABLE gone (id int)', 'CREATE VIEW gv AS SELECT id FROM gone')
        const items = await compareSchemas(x.db, x.schema, y.db, y.schema)
        const r = items.find((i) => i.name === 'r')!
        assert.ok(r.warnings.some((w) => /Column oldname and all its data/.test(w)))
        assert.ok(r.warnings.some((w) => /renamed column looks like/.test(w)))
        assert.ok(items.find((i) => i.name === 'gone')!.warnings.some((w) => /all its rows are deleted/.test(w)))
        assert.ok(items.find((i) => i.name === 'gv')!.warnings.length > 0)
        assert.deepEqual(items.filter((i) => i.status === 'missing').map((i) => i.warnings), [])
      } finally { await x.done(); await y.done() }
    })

    test('refuses a PostgreSQL and a MySQL pair', async () => {
      const other = pg ? MY : PG
      if (!(await available(other))) return
      const o = await scratch(other, 'cmpo')
      try { await assert.rejects(compareSchemas(a.db, a.schema, o.db, o.schema), /same kind/) } finally { await o.done() }
    })
  })
}
