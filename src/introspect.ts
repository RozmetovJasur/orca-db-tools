// Reading structure: databases, schemas, objects, tables with columns/keys, and the completion map.
// PostgreSQL is read with search_path = <schema>, pg_catalog, so names of the schema itself print bare
// (the same text in two schemas) and everything else prints qualified.
import { objects, type Db, type Queryable } from './conn'
import type { DbType } from './ddev'
import type {
  Cell, ColumnInfo, DatabaseInfo, DbObject, ForeignKey, IndexInfo, ObjectKind, SchemaInfo, TableStructure, TriggerInfo
} from './protocol'
import { keyList, type PgExtra, type XColumn, type XFk, type XIndex } from './ddlsql'
import { ident, isPg, literal, qualified } from './sqltext'


export type { PgExtra }
export type Loaded = TableStructure & { pg?: PgExtra }

const MY_SYSTEM = ['information_schema', 'mysql', 'performance_schema', 'sys']
const num = (v: Cell): number | null => (v === null || v === undefined || v === '' ? null : Number(v))
const yes = (v: Cell): boolean => v === 't' || v === 'true' || v === '1' || v === 'YES'
const text = (v: Cell): string | null => (v === null || v === '' ? null : v)

/** Elements of a PostgreSQL array in its text form: {a,"b c","d\"e"}. */
export function pgArray(s: Cell): string[] {
  if (!s || s === '{}') return []
  const out: string[] = []
  let i = 1
  while (i < s.length - 1) {
    if (s[i] === '"') {
      let v = ''
      i++
      while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; v += s[i++] }
      out.push(v)
      i++
    } else {
      let j = i
      while (j < s.length - 1 && s[j] !== ',') j++
      out.push(s.slice(i, j))
      i = j
    }
    if (s[i] === ',') i++
  }
  return out
}

/** Runs reads on one PostgreSQL connection that has the schema first on the search path. */
async function withPath<T>(db: Db, schema: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (!isPg(db.type)) return fn(db)
  return db.tx(async (q) => {
    await q.query(`SELECT set_config('search_path', $1, true)`, [`${ident(db.type, schema)}, pg_catalog`])
    return fn(q)
  })
}

// ---------- databases, schemas ----------

export async function databases(db: Db): Promise<DatabaseInfo[]> {
  if (!isPg(db.type)) return []
  const r = await objects(db, `SELECT datname AS name, datname = current_database() AS cur FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname`)
  return r.map((x) => ({ name: x.name as string, current: yes(x.cur) }))
}

export async function schemas(db: Db): Promise<SchemaInfo[]> {
  if (isPg(db.type)) {
    const r = await objects(db, `SELECT nspname AS name, current_schema() AS cur FROM pg_namespace
      WHERE nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp%' ORDER BY nspname`)
    const cur = (r[0]?.cur as string | null) ?? 'public'
    return r.map((x) => ({ name: x.name as string, system: /^pg_/.test(x.name as string) || x.name === 'information_schema', isDefault: x.name === (r.some((y) => y.name === cur) ? cur : 'public') }))
  }
  const r = await objects(db, `SELECT SCHEMA_NAME AS name, DATABASE() AS cur FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME`)
  const cur = db.database || (r[0]?.cur as string | null) || ''
  return r.map((x) => ({ name: x.name as string, system: MY_SYSTEM.includes((x.name as string).toLowerCase()), isDefault: x.name === cur }))
}

// ---------- objects of a schema ----------

