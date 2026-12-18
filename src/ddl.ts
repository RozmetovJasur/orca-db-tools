// DDL: the CREATE text of an object, plans for the explorer's actions, and running a plan.
// Plans are SQL the person sees first; every name goes through ident/qualified and every value through literal().
import { objects, type Db } from './conn'
import type { DbType } from './ddev'
import { foreignKeySql, myColumn, myIndexSql, pgColumn, pgIndexSql, tableDdl, withOptions } from './ddlsql'
import { loadStructures } from './introspect'
import type { ColumnInfo, ForeignKey, IndexInfo, ObjectAction, ObjectKind, SqlPlan, TableStructure } from './protocol'
import { codeOnly, ident, isPg, literal, qualified, splitStatements } from './sqltext'

const ID = String.raw`(?:"(?:[^"]|"")*"|[^\s".]+)`
const EDGE = (t: DbType) => (t === 'postgres' ? 'PostgreSQL' : 'MySQL')

export { foreignKeySql, myColumn, myIndexSql, pgColumn, pgIndexSql, serialType, tableDdl } from './ddlsql'

// ---------- the DDL of one object ----------

const stripSemi = (s: string) => s.trim().replace(/;+$/, '')
const script = (parts: string[]) => parts.map((p) => stripSemi(p) + ';').join('\n\n')

export async function objectDdl(db: Db, o: { schema: string; name: string; kind: ObjectKind; id: string }): Promise<string> {
  return isPg(db.type) ? pgObjectDdl(db, o) : myObjectDdl(db, o)
}

async function myObjectDdl(db: Db, o: { schema: string; name: string; kind: ObjectKind; id: string }): Promise<string> {
  const t = db.type
  const what: Partial<Record<ObjectKind, string>> = { table: 'TABLE', view: 'VIEW', function: 'FUNCTION', procedure: 'PROCEDURE', event: 'EVENT', sequence: 'SEQUENCE', trigger: 'TRIGGER' }
  const w = what[o.kind]
  if (!w) throw new Error(`${EDGE(t)} has no ${o.kind} objects.`)
  const r = await db.query(`SHOW CREATE ${w} ${qualified(t, o.schema, o.name)}`)
  // the statement is the first cell that starts with CREATE (the columns before it are names and sql_mode)
  const sql = r.rows[0]?.find((c) => c !== null && /^\s*create\b/i.test(c))
  if (!sql) throw new Error(`The server did not show the definition of ${o.name} (a missing privilege hides routine bodies).`)
  // Made schema-relative like the PostgreSQL text: MySQL prints views with the schema in front of every name
  const bare = o.kind === 'view' ? sql.split(`${ident(t, o.schema)}.`).join('') : o.kind === 'table' ? sql.replace(/ AUTO_INCREMENT=\d+/, '') : sql
  return script([bare])
}

