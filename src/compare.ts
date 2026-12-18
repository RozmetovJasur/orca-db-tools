// Schema compare: what the target needs to look like the source, as items with the statements that do it.
import type { Db } from './conn'
import { foreignKeySql, objectDdl, tableDdl, actionPlan } from './ddl'
import { designDetails, designOf, designPlan } from './design'
import { graph, listObjects, type Loaded } from './introspect'
import type { CompareItem, DbObject, ObjectKind, TableDesign, TableStructure } from './protocol'
import { ident, isPg, literal, qualified, splitStatements } from './sqltext'

type Progress = (done: number, total: number, message: string) => void

const TEXT_KINDS: ObjectKind[] = ['extension', 'type', 'sequence', 'function', 'procedure', 'view', 'matview', 'foreign', 'trigger', 'event']
// Creation order of the text kinds; routines come before tables so defaults and checks can call them
const RANK: Record<string, number> = { extension: 0, type: 1, sequence: 2, function: 3, procedure: 3, table: 4, foreign: 6, view: 6, matview: 7, trigger: 8, event: 9 }
const script = (statements: string[]) => statements.map((s) => s.replace(/;+\s*$/, '') + ';').join('\n\n')
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Normal form of a DDL text: names of its own schema removed, DEFINER gone, blanks collapsed. */
function normal(db: Db, text: string, schema: string): string {
  const q = ident(db.type, schema)
  let s = text.split(`${q}.`).join('')
  if (isPg(db.type)) s = s.replace(new RegExp(`(?<![\\w"$])${esc(schema)}\\.`, 'g'), '')
  else s = s.replace(/\bDEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`\s*/g, '').replace(/ AUTO_INCREMENT=\d+/g, '')
  return s.replace(/ WITH SCHEMA \S+/, '').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim()
}

const mapSchema = (from: string, to: string) => (x: string) => (x === from ? to : x)

/** The source structure as it will look in the target schema. */
function toTarget(s: Loaded, from: string, to: string, sameServer: boolean): Loaded {
  const m = mapSchema(from, to)
  return {
    ...s, schema: to, foreignKeys: s.foreignKeys.map((f) => ({ ...f, refSchema: m(f.refSchema) })),
    engine: sameServer ? s.engine : null, collation: sameServer ? s.collation : null, charset: sameServer ? s.charset : null
  }
}

/** The design that turns the target table into the source one; items are matched by name. */
function desiredDesign(src: Loaded, target: TableStructure): TableDesign {
  const d = designOf(src)
  const has = (names: string[]) => new Set(names)
  const [cols, idx, fks, cks] = [has(target.columns.map((c) => c.name)), has(target.indexes.map((i) => i.name)), has(target.foreignKeys.map((f) => f.name)), has(target.checks.map((c) => c.name))]
  return {
    ...d,
    columns: d.columns.map((c) => ({ ...c, from: cols.has(c.name) ? c.name : null })),
    indexes: d.indexes.map((i) => ({ ...i, from: idx.has(i.name) ? i.name : null })),
    foreignKeys: d.foreignKeys.map((f) => ({ ...f, from: fks.has(f.name) ? f.name : null })),
    checks: d.checks.map((c) => ({ ...c, from: cks.has(c.name) ? c.name : null }))
  }
}

/** Tables first that others point at (foreign keys, partition parents); cycles are broken in name order. */
function creationOrder(tables: Loaded[]): Loaded[] {
  const names = new Set(tables.map((t) => t.name))
  const deps = (t: Loaded) => new Set([
    ...t.foreignKeys.filter((f) => f.refSchema === t.schema && f.refTable !== t.name && names.has(f.refTable)).map((f) => f.refTable),
    ...(t.pg?.partitionOf && names.has(t.pg.partitionOf.parent) ? [t.pg.partitionOf.parent] : [])
  ])
  const left = [...tables].sort((a, b) => a.name.localeCompare(b.name))
  const done = new Set<string>()
  const out: Loaded[] = []
  while (left.length) {
    let i = left.findIndex((t) => [...deps(t)].every((d) => done.has(d)))
    if (i < 0) i = 0
    const [t] = left.splice(i, 1)
    out.push(t); done.add(t.name)
  }
  return out
}

/** Views and the like after what they read: a text that mentions another one's name goes after it. */
function dependencyOrder<T extends { name: string; text: string }>(items: T[]): T[] {
  const left = [...items].sort((a, b) => a.name.localeCompare(b.name))
  const out: T[] = []
  while (left.length) {
    let i = left.findIndex((x) => left.every((y) => y === x || !new RegExp(`(?<![\\w])${esc(y.name)}(?![\\w])`).test(x.text)))
    if (i < 0) i = 0
    out.push(...left.splice(i, 1))
  }
  return out
}

export async function compareSchemas(source: Db, sourceSchema: string, target: Db, targetSchema: string, onProgress?: Progress): Promise<CompareItem[]> {
  if (isPg(source.type) !== isPg(target.type)) throw new Error('Compare needs two databases of the same kind: PostgreSQL with PostgreSQL, MySQL or MariaDB with MySQL or MariaDB.')
  const t = target.type
  const sameType = source.type === target.type
  const prefix = isPg(t) ? [`SET search_path TO ${ident(t, targetSchema)}, public`] : [`USE ${ident(t, targetSchema)}`]
  const [srcObjs, tgtObjs, srcTables, tgtTables] = await Promise.all([listObjects(source, sourceSchema), listObjects(target, targetSchema), graph(source, sourceSchema) as Promise<Loaded[]>, graph(target, targetSchema) as Promise<Loaded[]>])
  const others = (l: DbObject[]) => l.filter((o) => o.kind !== 'table')
  const [srcOther, tgtOther] = [others(srcObjs), others(tgtObjs)]
  const total = srcTables.length + srcOther.length + tgtOther.length + 1
  let done = 0
  const tick = (message: string) => onProgress?.(++done, total, message)
  tick('Tables read')

  type Part = { rank: number; item: CompareItem; order: number }
  const parts: Part[] = []
  const add = (rank: number, item: CompareItem, order = 0) => parts.push({ rank, item, order })
  const tgtByName = new Map(tgtTables.map((x) => [x.name, x]))
  const srcNames = new Set(srcTables.map((x) => x.name))
  const text = (type: typeof t, s: Loaded, schema?: string) => script(tableDdl(type, s, schema ? { qualify: true } : {}))

  // ---- tables
  const missing = srcTables.filter((x) => !tgtByName.has(x.name)).map((x) => toTarget(x, sourceSchema, targetSchema, sameType))
  const order = creationOrder(missing)
  const at = new Map(order.map((x, i) => [x.name, i]))
  const deferred = new Map<string, string[]>()
  order.forEach((tbl, i) => {
    const inline = tbl.foreignKeys.filter((f) => !(f.refSchema === targetSchema && at.has(f.refTable) && f.refTable !== tbl.name && at.get(f.refTable)! > i))
    const later = tbl.foreignKeys.filter((f) => !inline.includes(f))
    for (const f of later) {
      const sql = `ALTER TABLE ${qualified(t, targetSchema, tbl.name)} ADD ${foreignKeySql(t, f, qualified(t, f.refSchema, f.refTable))}`
      deferred.set(f.refTable, [...(deferred.get(f.refTable) ?? []), sql])
    }
    tbl.foreignKeys = inline
  })
  order.forEach((tbl, i) => {
    const full = srcTables.find((x) => x.name === tbl.name)!
    add(RANK.table, {
      kind: 'table', name: tbl.name, id: tbl.name, status: 'missing', details: [], warnings: [],
      statements: [...prefix, ...tableDdl(t, tbl, { qualify: true }), ...(deferred.get(tbl.name) ?? [])], sourceDdl: text(source.type, full), targetDdl: null
    }, i)
  })
  for (const src of srcTables) {
    const tgt = tgtByName.get(src.name)
    if (!tgt) continue
    tick(`Table ${src.name}`)
    const design = desiredDesign(toTarget(src, sourceSchema, targetSchema, sameType), tgt)
    const plan = designPlan(t, tgt, design, targetSchema)
    if (!plan.statements.length) continue
    const details = designDetails(t, tgt, design, targetSchema)
    const warnings = [...plan.warnings]
    if (details.some((x) => /: removed$/.test(x)) && details.some((x) => /: added \(/.test(x))) warnings.push('A renamed column looks like a removed column plus a new one: compare cannot move the data of the old column into the new one.')
    add(RANK.table + 0.5, { kind: 'table', name: src.name, id: src.name, status: 'different', details: details.length ? details : ['definition differs'], warnings, statements: [...prefix, ...plan.statements], sourceDdl: text(source.type, src), targetDdl: text(t, tgt) })
  }
  // Foreign keys of extra tables are dropped with them; the order puts referencing tables first
  const extra = tgtTables.filter((x) => !srcNames.has(x.name))
  const dropOrder = creationOrder(extra).reverse()
  dropOrder.forEach((x, i) => {
    add(25, { kind: 'table', name: x.name, id: x.name, status: 'extra', details: [], warnings: [`Table ${x.name} and all its rows are deleted. This cannot be undone.`], statements: [`DROP TABLE ${qualified(t, targetSchema, x.name)}`], sourceDdl: null, targetDdl: text(t, x) }, i)
  })

  // ---- everything else, by its DDL text
  const key = (o: DbObject) => `${o.kind}\u0000${o.id}`
  const srcMap = new Map(srcOther.map((o) => [key(o), o]))
  const tgtMap = new Map(tgtOther.map((o) => [key(o), o]))
  // An aggregate has no printable CREATE: it is compared by existence only
  const ddlOf = (db: Db, schema: string, o: DbObject) => objectDdl(db, { schema, name: o.name, kind: o.kind, id: o.id }).catch((e: Error) => {
    if (/aggregate/.test(e.message)) return `-- ${o.id.replace(/[\r\n]+/g, ' ')}: aggregate, create it by hand`
    throw e
  })
  const pool = async <T, R>(list: T[], fn: (x: T) => Promise<R>): Promise<R[]> => {
    const out: R[] = new Array(list.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, async () => { while (next < list.length) { const i = next++; out[i] = await fn(list[i]) } }))
    return out
  }
  const sourceTexts = await pool(srcOther, async (o) => { const x = await ddlOf(source, sourceSchema, o); tick(`${o.kind} ${o.name}`); return x })
  const targetTexts = new Map<string, string>()
  await pool(tgtOther.filter((o) => srcMap.has(key(o))), async (o) => { targetTexts.set(key(o), await ddlOf(target, targetSchema, o)); tick(`${o.kind} ${o.name}`) })
  const dropOf = (o: DbObject) => actionPlan(target, { type: 'drop', objects: [{ kind: o.kind, schema: targetSchema, name: o.name, id: o.id }], cascade: false })
  const cdesc = (o: DbObject) => ({ kind: o.kind, name: o.name, id: o.id })
  const createSql = (o: DbObject, sql: string): string[] => {
    // the extension is installed into one schema by name; everything else is written without schema names
    const body = o.kind === 'extension' ? sql.replace(`WITH SCHEMA ${ident(t, sourceSchema)}`, `WITH SCHEMA ${ident(t, targetSchema)}`) : sql
    const pre = o.kind === 'function' || o.kind === 'procedure' ? (isPg(t) ? [...prefix, 'SET check_function_bodies = off'] : prefix) : prefix
    return [...pre, ...splitStatements(body, t).map((x) => x.sql)]
  }
  const items: Array<{ o: DbObject; text: string; item: CompareItem }> = []
  for (let n = 0; n < srcOther.length; n++) {
    const o = srcOther[n]
    const sql = sourceTexts[n]
    const have = tgtMap.get(key(o))
    if (!have) { items.push({ o, text: sql, item: { ...cdesc(o), status: 'missing', details: [], warnings: [], statements: createSql(o, sql), sourceDdl: sql, targetDdl: null } }); continue }
    const tsql = targetTexts.get(key(o))!
    if (normal(source, sql, sourceSchema) === normal(target, tsql, targetSchema)) continue
    let statements: string[]
    let warnings: string[] = []
    const enumFix = isPg(t) ? enumAdds(sql, tsql, targetSchema, o.name) : null
    if (enumFix) statements = [...prefix, ...enumFix]
    else if (isPg(t) && (o.kind === 'function' || o.kind === 'procedure' || o.kind === 'view')) statements = createSql(o, sql)
    else { const drop = await dropOf(o); warnings = drop.warnings; statements = [...drop.statements, ...createSql(o, sql)] }
    items.push({ o, text: sql, item: { ...cdesc(o), status: 'different', details: ['definition differs'], warnings, statements, sourceDdl: sql, targetDdl: tsql } })
  }
  for (const rank of [...new Set(items.map((x) => RANK[x.o.kind]))]) {
    const group = dependencyOrder(items.filter((x) => RANK[x.o.kind] === rank).map((x) => ({ name: x.o.name, text: x.text, x })))
    group.forEach((g, i) => add(rank, g.x.item, i))
  }
  // ---- what only the target has: dropped last, dependents first
  for (const o of tgtOther) {
    if (srcMap.has(key(o))) continue
    const drop = await dropOf(o)
    add(30 - RANK[o.kind], { ...cdesc(o), status: 'extra', details: [], warnings: drop.warnings, statements: drop.statements, sourceDdl: null, targetDdl: null })
  }
  const extras = parts.filter((p) => p.item.status === 'extra')
  await pool(extras.filter((p) => p.item.targetDdl === null), async (p) => { p.item.targetDdl = await ddlOf(target, targetSchema, { schema: targetSchema, name: p.item.name, kind: p.item.kind, id: p.item.id, comment: null, rows: null, bytes: null, detail: null }).catch(() => null) })
  return parts
    .map((p, i) => ({ ...p, i, rank: p.item.status === 'extra' ? 100 + p.rank : p.rank }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order || a.i - b.i)
    .map((p) => p.item)
}

/** ALTER TYPE … ADD VALUE statements when the target's enum only lacks labels, else null. */
function enumAdds(source: string, target: string, schema: string, name: string): string[] | null {
  const labels = (sql: string) => {
    const m = /^CREATE TYPE [^]*? AS ENUM \(([^]*)\);?$/.exec(sql.trim())
    return m ? [...m[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'")) : null
  }
  const [a, b] = [labels(source), labels(target)]
  if (!a || !b || b.some((x) => !a.includes(x))) return null
  const out: string[] = []
  a.forEach((l, i) => {
    if (b.includes(l)) return
    const where = i > 0 ? `AFTER ${literal('postgres', a[i - 1])}` : `BEFORE ${literal('postgres', a[1] ?? l)}`
    out.push(`ALTER TYPE ${qualified('postgres', schema, name)} ADD VALUE ${literal('postgres', l)} ${where}`)
  })
  return out.length ? out : null
}