const KIND_ORDER: ObjectKind[] = ['table', 'view', 'matview', 'foreign', 'sequence', 'function', 'procedure', 'trigger', 'type', 'event', 'extension']
const PG_REL: Record<string, ObjectKind> = { r: 'table', p: 'table', v: 'view', m: 'matview', f: 'foreign', S: 'sequence' }
const NOT_EXT = (cls: string, oid: string) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${cls}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`

export async function listObjects(db: Db, schema: string): Promise<DbObject[]> {
  const out: DbObject[] = []
  const add = (kind: ObjectKind, name: string, o: Partial<DbObject> = {}) =>
    out.push({ schema, name, kind, id: name, comment: null, rows: null, bytes: null, detail: null, ...o })
  if (isPg(db.type)) {
    const rels = await objects(db, `SELECT c.relname AS name, c.relkind AS k, obj_description(c.oid, 'pg_class') AS comment,
        CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint END AS nrows,
        CASE WHEN c.relkind IN ('r','p','m') THEN pg_total_relation_size(c.oid) END AS bytes,
        (SELECT pc.relname FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent WHERE i.inhrelid = c.oid) AS parent
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f','S') AND ${NOT_EXT('pg_class', 'c.oid')}
        AND (c.relkind <> 'S' OR NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a','i') AND d.refclassid = 'pg_class'::regclass))`, [schema])
    for (const x of rels) {
      const kind = PG_REL[x.k as string]
      add(kind, x.name as string, { comment: text(x.comment), rows: kind === 'table' || kind === 'matview' ? num(x.nrows) : null, bytes: num(x.bytes), detail: x.parent ? `partition of ${x.parent}` : null })
    }
    const procs = await objects(db, `SELECT p.proname AS name, p.prokind AS k, pg_get_function_identity_arguments(p.oid) AS idargs, pg_get_function_arguments(p.oid) AS args, obj_description(p.oid, 'pg_proc') AS comment
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.prokind IN ('f','p','a','w') AND ${NOT_EXT('pg_proc', 'p.oid')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'i')`, [schema])
    for (const x of procs) add(x.k === 'p' ? 'procedure' : 'function', x.name as string, { id: `${x.name}(${x.idargs})`, detail: x.args as string, comment: text(x.comment) })
    const trg = await objects(db, `SELECT t.tgname AS name, c.relname AS tbl, obj_description(t.oid, 'pg_trigger') AS comment
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgparentid = 0 AND ${NOT_EXT('pg_trigger', 't.oid')}`, [schema])
    for (const x of trg) add('trigger', x.name as string, { id: `${x.tbl}.${x.name}`, detail: x.tbl as string, comment: text(x.comment) })
    const types = await objects(db, `SELECT t.typname AS name, t.typtype AS k, obj_description(t.oid, 'pg_type') AS comment, CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) END AS base
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1 AND t.typtype IN ('e','c','d','r') AND (t.typtype <> 'c' OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
        AND ${NOT_EXT('pg_type', 't.oid')}`, [schema])
    const word: Record<string, string> = { e: 'enum', c: 'composite', r: 'range' }
    for (const x of types) add('type', x.name as string, { detail: (x.base as string | null) ?? word[x.k as string], comment: text(x.comment) })
    const ext = await objects(db, `SELECT e.extname AS name, e.extversion AS ver, obj_description(e.oid, 'pg_extension') AS comment
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = $1`, [schema])
    for (const x of ext) add('extension', x.name as string, { detail: x.ver as string, comment: text(x.comment) })
  } else {
    const tabs = await objects(db, `SELECT TABLE_NAME AS name, TABLE_TYPE AS tt, TABLE_COMMENT AS comment, TABLE_ROWS AS nrows, DATA_LENGTH AS dl, INDEX_LENGTH AS il
      FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [schema])
    for (const x of tabs) {
      const tt = x.tt as string
      if (tt === 'BASE TABLE') add('table', x.name as string, { comment: text(x.comment), rows: num(x.nrows), bytes: (num(x.dl) ?? 0) + (num(x.il) ?? 0) })
      else if (tt === 'SEQUENCE') add('sequence', x.name as string)
      else add('view', x.name as string)
    }
    const params = await objects(db, `SELECT SPECIFIC_NAME AS name, ROUTINE_TYPE AS tt, PARAMETER_MODE AS pmode, PARAMETER_NAME AS pname, DTD_IDENTIFIER AS dtd
      FROM information_schema.PARAMETERS WHERE SPECIFIC_SCHEMA = ? AND ORDINAL_POSITION > 0 ORDER BY SPECIFIC_NAME, ORDINAL_POSITION`, [schema]).catch(() => [])
    const args = new Map<string, string[]>()
    for (const p of params) {
      const k = `${p.tt}:${p.name}`
      args.set(k, [...(args.get(k) ?? []), [p.pmode, p.pname, p.dtd].filter(Boolean).join(' ')])
    }
    const rout = await objects(db, `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS tt, ROUTINE_COMMENT AS comment FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?`, [schema])
    for (const x of rout) add(x.tt === 'PROCEDURE' ? 'procedure' : 'function', x.name as string, { comment: text(x.comment), detail: (args.get(`${x.tt}:${x.name}`) ?? []).join(', ') })
    const trg = await objects(db, `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?`, [schema])
    for (const x of trg) add('trigger', x.name as string, { id: `${x.tbl}.${x.name}`, detail: x.tbl as string })
    const ev = await objects(db, `SELECT EVENT_NAME AS name, EVENT_COMMENT AS comment FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?`, [schema]).catch(() => [])
    for (const x of ev) add('event', x.name as string, { comment: text(x.comment) })
  }
  return out.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name))
}

// ---------- tables ----------

export async function tableStructure(db: Db, schema: string, table: string): Promise<TableStructure> {
  const [one] = await loadStructures(db, schema, table)
  if (!one) throw new Error(`"${schema}"."${table}" does not exist (or is not a table, view or sequence this user can see).`)
  return one
}

/** Every table of a schema with columns, keys and references, in a few queries. */
export const graph = (db: Db, schema: string): Promise<TableStructure[]> => loadStructures(db, schema, null)

export function loadStructures(db: Db, schema: string, table: string | null): Promise<Loaded[]> {
  return isPg(db.type) ? withPath(db, schema, (q) => loadPg(q, schema, table)) : loadMy(db, db.type, schema, table)
}

const empty = (schema: string, name: string, kind: ObjectKind): Loaded => ({
  schema, name, kind, comment: null, engine: null, charset: null, collation: null, owner: null, rows: null, bytes: null,
  columns: [], indexes: [], foreignKeys: [], checks: [], triggers: [], referencedBy: []
})
const push = <T>(m: Map<string, T[]>, k: string, v: T) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]) }

// ---- PostgreSQL

const REL = `SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relispartition, c.relowner, c.reltuples, c.relpartbound, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND (($2::text IS NULL AND c.relkind IN ('r','p')) OR (c.relname = $2::text AND c.relkind IN ('r','p','v','m','f')))`
const ACTION: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
const PG_KIND: Record<string, ObjectKind> = { r: 'table', p: 'table', v: 'view', m: 'matview', f: 'foreign' }

async function loadPg(q: Queryable, schema: string, table: string | null): Promise<Loaded[]> {
  const p = [schema, table]
  const [rels, cols, idx, fks, refs, chk, trg] = await Promise.all([
    objects(q, `SELECT r.oid::text AS oid, r.relname AS name, r.relkind AS k, r.relpersistence AS pers, obj_description(r.oid, 'pg_class') AS comment, pg_get_userbyid(r.relowner) AS owner,
        CASE WHEN r.reltuples >= 0 THEN r.reltuples::bigint END AS nrows,
        CASE WHEN r.relkind IN ('r','p','m') THEN pg_total_relation_size(r.oid) END AS bytes,
        CASE WHEN r.relkind = 'p' THEN pg_get_partkeydef(r.oid) END AS partkey,
        (SELECT i.inhparent::regclass::text FROM pg_inherits i WHERE i.inhrelid = r.oid AND r.relispartition) AS parent,
        CASE WHEN r.relispartition THEN pg_get_expr(r.relpartbound, r.oid) END AS bound,
        (SELECT s.srvname FROM pg_foreign_table ft JOIN pg_foreign_server s ON s.oid = ft.ftserver WHERE ft.ftrelid = r.oid) AS server,
        (SELECT ft.ftoptions FROM pg_foreign_table ft WHERE ft.ftrelid = r.oid) AS fopts, r.reloptions AS ropts
      FROM (${REL}) r ORDER BY r.relname`, p),
    objects(q, `SELECT a.attrelid::text AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, a.attidentity AS ident, a.attgenerated AS gen,
        pg_get_expr(d.adbin, d.adrelid, true) AS def, col_description(a.attrelid, a.attnum) AS comment,
        CASE WHEN a.attcollation <> t.typcollation THEN co.collname END AS coll,
        CASE WHEN t.typtype = 'e' THEN ARRAY(SELECT enumlabel FROM pg_enum WHERE enumtypid = t.oid ORDER BY enumsortorder) END AS labels
      FROM pg_attribute a JOIN (${REL}) r ON r.oid = a.attrelid JOIN pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum LEFT JOIN pg_collation co ON co.oid = a.attcollation
      WHERE a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`, p),
    objects(q, `SELECT ix.indrelid::text AS rel, ic.relname AS name, ix.indisunique AS uniq, ix.indisprimary AS prim, am.amname AS method,
        pg_get_expr(ix.indpred, ix.indrelid, true) AS pred, pg_get_indexdef(ix.indexrelid, 0, true) AS def, ic.relispartition AS inherited,
        ARRAY(SELECT CASE WHEN ix.indkey[k - 1] = 0 THEN '(' || pg_get_indexdef(ix.indexrelid, k, true) || ')'
                          ELSE (SELECT attname FROM pg_attribute WHERE attrelid = ix.indrelid AND attnum = ix.indkey[k - 1]) END
              FROM generate_series(1, ix.indnkeyatts::int) k ORDER BY k) AS cols,
        ARRAY(SELECT concat_ws(' ', CASE WHEN ix.indcollation[k - 1] <> t.typcollation THEN 'COLLATE ' || quote_ident(cl.collname) END,
                CASE WHEN NOT oc.opcdefault THEN CASE WHEN pg_opclass_is_visible(oc.oid) THEN quote_ident(oc.opcname) ELSE quote_ident(on_.nspname) || '.' || quote_ident(oc.opcname) END END,
                CASE WHEN (ix.indoption[k - 1]::int & 1) = 1 THEN 'DESC' END,
                CASE WHEN (ix.indoption[k - 1]::int & 1) = 1 AND (ix.indoption[k - 1]::int & 2) = 0 THEN 'NULLS LAST'
                     WHEN (ix.indoption[k - 1]::int & 1) = 0 AND (ix.indoption[k - 1]::int & 2) = 2 THEN 'NULLS FIRST' END)
              FROM generate_series(1, ix.indnkeyatts::int) k JOIN pg_opclass oc ON oc.oid = ix.indclass[k - 1] JOIN pg_namespace on_ ON on_.oid = oc.opcnamespace
                JOIN pg_type t ON t.oid = oc.opcintype LEFT JOIN pg_collation cl ON cl.oid = ix.indcollation[k - 1] ORDER BY k) AS suffix,
        ARRAY(SELECT a.attname FROM generate_series(ix.indnkeyatts::int + 1, ix.indnatts::int) k JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ix.indkey[k - 1] ORDER BY k) AS incl,
        co.conname AS con, pg_get_constraintdef(co.oid, true) AS condef, co.condeferrable AS defer, co.condeferred AS deferred
      FROM pg_index ix JOIN (${REL}) r ON r.oid = ix.indrelid JOIN pg_class ic ON ic.oid = ix.indexrelid JOIN pg_am am ON am.oid = ic.relam
        LEFT JOIN pg_constraint co ON co.conindid = ix.indexrelid AND co.conrelid = ix.indrelid AND co.contype IN ('p','u','x')
      ORDER BY ix.indisprimary DESC, ic.relname`, p),
    objects(q, `SELECT c.conrelid::text AS rel, c.conname AS name, rn.nspname AS refschema, rc.relname AS reftable,
        ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o) AS cols,
        ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o) AS refcols,
        c.confupdtype AS upd, c.confdeltype AS del, c.condeferrable AS defer, c.condeferred AS deferred
      FROM pg_constraint c JOIN (${REL}) r ON r.oid = c.conrelid JOIN pg_class rc ON rc.oid = c.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE c.contype = 'f' AND c.conparentid = 0 ORDER BY c.conname`, p),
    objects(q, `SELECT c.confrelid::text AS rel, c.conname AS name, sn.nspname AS schema, sc.relname AS tbl,
        ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o) AS cols,
        ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o) AS refcols
      FROM pg_constraint c JOIN (${REL}) r ON r.oid = c.confrelid JOIN pg_class sc ON sc.oid = c.conrelid JOIN pg_namespace sn ON sn.oid = sc.relnamespace
      WHERE c.contype = 'f' AND c.conparentid = 0 ORDER BY sc.relname, c.conname`, p),
    objects(q, `SELECT c.conrelid::text AS rel, c.conname AS name, pg_get_expr(c.conbin, c.conrelid, true) AS expr
      FROM pg_constraint c JOIN (${REL}) r ON r.oid = c.conrelid WHERE c.contype = 'c' AND c.conislocal ORDER BY c.conname`, p),
    objects(q, `SELECT t.tgrelid::text AS rel, t.tgname AS name, t.tgtype::int AS tt, pg_get_triggerdef(t.oid, true) AS def
      FROM pg_trigger t JOIN (${REL}) r ON r.oid = t.tgrelid WHERE NOT t.tgisinternal AND t.tgparentid = 0 ORDER BY t.tgname`, p)
  ])
  const by = (rows: Array<Record<string, Cell>>) => { const m = new Map<string, Array<Record<string, Cell>>>(); for (const x of rows) push(m, x.rel as string, x); return m }
  const [colBy, idxBy, fkBy, refBy, chkBy, trgBy] = [cols, idx, fks, refs, chk, trg].map(by)
  return rels.map((r) => {
    const s: Loaded = empty(schema, r.name as string, PG_KIND[r.k as string])
    s.comment = text(r.comment); s.owner = text(r.owner); s.rows = num(r.nrows); s.bytes = num(r.bytes)
    const extra: PgExtra = {
      unlogged: r.pers === 'u', partitionBy: text(r.partkey), partitionOf: r.parent ? { parent: r.parent as string, bound: r.bound as string } : null,
      constraintDefs: {}, inheritedIndexes: [], foreign: r.server ? { server: r.server as string, options: pgArray(r.fopts) } : null,
      reloptions: pgArray(r.ropts)
    }
    const rel = r.oid as string
    for (const x of idxBy.get(rel) ?? []) {
      const condef = text(x.condef)
      s.indexes.push({
        name: x.name as string, columns: pgArray(x.cols), unique: yes(x.uniq), primary: yes(x.prim), method: x.method as string, where: text(x.pred),
        definition: x.def as string, constraint: (x.con as string | null) ?? null,
        suffix: pgArray(x.suffix), include: pgArray(x.incl),
        deferrable: x.con && yes(x.defer) ? `DEFERRABLE${yes(x.deferred) ? ' INITIALLY DEFERRED' : ''}` : null,
        constraintDef: condef && /^EXCLUDE/.test(condef) ? condef : null
      } as XIndex)
      if (x.con) extra.constraintDefs[x.con as string] = x.condef as string
      if (yes(x.inherited)) extra.inheritedIndexes.push(x.name as string)
    }
    const pk = new Set(s.indexes.find((i) => i.primary)?.columns ?? [])
    s.columns = (colBy.get(rel) ?? []).map((x): ColumnInfo => {
      const gen = (x.gen as string) ? ((x.gen as string) === 'v' ? 'VIRTUAL' : 'STORED') : null
      const identity = x.ident === 'a' ? 'identity always' : x.ident === 'd' ? 'identity by default' : null
      const def = gen ? null : text(x.def)
      return {
        name: x.name as string, type: x.type as string, nullable: !yes(x.notnull), pk: pk.has(x.name as string), hasDefault: def !== null || identity !== null,
        default: def, comment: text(x.comment), identity, generated: gen ? text(x.def) : null, generatedKind: gen, onUpdate: null,
        charset: null, collation: text(x.coll), enumValues: x.labels ? pgArray(x.labels) : null
      }
    })
    s.foreignKeys = (fkBy.get(rel) ?? []).map((x): XFk => ({
      deferrable: yes(x.defer) ? `DEFERRABLE${yes(x.deferred) ? ' INITIALLY DEFERRED' : ''}` : null,
      name: x.name as string, columns: pgArray(x.cols), refSchema: x.refschema as string, refTable: x.reftable as string, refColumns: pgArray(x.refcols),
      onUpdate: ACTION[x.upd as string] ?? null, onDelete: ACTION[x.del as string] ?? null
    }))
    s.referencedBy = (refBy.get(rel) ?? []).map((x) => ({ name: x.name as string, schema: x.schema as string, table: x.tbl as string, columns: pgArray(x.cols), refColumns: pgArray(x.refcols) }))
    s.checks = (chkBy.get(rel) ?? []).map((x) => ({ name: x.name as string, expression: x.expr as string }))
    s.triggers = (trgBy.get(rel) ?? []).map((x): TriggerInfo => {
      const t = Number(x.tt)
      const ev = [t & 4 ? 'INSERT' : '', t & 8 ? 'DELETE' : '', t & 16 ? 'UPDATE' : '', t & 32 ? 'TRUNCATE' : ''].filter(Boolean).join(' OR ')
      return { name: x.name as string, timing: t & 64 ? 'INSTEAD OF' : t & 2 ? 'BEFORE' : 'AFTER', events: ev, definition: x.def as string }
    })
    s.pg = extra
    return s
  })
}

// ---- MySQL / MariaDB

const NUMERIC = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|bool|boolean)$/i
const TEMPORAL = /^(timestamp|datetime|date|time)$/i

/** True when the first "(" closes at the very end, i.e. the text is already one parenthesised expression. */
function wrapped(e: string): boolean {
  if (!e.startsWith('(')) return false
  let depth = 0
  for (let i = 0; i < e.length; i++) {
    if (e[i] === '(') depth++
    else if (e[i] === ')' && --depth === 0) return i === e.length - 1
  }
  return false
}

/** One spelling of "now": MariaDB prints current_timestamp(), MySQL CURRENT_TIMESTAMP. */
const now = (e: string | null): string | null => e?.replace(/^current_timestamp(?:\(\)|(\(\d+\)))?$/i, 'CURRENT_TIMESTAMP$1') ?? null

/** The default of a MySQL/MariaDB column as an SQL expression (information_schema gives bare strings for literals). */
export function myDefault(type: DbType, dataType: string, raw: Cell, extra: string): string | null {
  if (raw === null) return null
  // MariaDB already prints expressions: 'abc', 0, current_timestamp(), and the text NULL
  if (type === 'mariadb') return raw === 'NULL' ? null : now(raw)
  if (/DEFAULT_GENERATED/i.test(extra)) return /^current_timestamp(\(\d*\))?$/i.test(raw) || wrapped(raw) ? raw : `(${raw})`
  if (NUMERIC.test(dataType)) return raw
  if (TEMPORAL.test(dataType) && /^(current_timestamp|now|localtime|localtimestamp)(\(\d*\))?$/i.test(raw)) return raw
  return literal('mysql', raw)
}

function enumLabels(columnType: string): string[] | null {
  const m = /^(?:enum|set)\((.*)\)$/is.exec(columnType)
  if (!m) return null
  return [...m[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'"))
}

async function loadMy(db: Db, type: DbType, schema: string, table: string | null): Promise<Loaded[]> {
  const tf = table === null ? '' : ' AND TABLE_NAME = ?'
  const p = table === null ? [schema] : [schema, table]
  const tabs = await objects(db, `SELECT TABLE_NAME AS name, TABLE_TYPE AS tt, ENGINE AS eng, TABLE_COLLATION AS coll, TABLE_COMMENT AS comment, TABLE_ROWS AS nrows, DATA_LENGTH AS dl, INDEX_LENGTH AS il
    FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?${table === null ? " AND TABLE_TYPE = 'BASE TABLE'" : tf} ORDER BY TABLE_NAME`, p)
  const colSql = (srid: string) => `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name, COLUMN_TYPE AS ctype, DATA_TYPE AS dtype, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def, EXTRA AS extra,
      COLUMN_COMMENT AS comment, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll, GENERATION_EXPRESSION AS gen, ${srid} AS srid
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?${tf} ORDER BY TABLE_NAME, ORDINAL_POSITION`
  const cols = await objects(db, colSql('SRS_ID'), p).catch(() => objects(db, colSql('NULL'), p))
  const statsSql = (expr: string) => `SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, NON_UNIQUE AS nu, COLUMN_NAME AS col, SUB_PART AS sub, INDEX_TYPE AS method, COLLATION AS dir, ${expr} AS expr
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ?${tf} ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`
  const idx = table === null && !tabs.length ? [] : await objects(db, statsSql('EXPRESSION'), p).catch(() => objects(db, statsSql('NULL'), p))
  const fkSql = (where: string) => `SELECT k.TABLE_SCHEMA AS ts, k.TABLE_NAME AS tbl, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS rs,
      k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc, r.UPDATE_RULE AS ur, r.DELETE_RULE AS dr
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
    WHERE k.REFERENCED_TABLE_NAME IS NOT NULL AND ${where} ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`
  const fks = await objects(db, fkSql(`k.TABLE_SCHEMA = ?${table === null ? '' : ' AND k.TABLE_NAME = ?'}`), p)
  const refs = await objects(db, fkSql(`k.REFERENCED_TABLE_SCHEMA = ?${table === null ? '' : ' AND k.REFERENCED_TABLE_NAME = ?'}`), p)
  // CHECK_CONSTRAINTS has no table column in MySQL 8 and does not exist in 5.7
  const chk = await objects(db, `SELECT t.TABLE_NAME AS tbl, c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS expr
    FROM information_schema.CHECK_CONSTRAINTS c JOIN information_schema.TABLE_CONSTRAINTS t
      ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME AND t.CONSTRAINT_TYPE = 'CHECK'
    WHERE c.CONSTRAINT_SCHEMA = ?${table === null ? '' : ' AND t.TABLE_NAME = ?'} ORDER BY c.CONSTRAINT_NAME`, p).catch(() => [])
  const trg = await objects(db, `SELECT EVENT_OBJECT_TABLE AS tbl, TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS ev, ACTION_STATEMENT AS stmt
    FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?${table === null ? '' : ' AND EVENT_OBJECT_TABLE = ?'} ORDER BY TRIGGER_NAME`, p).catch(() => [])
  const by = (rows: Array<Record<string, Cell>>) => { const m = new Map<string, Array<Record<string, Cell>>>(); for (const x of rows) push(m, x.tbl as string, x); return m }
  const [colBy, idxBy, fkBy, chkBy, trgBy] = [cols, idx, fks, chk, trg].map(by)
  const refBy = new Map<string, Array<Record<string, Cell>>>()
  for (const x of refs) if (x.rs === schema) push(refBy, x.rt as string, x)
  const groupBy = <T extends Record<string, Cell>>(rows: T[], key: string) => { const m = new Map<string, T[]>(); for (const x of rows) push(m, x[key] as string, x); return m }
  const out = tabs.map((t) => {
    const name = t.name as string
    const view = t.tt !== 'BASE TABLE'
    const s = empty(schema, name, view ? 'view' : 'table')
    s.engine = text(t.eng); s.collation = text(t.coll); s.charset = s.collation ? s.collation.split('_')[0] : null
    s.comment = view ? null : text(t.comment); s.rows = view ? null : num(t.nrows); s.bytes = view ? null : (num(t.dl) ?? 0) + (num(t.il) ?? 0)
    for (const [iname, list] of groupBy(idxBy.get(name) ?? [], 'name')) {
      const columns = list.map((x) => (x.expr ? `(${x.expr})` : (x.col as string)))
      // prefix length and DESC go after the column name
      const suffix = list.map((x) => `${x.sub ? `(${x.sub})` : ''}${x.dir === 'D' ? `${x.sub ? ' ' : ''}DESC` : ''}`)
      const primary = iname === 'PRIMARY'
      const unique = list[0].nu === '0'
      const method = list[0].method as string
      const kw = method === 'FULLTEXT' ? 'FULLTEXT ' : method === 'SPATIAL' ? 'SPATIAL ' : unique ? 'UNIQUE ' : ''
      const parts = keyList(type, columns, suffix)
      s.indexes.push({
        name: iname, columns, unique, primary, method, where: null, constraint: null, suffix,
        definition: primary ? `PRIMARY KEY ${parts}` : `CREATE ${kw}INDEX ${ident(type, iname)} ON ${ident(type, name)} ${parts}`
      } as XIndex)
    }
    s.indexes.sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name))
    const pk = new Set(s.indexes.find((i) => i.primary)?.columns ?? [])
    s.columns = (colBy.get(name) ?? []).map((x): XColumn => {
      const extra = (x.extra as string) ?? ''
      const gen = /(VIRTUAL|STORED|PERSISTENT) GENERATED/i.exec(extra)
      const def = gen ? null : myDefault(type, x.dtype as string, x.def, extra)
      const identity = /auto_increment/i.test(extra) ? 'auto_increment' : null
      // Only a column setting that differs from the table's is reported
      const coll = text(x.coll)
      return {
        name: x.name as string, type: x.ctype as string, nullable: x.nullable === 'YES', pk: pk.has(x.name as string), hasDefault: def !== null || identity !== null,
        default: def, comment: text(x.comment), identity, generated: gen ? text(x.gen) : null, generatedKind: gen ? (gen[1].toUpperCase() === 'VIRTUAL' ? 'VIRTUAL' : 'STORED') : null,
        onUpdate: now(/on update (\S+)/i.exec(extra)?.[1] ?? null),
        charset: coll && coll !== s.collation ? text(x.cs) : null, collation: coll && coll !== s.collation ? coll : null,
        enumValues: enumLabels(x.ctype as string),
        invisible: /\bINVISIBLE\b/i.test(extra), srid: num(x.srid)
      }
    })
    for (const [fname, list] of groupBy(fkBy.get(name) ?? [], 'name'))
      s.foreignKeys.push({
        name: fname, columns: list.map((x) => x.col as string), refSchema: list[0].rs as string, refTable: list[0].rt as string, refColumns: list.map((x) => x.rc as string),
        onUpdate: text(list[0].ur), onDelete: text(list[0].dr)
      })
    for (const [fname, list] of groupBy(refBy.get(name) ?? [], 'name'))
      s.referencedBy.push({ name: fname, schema: list[0].ts as string, table: list[0].tbl as string, columns: list.map((x) => x.col as string), refColumns: list.map((x) => x.rc as string) })
    s.checks = (chkBy.get(name) ?? []).map((x) => ({ name: x.name as string, expression: x.expr as string }))
    s.triggers = (trgBy.get(name) ?? []).map((x) => ({
      name: x.name as string, timing: x.timing as string, events: x.ev as string,
      definition: `CREATE TRIGGER ${ident(type, x.name as string)} ${x.timing} ${x.ev} ON ${ident(type, name)} FOR EACH ROW ${x.stmt}`
    }))
    return s
  })
  // information_schema escapes quotes and backslashes inside expressions twice: SHOW CREATE TABLE is the text that runs
  const tricky = /\\|_[a-z0-9]+'/i
  for (const s of out) {
    const hit = s.columns.some((c) => tricky.test(c.generated ?? '') || tricky.test(c.default ?? '')) || s.checks.some((c) => tricky.test(c.expression))
    if (!hit || s.kind !== 'table' || type === 'mariadb') continue
    const r = await db.query(`SHOW CREATE TABLE ${qualified(type, schema, s.name)}`).catch(() => null)
    if (!r) continue
    const parsed = parseCreate(r.rows[0]?.[1] ?? '')
    for (const c of s.columns) {
      const x = parsed.columns.get(c.name)
      if (x?.gen !== undefined && c.generated) c.generated = x.gen
      if (x?.def !== undefined && c.default !== null && !/^current_timestamp/i.test(c.default)) c.default = wrapped(x.def) ? x.def : `(${x.def})`
    }
    for (const c of s.checks) { const e = parsed.checks.get(c.name); if (e !== undefined) c.expression = e }
  }
  return out
}

/** Index of the ")" closing the "(" at `i`, skipping quoted text. */
function closing(sql: string, i: number): number {
  let depth = 0
  for (let j = i; j < sql.length; j++) {
    const ch = sql[j]
    if (ch === "'" || ch === '"' || ch === '`') {
      for (j++; j < sql.length && sql[j] !== ch; j++) if (sql[j] === '\\' && ch !== '`') j++
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return j
  }
  return -1
}