async function pgObjectDdl(db: Db, o: { schema: string; name: string; kind: ObjectKind; id: string }): Promise<string> {
  const t = db.type
  const q = (sql: string, params: Array<string | null>) => objects(db, sql, params)
  const withPath = <T>(fn: (run: (sql: string, p: Array<string | null>) => Promise<Array<Record<string, string | null>>>) => Promise<T>) =>
    db.tx(async (tx) => {
      await tx.query(`SELECT set_config('search_path', $1, true)`, [`${ident(t, o.schema)}, pg_catalog`])
      return fn((sql, p) => objects(tx, sql, p))
    })
  const name = ident(t, o.name)
  switch (o.kind) {
    case 'table': case 'foreign': case 'view': case 'matview': {
      const [s] = await loadStructures(db, o.schema, o.name)
      if (!s) throw new Error(`"${o.schema}"."${o.name}" does not exist.`)
      const parts: string[] = []
      if (o.kind === 'table' || o.kind === 'foreign') parts.push(...tableDdl(t, s))
      else {
        const [{ def }] = await withPath((run) => run('SELECT pg_get_viewdef($1::regclass, true) AS def', [qualified(t, o.schema, o.name)]))
        parts.push(o.kind === 'view' ? `CREATE OR REPLACE VIEW ${name}${withOptions(t, s.pg?.reloptions)} AS\n${stripSemi(def!)}` : `CREATE MATERIALIZED VIEW ${name}${withOptions(t, s.pg?.reloptions)} AS\n${stripSemi(def!)}\nWITH DATA`)
        for (const i of s.indexes) if (!i.primary) parts.push(i.definition!)
        const kindWord = o.kind === 'view' ? 'VIEW' : 'MATERIALIZED VIEW'
        if (s.comment) parts.push(`COMMENT ON ${kindWord} ${name} IS ${literal(t, s.comment)}`)
        for (const c of s.columns) if (c.comment) parts.push(`COMMENT ON COLUMN ${name}.${ident(t, c.name)} IS ${literal(t, c.comment)}`)
      }
      for (const tr of s.triggers) if (tr.definition) parts.push(tr.definition)
      return script(parts)
    }
    case 'function': case 'procedure': {
      const args = o.id.slice(o.name.length + 1, -1)
      const r = await withPath((run) => run(`SELECT p.prokind AS k, pg_get_functiondef(p.oid) AS def, obj_description(p.oid, 'pg_proc') AS comment FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = $2 AND pg_get_function_identity_arguments(p.oid) = $3`, [o.schema, o.name, args]))
      if (!r.length) throw new Error(`${o.id} does not exist in "${o.schema}".`)
      if (r[0].k === 'a') throw new Error(`${o.id} is an aggregate: PostgreSQL cannot print its CREATE AGGREGATE; read it from pg_aggregate.`)
      // pg_get_functiondef always writes schema.name (quoted only when needed): the bare form runs in any schema
      const head = new RegExp(`^(CREATE OR REPLACE (?:FUNCTION|PROCEDURE) )(${ID})\\.`).exec(r[0].def!)
      const unq = (x: string) => (x.startsWith('"') ? x.slice(1, -1).replace(/""/g, '"') : x)
      const def = head && unq(head[2]) === o.schema ? head[1] + r[0].def!.slice(head[0].length) : r[0].def!
      const parts = [def]
      if (r[0].comment) parts.push(`COMMENT ON ${o.kind === 'function' ? 'FUNCTION' : 'PROCEDURE'} ${name}(${args}) IS ${literal(t, r[0].comment)}`)
      return script(parts)
    }
    case 'sequence': {
      const [x] = await q(`SELECT format_type(s.seqtypid, NULL) AS t, s.seqstart AS start, s.seqincrement AS inc, s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cyc,
          (SELECT c.relname || '.' || a.attname FROM pg_depend d JOIN pg_class c ON c.oid = d.refobjid JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
           WHERE d.classid = 'pg_class'::regclass AND d.objid = s.seqrelid AND d.deptype = 'a') AS owner
        FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, [o.schema, o.name])
      if (!x) throw new Error(`Sequence "${o.name}" does not exist in "${o.schema}".`)
      const parts = [`CREATE SEQUENCE ${name} AS ${x.t} INCREMENT BY ${x.inc} MINVALUE ${x.min} MAXVALUE ${x.max} START WITH ${x.start} CACHE ${x.cache} ${x.cyc === 't' ? '' : 'NO '}CYCLE`]
      if (x.owner) {
        const [tbl, col] = [x.owner.slice(0, x.owner.lastIndexOf('.')), x.owner.slice(x.owner.lastIndexOf('.') + 1)]
        parts.push(`ALTER SEQUENCE ${name} OWNED BY ${ident(t, tbl)}.${ident(t, col)}`)
      }
      return script(parts)
    }
    case 'type': {
      const [x] = await withPath((run) => run(`SELECT t.oid::text AS oid, t.typtype AS k, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull AS nn, pg_get_expr(t.typdefaultbin, 0, true) AS def, co.collname AS coll,
          obj_description(t.oid, 'pg_type') AS comment FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          LEFT JOIN pg_collation co ON co.oid = t.typcollation AND t.typtype = 'd' AND t.typcollation <> (SELECT typcollation FROM pg_type b WHERE b.oid = t.typbasetype)
          WHERE n.nspname = $1 AND t.typname = $2 AND t.typtype IN ('e','c','d','r')`, [o.schema, o.name]))
      if (!x) throw new Error(`Type "${o.name}" does not exist in "${o.schema}".`)
      const parts: string[] = []
      if (x.k === 'e') {
        const l = await q(`SELECT enumlabel AS l FROM pg_enum WHERE enumtypid = $1::oid ORDER BY enumsortorder`, [x.oid])
        parts.push(`CREATE TYPE ${name} AS ENUM (${l.map((e) => literal(t, e.l)).join(', ')})`)
      } else if (x.k === 'c') {
        const a = await withPath((run) => run(`SELECT a.attname AS n, format_type(a.atttypid, a.atttypmod) AS t FROM pg_attribute a JOIN pg_type t ON t.typrelid = a.attrelid
          WHERE t.oid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [x.oid]))
        parts.push(`CREATE TYPE ${name} AS (${a.map((c) => `${ident(t, c.n!)} ${c.t}`).join(', ')})`)
      } else if (x.k === 'd') {
        const c = await withPath((run) => run(`SELECT conname AS n, pg_get_constraintdef(oid, true) AS def FROM pg_constraint WHERE contypid = $1::oid AND contype = 'c' ORDER BY conname`, [x.oid]))
        parts.push(`CREATE DOMAIN ${name} AS ${x.base}${x.coll ? ` COLLATE ${ident(t, x.coll)}` : ''}${x.def ? ` DEFAULT ${x.def}` : ''}${x.nn === 't' ? ' NOT NULL' : ''}${c.map((k) => ` CONSTRAINT ${ident(t, k.n!)} ${k.def}`).join('')}`)
      } else {
        const [r] = await withPath((run) => run(`SELECT format_type(rngsubtype, NULL) AS sub FROM pg_range WHERE rngtypid = $1::oid`, [x.oid]))
        parts.push(`CREATE TYPE ${name} AS RANGE (SUBTYPE = ${r.sub})`)
      }
      if (x.comment) parts.push(`COMMENT ON TYPE ${name} IS ${literal(t, x.comment)}`)
      return script(parts)
    }
    case 'trigger': {
      const table = o.id.endsWith(`.${o.name}`) ? o.id.slice(0, -o.name.length - 1) : null
      if (table === null) throw new Error(`Cannot tell the table of trigger ${o.id}.`)
      const [x] = await withPath((run) => run(`SELECT pg_get_triggerdef(t.oid, true) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND t.tgname = $3 AND NOT t.tgisinternal`, [o.schema, table, o.name]))
      if (!x) throw new Error(`Trigger ${o.id} does not exist in "${o.schema}".`)
      return script([x.def!])
    }
    case 'extension': {
      const [x] = await q(`SELECT e.extversion AS v FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = $1 AND e.extname = $2`, [o.schema, o.name])
      if (!x) throw new Error(`Extension "${o.name}" is not installed in "${o.schema}".`)
      return script([`CREATE EXTENSION IF NOT EXISTS ${name} WITH SCHEMA ${ident(t, o.schema)}`])
    }
    default:
      throw new Error(`PostgreSQL has no ${o.kind} objects.`)
  }
}

