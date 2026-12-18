// The table designer: what the designer starts from, and the minimal ALTERs for what the person changed. Pure: no database.
import type { DbType } from './ddev'
import { collatable, foreignKeySql, isCharType, keyList, myColumn, myIndexSql, pgColumn, pgIndexSql, tableDdl, type XColumn, type XFk, type XIndex } from './ddlsql'
import type { ColumnInfo, ForeignKey, IndexInfo, SqlPlan, TableDesign, TableStructure } from './protocol'
import { ident, isPg, literal, qualified } from './sqltext'

// What the plain design has no room for rides along as optional fields; absent (undefined) means "keep what the table has"
type DCol = TableDesign['columns'][number] & { generated?: string | null; generatedKind?: string | null; collation?: string | null; charset?: string | null; invisible?: boolean; srid?: number | null }
type DIndex = TableDesign['indexes'][number] & { suffix?: string[]; include?: string[]; viaConstraint?: boolean; deferrable?: string | null; constraintDef?: string | null }
type DFk = TableDesign['foreignKeys'][number] & { deferrable?: string | null }
type XDesign = Omit<TableDesign, 'columns' | 'indexes' | 'foreignKeys'> & { columns: DCol[]; indexes: DIndex[]; foreignKeys: DFk[] }
type DCheck = TableDesign['checks'][number]

export function designOf(s: TableStructure): TableDesign {
  const pk = s.indexes.find((i) => i.primary)
  return {
    name: s.name, comment: s.comment, engine: s.engine ?? undefined, collation: s.collation ?? undefined,
    columns: s.columns.map((c: XColumn): DCol => ({
      from: c.name, name: c.name, type: c.type, nullable: c.nullable, default: c.default, identity: c.identity, onUpdate: c.onUpdate, comment: c.comment,
      generated: c.generated, generatedKind: c.generatedKind, collation: c.collation, charset: c.charset, invisible: c.invisible, srid: c.srid
    })),
    primaryKey: pk ? [...pk.columns] : [],
    indexes: s.indexes.filter((i) => !i.primary).map((i: XIndex): DIndex => ({
      from: i.name, name: i.name, columns: [...i.columns], unique: i.unique, method: i.method, where: i.where,
      suffix: i.suffix && [...i.suffix], include: i.include && [...i.include], viaConstraint: i.constraint !== null, deferrable: i.deferrable, constraintDef: i.constraintDef
    })),
    foreignKeys: s.foreignKeys.map((f: XFk): DFk => ({ from: f.name, name: f.name, columns: [...f.columns], refSchema: f.refSchema, refTable: f.refTable, refColumns: [...f.refColumns], onUpdate: f.onUpdate, onDelete: f.onDelete, deferrable: f.deferrable })),
    checks: s.checks.map((c) => ({ from: c.name, name: c.name, expression: c.expression }))
  }
}

// ---------- comparing pieces ----------

const nz = (x: string | null | undefined): string => (x ?? '').replace(/\s+/g, ' ').trim()
const PG_ALIAS: Record<string, string> = {
  int: 'integer', int4: 'integer', int8: 'bigint', int2: 'smallint', varchar: 'character varying', char: 'character', bpchar: 'character', bool: 'boolean',
  float8: 'double precision', float4: 'real', decimal: 'numeric', timestamptz: 'timestamp with time zone', timetz: 'time with time zone',
  timestamp: 'timestamp without time zone', time: 'time without time zone'
}
const MY_ALIAS: Record<string, string> = { integer: 'int', bool: 'tinyint(1)', boolean: 'tinyint(1)', real: 'double', dec: 'decimal', fixed: 'decimal', numeric: 'decimal' }