/** Like indexOf, but never inside quoted text: a comment may spell anything, " DEFAULT (" too. */
function outside(sql: string, marker: string): number {
  for (let j = 0; j < sql.length; j++) {
    if (sql.startsWith(marker, j)) return j
    const ch = sql[j]
    if (ch === "'" || ch === '"' || ch === '`') for (j++; j < sql.length && sql[j] !== ch; j++) if (sql[j] === '\\' && ch !== '`') j++
  }
  return -1
}

/** Generated expressions, expression defaults and check clauses out of a SHOW CREATE TABLE text. */
export function parseCreate(sql: string): { columns: Map<string, { gen?: string; def?: string }>; checks: Map<string, string> } {
  const out = { columns: new Map<string, { gen?: string; def?: string }>(), checks: new Map<string, string>() }
  const open = sql.indexOf(' (\n')
  if (open < 0) return out
  const end = closing(sql, open + 1)
  const body = sql.slice(open + 3, end < 0 ? sql.length : end)
  // items are separated by a comma and a line break outside quotes and brackets
  const items: string[] = []
  let from = 0
  for (let j = 0; j < body.length; j++) {
    const ch = body[j]
    if (ch === "'" || ch === '"' || ch === '`') { for (j++; j < body.length && body[j] !== ch; j++) if (body[j] === '\\' && ch !== '`') j++; continue }
    if (ch === '(') { j = closing(body, j); if (j < 0) break; continue }
    if (ch === ',' && body[j + 1] === '\n') { items.push(body.slice(from, j)); from = j + 2 }
  }
  items.push(body.slice(from))
  const inner = (item: string, marker: string): string | undefined => {
    const at = outside(item, marker)
    if (at < 0) return undefined
    const o = at + marker.length - 1
    const c = closing(item, o)
    return c < 0 ? undefined : item.slice(o + 1, c)
  }
  for (const raw of items) {
    const item = raw.trim()
    const col = /^`((?:[^`]|``)*)`/.exec(item)
    if (col) {
      const name = col[1].replace(/``/g, '`')
      out.columns.set(name, { gen: inner(item, ' AS ('), def: inner(item, ' DEFAULT (') })
      continue
    }
    const ck = /^CONSTRAINT `((?:[^`]|``)*)` CHECK \(/.exec(item)
    if (ck) out.checks.set(ck[1].replace(/``/g, '`'), inner(item, ' CHECK (') ?? inner(item, 'CHECK (') ?? '')
  }
  return out
}