// ---------- plans for the explorer's actions ----------

const PG_WORD: Record<string, string> = {
  table: 'TABLE', view: 'VIEW', matview: 'MATERIALIZED VIEW', foreign: 'FOREIGN TABLE', sequence: 'SEQUENCE', function: 'FUNCTION', procedure: 'PROCEDURE',
  type: 'TYPE', extension: 'EXTENSION', trigger: 'TRIGGER'
}
const MY_WORD: Record<string, string> = { table: 'TABLE', view: 'VIEW', sequence: 'SEQUENCE', function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER', event: 'EVENT' }

type Target = { kind: ObjectKind; schema: string; name: string; id: string }

/** The object as the statement names it: PostgreSQL routines carry their argument list. */
function reference(type: DbType, o: Target): string {
  const base = qualified(type, o.schema, o.name)
  return isPg(type) && (o.kind === 'function' || o.kind === 'procedure') ? base + o.id.slice(o.name.length) : base
}

/** Table of a trigger id "table.trigger". */
function triggerTable(o: Target): string {
  if (!o.id.endsWith(`.${o.name}`)) throw new Error(`Cannot tell the table of trigger ${o.id}.`)
  return o.id.slice(0, -o.name.length - 1)
}

export async function actionPlan(db: Db, a: ObjectAction): Promise<SqlPlan> {
  const t = db.type
  const pg = isPg(t)
  const statements: string[] = []
  const warnings: string[] = []
  const q = (n: string, s?: string) => qualified(t, s, n)
  switch (a.type) {
    case 'rename': {
      const to = ident(t, a.to)
      if (!a.to.trim()) throw new Error('The new name is empty.')
      if (pg) {
        if (a.kind === 'extension') throw new Error('An extension cannot be renamed.')
        if (a.kind === 'trigger') statements.push(`ALTER TRIGGER ${ident(t, a.name)} ON ${q(triggerTable(a), a.schema)} RENAME TO ${to}`)
        else statements.push(`ALTER ${a.kind === 'type' ? 'TYPE' : PG_WORD[a.kind]} ${reference(t, a)} RENAME TO ${to}`)
      } else if (a.kind === 'table' || a.kind === 'view' || a.kind === 'sequence') statements.push(`RENAME TABLE ${q(a.name, a.schema)} TO ${q(a.to, a.schema)}`)
      else if (a.kind === 'event') statements.push(`ALTER EVENT ${q(a.name, a.schema)} RENAME TO ${q(a.to, a.schema)}`)
      else throw new Error(`MySQL cannot rename a ${a.kind}: drop it and create it again under the new name.`)
      warnings.push('Views, routines and application code that use the old name stop working.')
      break
    }
    case 'drop': {
      for (const o of a.objects) {
        if (pg) statements.push(`DROP ${o.kind === 'trigger' ? `TRIGGER ${ident(t, o.name)} ON ${q(triggerTable(o), o.schema)}` : `${PG_WORD[o.kind]} ${reference(t, o)}`}${a.cascade ? ' CASCADE' : ''}`)
        else if (MY_WORD[o.kind]) statements.push(`DROP ${MY_WORD[o.kind]} ${q(o.name, o.schema)}`)
        else throw new Error(`MySQL has no ${o.kind} objects.`)
        if (o.kind === 'table' || o.kind === 'matview' || o.kind === 'foreign') warnings.push(`${o.name}: the ${o.kind === 'table' ? 'table' : 'object'} and all its rows are deleted. This cannot be undone.`)
        else if (o.kind === 'sequence') warnings.push(`${o.name}: the sequence and its current value are lost. This cannot be undone.`)
        else warnings.push(`${o.name}: dropped for good; keep its DDL if you may need it again.`)
      }
      if (a.cascade && pg) warnings.push('CASCADE also drops everything that depends on these objects: views, foreign keys, defaults.')
      if (a.cascade && !pg) warnings.push('MySQL has no CASCADE: tables referenced by foreign keys cannot be dropped until those keys are removed.')
      break
    }
    case 'truncate': {
      if (!a.tables.length) throw new Error('No tables chosen.')
      if (pg) {
        statements.push(`TRUNCATE ${a.tables.map((x) => q(x.name, x.schema)).join(', ')}${a.restartIdentity ? ' RESTART IDENTITY' : ''}${a.cascade ? ' CASCADE' : ''}`)
        if (a.cascade) warnings.push('CASCADE also empties every table that has a foreign key to these tables.')
      } else {
        if (a.cascade) statements.push('SET FOREIGN_KEY_CHECKS = 0')
        for (const x of a.tables) statements.push(`TRUNCATE TABLE ${q(x.name, x.schema)}`)
        if (a.cascade) { statements.push('SET FOREIGN_KEY_CHECKS = 1'); warnings.push('Foreign key checks are switched off for this run: rows of other tables that point here are left dangling.') }
        else warnings.push('MySQL refuses TRUNCATE on a table that other tables reference by foreign key; AUTO_INCREMENT always restarts.')
      }
      warnings.push('All rows of the table(s) are deleted. This cannot be undone.')
      break
    }
    case 'createSchema': statements.push(`CREATE ${pg ? 'SCHEMA' : 'DATABASE'} ${ident(t, a.name)}`); break
    case 'createDatabase': statements.push(`CREATE DATABASE ${ident(t, a.name)}`); break
    case 'dropSchema':
      statements.push(`DROP ${pg ? 'SCHEMA' : 'DATABASE'} ${ident(t, a.name)}${pg && a.cascade ? ' CASCADE' : ''}`)
      warnings.push(`Everything in ${a.name} is deleted for good.`)
      if (!pg && a.cascade) warnings.push('MySQL drops the whole database with all its tables.')
      if (pg && !a.cascade) warnings.push('Without CASCADE the statement fails when the schema still has objects.')
      break
    case 'renameSchema':
      if (!pg) throw new Error('MySQL cannot rename a database: create a new one and move the tables with RENAME TABLE.')
      statements.push(`ALTER SCHEMA ${ident(t, a.name)} RENAME TO ${ident(t, a.to)}`)
      warnings.push('Code that names the old schema stops working.')
      break
    case 'duplicateTable': return duplicate(db, a)
    case 'dropColumn':
      statements.push(`ALTER TABLE ${q(a.table, a.schema)} DROP COLUMN ${ident(t, a.column)}`)
      warnings.push(`Column ${a.column} and all its data are deleted. This cannot be undone.`)
      break
    case 'dropIndex': {
      const table = q(a.table, a.schema)
      if (!pg) {
        statements.push(`ALTER TABLE ${table} ${a.index === 'PRIMARY' ? 'DROP PRIMARY KEY' : `DROP INDEX ${ident(t, a.index)}`}`)
        warnings.push('A foreign key needs an index on its columns: MySQL refuses to drop one that a key still uses.')
      } else {
        const [c] = await objects(db, `SELECT co.conname AS n FROM pg_constraint co JOIN pg_class ic ON ic.oid = co.conindid JOIN pg_class tc ON tc.oid = co.conrelid JOIN pg_namespace n ON n.oid = tc.relnamespace
          WHERE n.nspname = $1 AND tc.relname = $2 AND ic.relname = $3 AND co.contype IN ('p','u','x')`, [a.schema, a.table, a.index])
        if (c) { statements.push(`ALTER TABLE ${table} DROP CONSTRAINT ${ident(t, c.n as string)}`); warnings.push(`${a.index} backs the constraint ${c.n}: the constraint is dropped with it.`) }
        else statements.push(`DROP INDEX ${q(a.index, a.schema)}`)
      }
      break
    }
    case 'dropForeignKey':
      statements.push(`ALTER TABLE ${q(a.table, a.schema)} ${pg ? 'DROP CONSTRAINT' : 'DROP FOREIGN KEY'} ${ident(t, a.name)}`)
      warnings.push('The tables stay as they are, but the database no longer guards the link between them.')
      break
    case 'comment': {
      const text = a.comment.trim() ? literal(t, a.comment) : pg ? 'NULL' : "''"
      if (!pg) {
        if (a.kind !== 'table') throw new Error('MySQL keeps comments only on tables and columns (columns: change them in the table designer).')
        // Table comment: ALTER TABLE does not touch the columns
        statements.push(`ALTER TABLE ${q(a.name, a.schema)} COMMENT = ${text}`)
      } else if (a.kind === 'function' || a.kind === 'procedure') {
        const r = await objects(db, `SELECT pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind <> 'a'`, [a.schema, a.name])
        if (r.length !== 1) throw new Error(r.length ? `${a.name} has ${r.length} overloads: comment the one you mean from its own menu.` : `${a.name} does not exist.`)
        statements.push(`COMMENT ON ${PG_WORD[a.kind]} ${q(a.name, a.schema)}(${r[0].args}) IS ${text}`)
      } else if (a.kind === 'trigger') throw new Error('A trigger comment needs its table: use the trigger in the table\'s own menu.')
      else if (a.kind === 'extension') statements.push(`COMMENT ON EXTENSION ${ident(t, a.name)} IS ${text}`)
      else statements.push(`COMMENT ON ${PG_WORD[a.kind]} ${q(a.name, a.schema)} IS ${text}`)
      break
    }
    case 'refreshMatview':
      if (!pg) throw new Error('MySQL has no materialized views.')
      statements.push(`REFRESH MATERIALIZED VIEW ${q(a.name, a.schema)}`)
      warnings.push('The view is locked against reads while it refreshes (use CONCURRENTLY from the console on large views).')
      break
  }
  return { statements, warnings }
}

async function duplicate(db: Db, a: Extract<ObjectAction, { type: 'duplicateTable' }>): Promise<SqlPlan> {
  const t = db.type
  const pg = isPg(t)
  const from = qualified(t, a.schema, a.name)
  const to = qualified(t, a.schema, a.to)
  if (!a.to.trim()) throw new Error('The new name is empty.')
  const statements = [pg ? `CREATE TABLE ${to} (LIKE ${from} INCLUDING ALL)` : `CREATE TABLE ${to} LIKE ${from}`]
  const warnings = [pg ? 'Foreign keys and triggers are not copied.' : 'Foreign keys and triggers are not copied (MySQL copies columns and indexes only).']
  const cols = pg
    ? await objects(db, `SELECT a.attname AS name, a.attidentity AS ident, a.attgenerated AS gen, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [a.schema, a.name])
    : await objects(db, `SELECT COLUMN_NAME AS name, '' AS ident, IF(EXTRA LIKE '%GENERATED%', 'x', '') AS gen, NULL AS def FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [a.schema, a.name])
  if (!cols.length) throw new Error(`"${a.name}" does not exist in "${a.schema}".`)
  const shared = cols.filter((c) => pg && /^nextval\(/.test((c.def as string) ?? '') && !c.gen).map((c) => c.name)
  if (shared.length) warnings.push(`Columns ${shared.join(', ')} use the original table's sequence: new rows in either table take numbers from the same counter.`)
  if (a.withData) {
    const copy = cols.filter((c) => !c.gen)
    const list = copy.map((c) => ident(t, c.name as string)).join(', ')
    const always = copy.some((c) => c.ident === 'a')
    if (copy.length) statements.push(`INSERT INTO ${to} (${list})${always ? ' OVERRIDING SYSTEM VALUE' : ''} SELECT ${list} FROM ${from}`)
    // identity counters of the copy start after the copied values
    for (const c of copy.filter((x) => x.ident)) {
      const col = ident(t, c.name as string)
      statements.push(`SELECT setval(pg_get_serial_sequence(${literal(t, to)}, ${literal(t, c.name as string)}), COALESCE(max(${col}), 1), max(${col}) IS NOT NULL) FROM ${to}`)
    }
    warnings.push('Large tables take a while to copy; the copy is one statement.')
  }
  return { statements, warnings }
}

// ---------- running a plan ----------

/** Statements PostgreSQL refuses inside a transaction block. */
const OUTSIDE_TX = [
  /^(create|drop)\s+database\b/i, /^vacuum\b/i, /^alter\s+system\b/i, /^(create|drop)\s+tablespace\b/i, /^cluster\b/i,
  /^(create|drop)\s+(unique\s+)?index\s+concurrently\b/i, /^reindex\b[^;]*\bconcurrently\b/i, /^alter\s+table\b[^;]*\bdetach\s+partition\b[^;]*\bconcurrently\b/i
]
const ADD_VALUE = /^alter\s+type\b[^;]*\badd\s+value\b/i

export async function executePlan(db: Db, plan: { schema?: string; statements: string[] }): Promise<{ executed: number; ms: number }> {
  if (db.readOnly) throw new Error('Read-only connection: nothing was changed')
  const t = db.type
  const stmts = plan.statements.flatMap((s) => splitStatements(s, t).map((x) => x.sql))
  if (!stmts.length) return { executed: 0, ms: 0 }
  const started = Date.now()
  const s = await db.session()
  try {
    // A session of its own: the default schema it gets here never leaks into the pool
    if (plan.schema) await s.query(isPg(t) ? `SET search_path TO ${ident(t, plan.schema)}, public` : `USE ${ident(t, plan.schema)}`)
    let tx = false
    if (isPg(t)) {
      const code = stmts.map((x) => codeOnly(x, t).trim())
      let old = false
      if (code.some((x) => ADD_VALUE.test(x))) old = Number((await s.query('SHOW server_version_num')).rows[0][0]) < 120000
      tx = !code.some((x) => OUTSIDE_TX.some((r) => r.test(x)) || (old && ADD_VALUE.test(x)))
      if (tx) await s.query('BEGIN')
    }
    for (let i = 0; i < stmts.length; i++) {
      try {
        await s.query(stmts[i])
      } catch (e) {
        if (tx) await s.query('ROLLBACK').catch(() => undefined)
        const first = stmts[i].replace(/\s+/g, ' ').slice(0, 200)
        const outcome = tx || i === 0 ? 'Nothing was changed' + (tx ? ': the whole run was rolled back.' : '.')
          : `The first ${i} statement${i === 1 ? '' : 's'} already took effect${isPg(t) ? '' : ' (MySQL commits DDL at once)'}; fix this one and run the rest.`
        throw new Error(`Statement ${i + 1} of ${stmts.length} failed: ${first}\n${(e as Error).message}\n${outcome}`)
      }
    }
    if (tx) await s.query('COMMIT')
    return { executed: stmts.length, ms: Date.now() - started }
  } finally {
    await s.close()
  }
}