/** A type written one way or another ("int4", "varchar(10)") in one comparable form. */
function canonType(type: DbType, t: string): string {
  // letter case counts inside quotes (enum labels)
  const s = nz(t).replace(/'(?:[^']|'')*'|[^']+/g, (m) => (m[0] === "'" ? m : m.toLowerCase()))
  const at = s.search(/[([]/)
  const head = at < 0 ? s : s.slice(0, at)
  const rest = at < 0 ? '' : s.slice(at)
  if (isPg(type)) return (PG_ALIAS[head.trim()] ?? head.trim()) + rest
  // MySQL 8 prints no display width for integers, 5.7 does
  const plain = /^(tinyint|smallint|mediumint|int|bigint)$/.test(head.trim()) && /^\(\d+\)/.test(rest) && !(head.trim() === 'tinyint' && rest.startsWith('(1)')) ? rest.replace(/^\(\d+\)/, '') : rest
  return (MY_ALIAS[head.trim()] ?? head.trim()) + plain
}

const INTS = ['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint']
/** A note when the new type may lose or refuse existing values; null when it only widens. */
function typeWarning(type: DbType, name: string, from: string, to: string): string | null {
  const [a, b] = [canonType(type, from), canonType(type, to)]
  if (a === b) return null
  const parse = (t: string) => /^([^([]*)(?:\((\d+)(?:\s*,\s*(\d+))?\))?(.*)$/.exec(t)
  const [pa, pb] = [parse(a), parse(b)]
  if (pa && pb && pa[1].trim() === pb[1].trim() && pa[4] === pb[4]) {
    if (pa[2] && pb[2] && (Number(pb[2]) < Number(pa[2]) || Number(pb[3] ?? 0) < Number(pa[3] ?? 0))) return `Column ${name}: ${from} -> ${to} is narrower; longer or more precise values are cut or refused.`
    return null
  }
  const rank = (t: string) => INTS.indexOf((t.match(/^[a-z]+/) ?? [''])[0])
  const textual = (t: string) => /^(character varying|varchar|text|character|char|longtext|mediumtext|tinytext)/.test(t)
  if (rank(a) >= 0 && rank(b) >= 0) return rank(b) < rank(a) ? `Column ${name}: ${from} -> ${to} is a smaller integer type; large values make the statement fail.` : null
  if (textual(a) && /^(text|longtext|mediumtext)$/.test(b)) return null
  return `Column ${name}: the type changes from ${from} to ${to}; every existing value must convert, or the statement fails.`
}

/** A default as comparable text: the server adds a cast to a string literal ('x'::character varying). */
const defText = (x: string | null | undefined): string => nz(x).replace(/^('(?:[^']|'')*')::[a-z_ ]+(?:\(\d+(?:,\s*\d+)?\))?(?:\[\])?$/i, '$1')

const eqList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
const rule = (type: DbType, v: string | null) => (!v || v === 'NO ACTION' || (!isPg(type) && v === 'RESTRICT') ? 'NO ACTION' : v)

// ---------- validation ----------

function validate(type: DbType, d: TableDesign): void {
  if (!d.name.trim()) throw new Error('The table name is empty.')
  const key = (n: string) => (isPg(type) ? n : n.toLowerCase())
  const seen = new Set<string>()
  d.columns.forEach((c, i) => {
    if (!c.name.trim()) throw new Error(`Column ${i + 1} has no name.`)
    if (!c.type.trim()) throw new Error(`Column "${c.name}" has no type.`)
    if (seen.has(key(c.name))) throw new Error(`Column "${c.name}" appears twice.`)
    seen.add(key(c.name))
  })
  if (!d.columns.length) throw new Error('A table needs at least one column.')
  const has = (n: string) => seen.has(key(n))
  const plain = (c: string) => (c.startsWith('(') ? null : c)
  const needCols = (what: string, cols: string[]) => {
    if (!cols.length) throw new Error(`${what} has no columns.`)
    for (const c of cols) { const p = plain(c); if (p !== null && !has(p)) throw new Error(`${what} names column "${p}", which the table does not have.`) }
  }
  if (d.primaryKey.length) needCols('The primary key', d.primaryKey)
  const names = new Set<string>()
  for (const i of d.indexes) {
    needCols(`Index "${i.name}"`, i.columns)
    if (i.name && names.has(key(i.name))) throw new Error(`Index name "${i.name}" is used twice.`)
    names.add(key(i.name))
  }
  const cons = new Set<string>()
  for (const f of d.foreignKeys) {
    needCols(`Foreign key "${f.name}"`, f.columns)
    if (!f.refTable.trim() || !f.refColumns.length) throw new Error(`Foreign key "${f.name}" does not say which table and columns it points to.`)
    if (f.refColumns.length !== f.columns.length) throw new Error(`Foreign key "${f.name}" has ${f.columns.length} column(s) but points to ${f.refColumns.length}.`)
    if (f.name && cons.has(key(f.name))) throw new Error(`Constraint name "${f.name}" is used twice.`)
    cons.add(key(f.name))
  }
  for (const c of d.checks) {
    if (!c.expression.trim()) throw new Error(`Check "${c.name}" has no expression.`)
    if (c.name && cons.has(key(c.name))) throw new Error(`Constraint name "${c.name}" is used twice.`)
    cons.add(key(c.name))
  }
}

// ---------- the plan ----------

const pkNames = (d: TableDesign) => new Set(d.primaryKey)

/** The table the design describes, as a structure (for CREATE TABLE). */
function structureOf(type: DbType, schema: string, d: XDesign): TableStructure {
  const pk = pkNames(d)
  const columns: ColumnInfo[] = d.columns.map((c) => ({
    name: c.name, type: c.type, nullable: pk.has(c.name) ? false : c.nullable, pk: pk.has(c.name), hasDefault: c.default !== null || c.identity !== null, default: c.default,
    comment: nz(c.comment) ? c.comment : null, identity: c.identity, generated: c.generated ?? null, generatedKind: c.generatedKind ?? null, onUpdate: c.onUpdate ?? null,
    charset: c.charset ?? null, collation: c.collation ?? null, enumValues: null, invisible: c.invisible, srid: c.srid
  } as XColumn))
  const idx = (name: string, cols: string[], unique: boolean, primary: boolean, method: string | null, where: string | null = null, x: Partial<DIndex> = {}): XIndex =>
    ({ name, columns: cols, unique, primary, method, where, definition: null, constraint: x.viaConstraint ? name : null, suffix: x.suffix, include: x.include, deferrable: x.deferrable, constraintDef: x.constraintDef })
  return {
    schema, name: d.name, kind: 'table', comment: nz(d.comment) ? d.comment : null, engine: d.engine ?? null, charset: null, collation: d.collation ?? null, owner: null, rows: null, bytes: null,
    columns,
    indexes: [...(d.primaryKey.length ? [idx('', d.primaryKey, true, true, null)] : []), ...d.indexes.map((i) => idx(i.name, i.columns, i.unique, false, i.method, i.where ?? null, i))],
    foreignKeys: d.foreignKeys.map((f) => ({ ...f, refSchema: f.refSchema || schema })),
    checks: d.checks, triggers: [], referencedBy: []
  }
}

export function designPlan(type: DbType, original: TableStructure | null, design: TableDesign, schema: string): SqlPlan {
  validate(type, design)
  if (!original) return { statements: tableDdl(type, structureOf(type, schema, design as XDesign), { qualify: true }), warnings: [] }
  if (original.kind !== 'table') throw new Error(`${original.name} is a ${original.kind}; only tables can be designed.`)
  const c = changesOf(type, original, design, schema)
  return { statements: (isPg(type) ? pgDialect : myDialect).build(c), warnings: c.warnings }
}

/** What differs, in words: "column price: numeric(10,2) -> numeric(12,2)". Empty when nothing does. */
export function designDetails(type: DbType, original: TableStructure, design: TableDesign, schema: string): string[] {
  validate(type, design)
  const c = changesOf(type, original, design, schema)
  const out: string[] = []
  const v = (x: string | null | undefined) => (x === null || x === undefined || x === '' ? 'none' : x)
  if (c.renamed) out.push(`table name: ${c.o.name} -> ${c.d.name}`)
  if (c.commentChanged) out.push(`table comment: ${v(c.o.comment)} -> ${v(c.d.comment)}`)
  if (c.engineChanged) out.push(`engine: ${v(c.o.engine)} -> ${v(c.d.engine)}`)
  if (c.collationChanged) out.push(`collation: ${v(c.o.collation)} -> ${v(c.d.collation)}`)
  for (const x of c.dropCols) out.push(`column ${x.name}: ${c.regen.includes(x.name) ? 'generation changed' : 'removed'}`)
  for (const x of c.addCols) if (!c.regen.includes(x.name)) out.push(`column ${x.name}: added (${x.type})`)
  for (const k of c.keptCols) {
    const n = k.o.name
    if (k.o.name !== k.d.name) out.push(`column ${n}: renamed to ${k.d.name}`)
    if (k.type) out.push(`column ${n}: ${k.o.type} -> ${k.d.type}`)
    if (k.nullable) out.push(`column ${n}: ${k.o.nullable ? 'NULL -> NOT NULL' : 'NOT NULL -> NULL'}`)
    if (k.def) out.push(`column ${n}: default ${v(k.o.default)} -> ${v(k.d.default)}`)
    if (k.identity) out.push(`column ${n}: ${v(k.o.identity)} -> ${v(k.d.identity)}`)
    if (k.onUpdate) out.push(`column ${n}: on update ${v(k.o.onUpdate)} -> ${v(k.d.onUpdate)}`)
    if (k.comment) out.push(`column ${n}: comment changed`)
    if (k.coll) out.push(`column ${n}: collation ${v(k.o.collation)} -> ${v(k.d.collation)}`)
    if (k.attrs) out.push(`column ${n}: invisible / SRID changed`)
  }
  if (c.pkChanged) out.push(`primary key: (${(c.o.indexes.find((i) => i.primary)?.columns ?? []).join(', ')}) -> (${c.d.primaryKey.join(', ')})`)
  const word = (kind: string, dropped: string[], added: string[], renamed: string[]) => {
    for (const n of dropped) out.push(`${kind} ${n}: ${added.includes(n) ? 'changed' : 'removed'}`)
    for (const n of added) if (!dropped.includes(n)) out.push(`${kind} ${n}: added`)
    for (const n of renamed) out.push(`${kind} ${n}`)
  }
  word('index', c.idxDrop.map((i) => i.name), c.idxAdd.map((i) => i.name), c.idxRename.map((r) => `${r.o.name}: renamed to ${r.to}`))
  word('foreign key', c.fkDrop.map((f) => f.name), c.fkAdd.map((f) => f.name), c.fkRename.map((r) => `${r.o.name}: renamed to ${r.to}`))
  word('check', c.ckDrop.map((k) => k.name), c.ckAdd.map((k) => k.name), c.ckRename.map((r) => `${r.name}: renamed to ${r.to}`))
  return out
}

type Dialect = {
  /** Statements in the order they must run. */
  build(c: Changes): string[]
}

/** Everything that differs, found the same way for both servers. */
type Changes = {
  type: DbType
  schema: string
  tbl: string
  o: TableStructure
  d: XDesign
  renamed: boolean
  warnings: string[]
  dropCols: ColumnInfo[]
  /** Columns dropped only to be added again (their generation changed). */
  regen: string[]
  addCols: DCol[]
  keptCols: Array<{ o: XColumn; d: DCol; type: boolean; nullable: boolean; def: boolean; identity: boolean; onUpdate: boolean; comment: boolean; coll: boolean; attrs: boolean; any: boolean }>
  pkChanged: boolean
  pkDrop: IndexInfo | null
  idxDrop: IndexInfo[]
  idxRename: Array<{ o: IndexInfo; to: string }>
  idxAdd: DIndex[]
  fkDrop: ForeignKey[]
  fkRename: Array<{ o: ForeignKey; to: string }>
  fkAdd: DFk[]
  ckDrop: Array<{ name: string }>
  ckRename: Array<{ name: string; to: string }>
  ckAdd: DCheck[]
  commentChanged: boolean
  engineChanged: boolean
  collationChanged: boolean
  eff(c: DCol): boolean
}

function changesOf(type: DbType, o: TableStructure, design: TableDesign, schema: string): Changes {
  const d = design as XDesign
  const key = (n: string) => (isPg(type) ? n : n.toLowerCase())
  const warnings: string[] = []
  const pk = pkNames(d)
  const eff = (c: DCol) => (pk.has(c.name) ? false : c.nullable)
  const oCols = new Map(o.columns.map((c) => [c.name, c]))
  for (const c of d.columns) if (c.from !== null && !oCols.has(c.from)) throw new Error(`Column "${c.from}" is not in table "${o.name}" any more: reload the designer.`)
  const fromSet = new Set(d.columns.map((c) => c.from).filter((x): x is string => x !== null))
  const ren = new Map<string, string>()
  for (const c of d.columns) if (c.from !== null) ren.set(c.from, c.name)
  const trCol = (c: string) => (c.startsWith('(') ? c : (ren.get(c) ?? c))
  const tr = (l: string[]) => l.map(trCol)
  const renamed = key(d.name) !== key(o.name) || d.name !== o.name

  const dropCols = o.columns.filter((c) => !fromSet.has(c.name))
  for (const c of dropCols) warnings.push(`Column ${c.name} and all its data will be deleted.`)
  const addCols = d.columns.filter((c) => c.from === null)
  // generated <-> plain, or another generation expression: no ALTER does that, the column is made again
  const regen: string[] = []
  const regenFrom: string[] = []
  const genChanged = (oc: ColumnInfo, c: DCol) => c.generated !== undefined && (nz(oc.generated) !== nz(c.generated) || (!!oc.generated && (oc.generatedKind ?? 'STORED') !== (c.generatedKind ?? 'STORED')))
  for (const c of d.columns) {
    const oc = c.from !== null ? oCols.get(c.from)! : null
    if (oc && genChanged(oc, c)) {
      regen.push(c.name); regenFrom.push(oc.name); dropCols.push(oc); addCols.push(c)
      warnings.push(`Column ${oc.name}: ${oc.generated ? 'its generated values are dropped' : 'its stored values are dropped'} and the column is created again (${c.generated ? 'values are recomputed' : 'values are lost'}).`)
    }
  }
  const keptCols = d.columns.filter((c) => c.from !== null && !regen.includes(c.name)).map((c) => {
    const oc = oCols.get(c.from!)! as XColumn
    const generated = oc.generated !== null
    const ch = {
      o: oc, d: c,
      type: canonType(type, oc.type) !== canonType(type, c.type),
      nullable: oc.nullable !== eff(c),
      def: !generated && defText(oc.default) !== defText(c.default),
      identity: !generated && oc.identity !== c.identity,
      onUpdate: !isPg(type) && !generated && c.onUpdate !== undefined && nz(oc.onUpdate) !== nz(c.onUpdate),
      comment: nz(oc.comment) !== nz(c.comment),
      coll: c.collation !== undefined && (isPg(type) ? collatable(c.type) : isCharType(c.type)) && (c.collation ?? null) !== (oc.collation ?? null),
      attrs: (c.invisible !== undefined && !!c.invisible !== !!oc.invisible) || (c.srid !== undefined && (c.srid ?? null) !== (oc.srid ?? null)),
      any: false
    }
    ch.any = ch.type || ch.nullable || ch.def || ch.identity || ch.onUpdate || ch.comment || ch.coll || ch.attrs || oc.name !== c.name
    if (ch.type) { const w = typeWarning(type, oc.name, oc.type, c.type); if (w) warnings.push(w) }
    if (ch.nullable && oc.nullable && c.default === null) warnings.push(`Column ${c.name} becomes NOT NULL without a default: the change fails when a row has NULL there.`)
    return ch
  })
  for (const a of addCols) if (!eff(a) && a.default === null && !a.identity && o.rows !== 0) warnings.push(`New column ${a.name} is NOT NULL without a default: the change fails when the table already has rows.`)

  // primary key
  const oPk = o.indexes.find((i) => i.primary) ?? null
  const pkRegen = !!oPk && oPk.columns.some((x) => regenFrom.includes(x))
  const pkChanged = pkRegen || !eqList(tr(oPk?.columns ?? []), d.primaryKey)
  if (pkChanged) warnings.push(`The primary key changes${o.referencedBy.length ? `; foreign keys of ${[...new Set(o.referencedBy.map((r) => r.table))].join(', ')} point at it and may block this` : ''}.`)

  // indexes
  const oIdx = new Map(o.indexes.filter((i) => !i.primary).map((i) => [i.name, i]))
  const idxDrop: IndexInfo[] = []; const idxRename: Changes['idxRename'] = []; const idxAdd: DIndex[] = []
  const usedIdx = new Set<string>()
  const defMethod = 'btree'
  /** The index to create in place of `oi`: what the form says, and what the old one had where the form is silent. */
  const reAdd = (i: DIndex, oi: XIndex): DIndex => {
    const keep = eqList(tr(oi.columns), i.columns)
    let def = i.constraintDef
    let via = i.viaConstraint
    // an EXCLUDE constraint has no column-list form: it is rebuilt from its definition, or replaced by a plain index, loudly
    if (oi.constraintDef && def === undefined) {
      if (keep && oi.unique === i.unique && eqList(tr(oi.columns), oi.columns)) { def = oi.constraintDef; via = true }
      else {
        def = null; via = false
        warnings.push(`Index ${oi.name} is an exclusion constraint (${oi.constraintDef}); the change replaces it with a plain index, so the exclusion rule is gone.`)
      }
    }
    return { ...i, suffix: i.suffix ?? (keep ? oi.suffix : undefined), include: i.include ?? (keep ? tr(oi.include ?? []) : undefined),
      viaConstraint: def ? true : via === false ? false : i.unique && (via ?? oi.constraint !== null),
      deferrable: i.deferrable !== undefined ? i.deferrable : keep ? oi.deferrable : undefined, constraintDef: def }
  }
  const pad = (l: string[] | undefined, n: number) => Array.from({ length: n }, (_, k) => nz(l?.[k]))
  for (const i of d.indexes) {
    const oi = (i.from !== null ? oIdx.get(i.from) : undefined) as XIndex | undefined
    if (i.from !== null && !oi) throw new Error(`Index "${i.from}" is not in table "${o.name}" any more: reload the designer.`)
    if (!oi) { idxAdd.push(i); continue }
    usedIdx.add(oi.name)
    const colsSame = eqList(tr(oi.columns), i.columns)
    const same = colsSame && oi.unique === i.unique && (oi.method ?? defMethod).toLowerCase() === (i.method ?? defMethod).toLowerCase() && nz(oi.where) === nz(i.where)
      && (i.suffix === undefined || eqList(pad(i.suffix, i.columns.length), pad(oi.suffix, i.columns.length)))
      && (i.include === undefined || eqList(i.include, tr(oi.include ?? [])))
      && (i.viaConstraint === undefined || i.viaConstraint === (oi.constraint !== null))
      && (i.deferrable === undefined || nz(i.deferrable) === nz(oi.deferrable))
      && (i.constraintDef === undefined || nz(i.constraintDef) === nz(oi.constraintDef))
    if (same) { if (oi.name !== i.name && i.name) idxRename.push({ o: oi, to: i.name }); continue }
    // the new index keeps DESC, INCLUDE, prefixes and operator classes while its columns are the old ones
    const keep = colsSame
    const lost = !keep && (oi.suffix?.some((x) => x) || oi.include?.length) && i.suffix === undefined && i.include === undefined
    if (lost) warnings.push(`Index ${oi.name}: its columns change, so its DESC / INCLUDE / operator class / prefix length settings are lost.`)
    idxDrop.push(oi)
    idxAdd.push(reAdd(i, oi))
  }
  // MySQL makes an index named like the foreign key for it; while that key stays, so does its index
  const fkIndex = (oi: IndexInfo) => !isPg(type) && d.foreignKeys.some((f) => f.name === oi.name && eqList(f.columns, tr(oi.columns)))
  for (const oi of oIdx.values()) if (!usedIdx.has(oi.name) && !fkIndex(oi)) idxDrop.push(oi)
  for (const i of [...idxDrop, ...(pkChanged && oPk ? [oPk] : [])])
    if ((i.unique || i.primary) && o.referencedBy.length) warnings.push(`Index ${i.name} may be what foreign keys of other tables rely on.`)

  // foreign keys
  const oFk = new Map(o.foreignKeys.map((f) => [f.name, f]))
  const fkDrop: ForeignKey[] = []; const fkRename: Changes['fkRename'] = []; const fkAdd: DFk[] = []
  const usedFk = new Set<string>()
  for (const f of d.foreignKeys) {
    const of = f.from !== null ? oFk.get(f.from) : undefined
    if (f.from !== null && !of) throw new Error(`Foreign key "${f.from}" is not in table "${o.name}" any more: reload the designer.`)
    if (!of) { fkAdd.push(f); continue }
    usedFk.add(of.name)
    const selfRef = of.refSchema === o.schema && of.refTable === o.name
    const same = eqList(tr(of.columns), f.columns) && (f.refSchema || schema) === of.refSchema && f.refTable === (selfRef ? d.name : of.refTable)
      && eqList(selfRef ? tr(of.refColumns) : of.refColumns, f.refColumns) && rule(type, of.onUpdate) === rule(type, f.onUpdate) && rule(type, of.onDelete) === rule(type, f.onDelete)
      && (f.deferrable === undefined || nz(f.deferrable) === nz((of as XFk).deferrable))
    if (!same) { fkDrop.push(of); fkAdd.push(f) } else if (of.name !== f.name && f.name) { if (isPg(type)) fkRename.push({ o: of, to: f.name }); else { fkDrop.push(of); fkAdd.push(f) } }
  }
  for (const of of o.foreignKeys) if (!usedFk.has(of.name)) fkDrop.push(of)

  // checks
  const oCk = new Map(o.checks.map((c) => [c.name, c]))
  const ckDrop: Changes['ckDrop'] = []; const ckRename: Changes['ckRename'] = []; const ckAdd: DCheck[] = []
  const usedCk = new Set<string>()
  for (const c of d.checks) {
    const oc = c.from !== null ? oCk.get(c.from) : undefined
    if (c.from !== null && !oc) throw new Error(`Check "${c.from}" is not in table "${o.name}" any more: reload the designer.`)
    if (!oc) { ckAdd.push(c); continue }
    usedCk.add(oc.name)
    if (nz(oc.expression) !== nz(c.expression)) { ckDrop.push(oc); ckAdd.push(c) }
    else if (oc.name !== c.name && c.name) { if (isPg(type)) ckRename.push({ name: oc.name, to: c.name }); else { ckDrop.push(oc); ckAdd.push(c) } }
  }
  for (const oc of o.checks) if (!usedCk.has(oc.name)) ckDrop.push(oc)

  // A column made again takes its indexes, keys and checks with it: put every one of them back from its current definition
  if (regenFrom.length) {
    const uses = (cols: string[]) => cols.some((x) => regenFrom.includes(x))
    // names outside string literals: "a", `a`, or a bare word
    const mentions = (text: string) => regenFrom.some((n) => new RegExp(`(^|[^\\w$])["\`]?${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["\`]?($|[^\\w$])`).test(text.replace(/'(?:[^']|'')*'/g, "''")))
    for (const oi of oIdx.values() as Iterable<XIndex>) {
      const text = [oi.definition ?? '', oi.where ?? '', oi.constraintDef ?? '', ...oi.include ?? [], ...oi.columns.filter((c) => c.startsWith('('))].join(' ')
      if (!usedIdx.has(oi.name) || idxDrop.includes(oi) || !(uses(oi.columns) || uses(oi.include ?? []) || mentions(text))) continue
      const di = d.indexes.find((x) => x.from === oi.name)!
      idxDrop.push(oi)
      idxAdd.push(reAdd(di, oi))
    }
    for (const of of o.foreignKeys) {
      if (!usedFk.has(of.name) || fkDrop.includes(of) || !uses(of.columns)) continue
      fkDrop.push(of)
      fkAdd.push(d.foreignKeys.find((x) => x.from === of.name)!)
    }
    for (const oc of o.checks) {
      if (!usedCk.has(oc.name) || ckDrop.includes(oc) || !mentions(oc.expression)) continue
      ckDrop.push(oc)
      ckAdd.push(d.checks.find((x) => x.from === oc.name)!)
    }
    for (const r of o.referencedBy) if (r.refColumns.some((x) => regenFrom.includes(x)))
      warnings.push(`Foreign key ${r.name} of table ${r.table} points at a column that is made again; the database drops it and it must be created again by hand.`)
    for (const n of regenFrom) if (o.indexes.some((i) => i.primary && i.columns.includes(n))) warnings.push(`Column ${n} is part of the primary key, which is dropped and created again with it.`)
  }

  const ch: Changes = {
    type, schema, tbl: qualified(type, schema, o.name), o, d, renamed, warnings, dropCols, regen, addCols, keptCols: keptCols.filter((k) => k.any), pkChanged, pkDrop: pkChanged ? oPk : null,
    idxDrop, idxRename, idxAdd, fkDrop, fkRename, fkAdd, ckDrop, ckRename, ckAdd,
    commentChanged: nz(o.comment) !== nz(d.comment),
    engineChanged: !isPg(type) && !!d.engine && nz(d.engine).toLowerCase() !== nz(o.engine).toLowerCase(),
    collationChanged: !isPg(type) && !!d.collation && nz(d.collation).toLowerCase() !== nz(o.collation).toLowerCase(),
    eff
  }
  return ch
}

/** REFERENCES target of a new foreign key; a self-reference points at the table's current name. */
function refTarget(c: Changes, f: DFk): string {
  const schema = f.refSchema || c.schema
  return qualified(c.type, schema, schema === c.o.schema && f.refTable === c.d.name && c.renamed ? c.o.name : f.refTable)
}

// ---------- PostgreSQL ----------

const pgDialect: Dialect = {
  build(c) {
    const t = c.type
    const out: string[] = []
    const alterTable = (...clauses: string[]) => out.push(`ALTER TABLE ${c.tbl} ${clauses.join(', ')}`)
    const idxName = (n: string) => qualified(t, c.schema, n)
    // 1. drop what the column changes would trip over
    for (const f of c.fkDrop) alterTable(`DROP CONSTRAINT ${ident(t, f.name)}`)
    for (const k of c.ckDrop) alterTable(`DROP CONSTRAINT ${ident(t, k.name)}`)
    for (const i of c.idxDrop) out.push(i.constraint ? `ALTER TABLE ${c.tbl} DROP CONSTRAINT ${ident(t, i.constraint)}` : `DROP INDEX ${idxName(i.name)}`)
    if (c.pkDrop) alterTable(`DROP CONSTRAINT ${ident(t, c.pkDrop.constraint ?? c.pkDrop.name)}`)
    // 2. columns
    for (const col of c.dropCols) alterTable(`DROP COLUMN ${ident(t, col.name)}`)
    for (const k of c.keptCols) if (k.o.name !== k.d.name) alterTable(`RENAME COLUMN ${ident(t, k.o.name)} TO ${ident(t, k.d.name)}`.replace('ALTER TABLE', ''))
    for (const a of c.addCols) {
      const info: ColumnInfo = { name: a.name, type: a.type, nullable: c.eff(a), pk: false, hasDefault: false, default: a.generated ? null : a.default, comment: null, identity: a.generated ? null : a.identity, generated: a.generated ?? null, generatedKind: a.generatedKind ?? null, onUpdate: null, charset: null, collation: a.collation ?? null, enumValues: null }
      alterTable(`ADD COLUMN ${pgColumn(c.o.name, info)}`)
    }
    for (const k of c.keptCols) {
      const col = ident(t, k.d.name)
      const clauses: string[] = []
      const hadDefault = k.o.default !== null
      if (hadDefault && (k.d.default === null || k.type || k.coll) && !k.o.generated) clauses.push(`ALTER COLUMN ${col} DROP DEFAULT`)
      if (clauses.length) alterTable(...clauses)
      if (k.type || k.coll) alterTable(`ALTER COLUMN ${col} TYPE ${k.d.type}${k.coll ? (k.d.collation ? ` COLLATE ${ident(t, k.d.collation)}` : ' COLLATE "default"') : ''} USING ${col}::${k.d.type}`)
      if (k.nullable) alterTable(`ALTER COLUMN ${col} ${c.eff(k.d) ? 'DROP' : 'SET'} NOT NULL`)
      if (k.identity) {
        const as = k.d.identity === 'identity always' ? 'ALWAYS' : 'BY DEFAULT'
        if (!k.d.identity) alterTable(`ALTER COLUMN ${col} DROP IDENTITY`)
        else if (!k.o.identity) alterTable(`ALTER COLUMN ${col} ADD GENERATED ${as} AS IDENTITY`)
        else alterTable(`ALTER COLUMN ${col} SET GENERATED ${as}`)
      }
      if (k.d.default !== null && !k.o.generated && (k.def || ((k.type || k.coll) && hadDefault))) alterTable(`ALTER COLUMN ${col} SET DEFAULT ${k.d.default}`)
    }
    // 3. keys and constraints again
    if (c.pkChanged && c.d.primaryKey.length) alterTable(`ADD PRIMARY KEY (${c.d.primaryKey.map((x) => ident(t, x)).join(', ')})`)
    for (const r of c.idxRename) out.push(r.o.constraint ? `ALTER TABLE ${c.tbl} RENAME CONSTRAINT ${ident(t, r.o.constraint)} TO ${ident(t, r.to)}` : `ALTER INDEX ${idxName(r.o.name)} RENAME TO ${ident(t, r.to)}`)
    for (const i of c.idxAdd) {
      if (i.viaConstraint && (i.unique || i.constraintDef)) alterTable(`ADD CONSTRAINT ${ident(t, i.name)} ${i.constraintDef ?? `UNIQUE ${keyList(t, i.columns, i.suffix, i.include)}${i.deferrable ? ' ' + i.deferrable : ''}`}`)
      else out.push(pgIndexSql(c.tbl, { ...i, where: i.where ?? null }))
    }
    for (const f of c.fkRename) alterTable(`RENAME CONSTRAINT ${ident(t, f.o.name)} TO ${ident(t, f.to)}`)
    for (const k of c.ckRename) alterTable(`RENAME CONSTRAINT ${ident(t, k.name)} TO ${ident(t, k.to)}`)
    for (const k of c.ckAdd) alterTable(`ADD ${k.name ? `CONSTRAINT ${ident(t, k.name)} ` : ''}CHECK (${k.expression})`)
    for (const f of c.fkAdd) alterTable(`ADD ${foreignKeySql(t, f, refTarget(c, f))}`)
    // 4. comments, then the table's own name
    const cm = (v: string | null | undefined) => (nz(v) ? literal(t, v!) : 'NULL')
    for (const a of c.addCols) if (nz(a.comment)) out.push(`COMMENT ON COLUMN ${c.tbl}.${ident(t, a.name)} IS ${cm(a.comment)}`)
    for (const k of c.keptCols) if (k.comment) out.push(`COMMENT ON COLUMN ${c.tbl}.${ident(t, k.d.name)} IS ${cm(k.d.comment)}`)
    if (c.commentChanged) out.push(`COMMENT ON TABLE ${c.tbl} IS ${cm(c.d.comment)}`)
    if (c.renamed) alterTable(`RENAME TO ${ident(t, c.d.name)}`)
    return out
  }
}

// ---------- MySQL / MariaDB ----------

const myDialect: Dialect = {
  build(c) {
    const t = c.type
    const out: string[] = []
    const run = (clauses: string[]) => { if (clauses.length) out.push(`ALTER TABLE ${c.tbl}\n  ${clauses.join(',\n  ')}`) }
    // 1. drop foreign keys first (they hold on to indexes and columns), then checks and indexes
    const drop: string[] = []
    for (const f of c.fkDrop) drop.push(`DROP FOREIGN KEY ${ident(t, f.name)}`)
    for (const k of c.ckDrop) drop.push(`DROP ${t === 'mariadb' ? 'CONSTRAINT' : 'CHECK'} ${ident(t, k.name)}`)
    for (const i of c.idxDrop) drop.push(`DROP INDEX ${ident(t, i.name)}`)
    run(drop)
    // 2. columns, the primary key (one statement: an AUTO_INCREMENT column must stay a key throughout), table options
    const mid: string[] = []
    for (const col of c.dropCols) mid.push(`DROP COLUMN ${ident(t, col.name)}`)
    const base = (x: string) => /^[a-z]+/i.exec(x)?.[0].toLowerCase()
    for (const k of c.keptCols) {
      const o = k.o
      // the character set belongs to the old type: it stays only while the type family does
      const keepSet = base(o.type) === base(k.d.type)
      const explicit = k.d.collation !== undefined
      const info: XColumn = {
        ...o, name: k.d.name, type: k.d.type, nullable: c.eff(k.d), default: o.generated ? null : k.d.default, identity: o.generated ? null : k.d.identity,
        onUpdate: o.generated ? null : k.d.onUpdate === undefined ? o.onUpdate : k.d.onUpdate, comment: nz(k.d.comment) ? k.d.comment : null,
        charset: explicit ? (k.d.charset ?? null) : keepSet ? o.charset : null, collation: explicit ? k.d.collation ?? null : keepSet ? o.collation : null,
        invisible: k.d.invisible ?? o.invisible, srid: k.d.srid !== undefined ? k.d.srid : o.srid
      }
      mid.push(`${o.name === k.d.name ? 'MODIFY' : `CHANGE ${ident(t, o.name)}`} ${myColumn(t, info)}`)
    }
    for (const a of c.addCols) {
      const info: XColumn = { name: a.name, type: a.type, nullable: c.eff(a), pk: false, hasDefault: false, default: a.generated ? null : a.default, comment: nz(a.comment) ? a.comment : null, identity: a.generated ? null : a.identity, generated: a.generated ?? null, generatedKind: a.generatedKind ?? null, onUpdate: a.onUpdate ?? null, charset: a.charset ?? null, collation: a.collation ?? null, enumValues: null, invisible: a.invisible, srid: a.srid }
      mid.push(`ADD COLUMN ${myColumn(t, info)}`)
    }
    if (c.pkChanged) {
      if (c.pkDrop) mid.push('DROP PRIMARY KEY')
      if (c.d.primaryKey.length) mid.push(`ADD PRIMARY KEY (${c.d.primaryKey.map((x) => ident(t, x)).join(', ')})`)
    }
    for (const r of c.idxRename) mid.push(`RENAME INDEX ${ident(t, r.o.name)} TO ${ident(t, r.to)}`)
    if (c.engineChanged) mid.push(`ENGINE=${c.d.engine}`)
    if (c.collationChanged) mid.push(`COLLATE=${c.d.collation}`)
    if (c.commentChanged) mid.push(`COMMENT=${literal(t, nz(c.d.comment) ? c.d.comment! : '')}`)
    run(mid)
    // 3. indexes, foreign keys, checks
    const add: string[] = []
    for (const i of c.idxAdd) add.push(`ADD ${myIndexSql(t, { name: i.name, columns: i.columns, unique: i.unique, method: i.method, suffix: i.suffix })}`)
    for (const f of c.fkAdd) add.push(`ADD ${foreignKeySql(t, f, refTarget(c, f))}`)
    for (const k of c.ckAdd) add.push(`ADD ${k.name ? `CONSTRAINT ${ident(t, k.name)} ` : ''}CHECK (${k.expression})`)
    run(add)
    if (c.renamed) out.push(`RENAME TABLE ${c.tbl} TO ${qualified(t, c.schema, c.d.name)}`)
    return out
  }
}