// ---------- completion ----------

export async function completion(db: Db): Promise<{ schemas: Record<string, Record<string, string[]>>; functions: string[] }> {
  const out: Record<string, Record<string, string[]>> = {}
  let fn: Array<Record<string, Cell>>
  let rows: Array<Record<string, Cell>>
  if (isPg(db.type)) {
    const sys = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`
    rows = await objects(db, `SELECT n.nspname AS s, c.relname AS t, a.attname AS c FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${sys} AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY n.nspname, c.relname, a.attnum`)
    fn = await objects(db, `SELECT DISTINCT p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${sys} AND ${NOT_EXT('pg_proc', 'p.oid')} ORDER BY 1`)
  } else {
    const sys = `TABLE_SCHEMA NOT IN (${MY_SYSTEM.map((x) => literal('mysql', x)).join(',')})`
    rows = await objects(db, `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE ${sys} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`)
    fn = await objects(db, `SELECT DISTINCT ROUTINE_NAME AS f FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA NOT IN (${MY_SYSTEM.map((x) => literal('mysql', x)).join(',')}) ORDER BY 1`)
  }
  for (const x of rows) ((out[x.s as string] ??= {})[x.t as string] ??= []).push(x.c as string)
  return { schemas: out, functions: fn.map((x) => x.f as string) }
}
