// The designer's own state: every column, index, key and check has an id that never changes, so renaming a column
// (even through a name another column has) cannot move a key or an index to the wrong column. Pure.
import type { TableDesign } from '../src/protocol'

type Col = TableDesign['columns'][number]
type Idx = TableDesign['indexes'][number]
type Fk = TableDesign['foreignKeys'][number]
type Chk = TableDesign['checks'][number]

/** `dropped`: an existing item the person removed; it stays in the list, struck through, until the change is run or undone. */
export type UCol = Col & { id: string; dropped?: boolean }
export type UIdx = Omit<Idx, 'columns'> & { was?: string; wasUnique?: boolean; id: string; columns: string[]; dropped?: boolean }
/** `self`: the key points at this very table, so `refColumns` are column ids and `refTable` follows the table's name. */
export type UFk = Omit<Fk, 'columns' | 'refColumns'> & { id: string; columns: string[]; refColumns: string[]; self: boolean; dropped?: boolean }
export type UChk = Chk & { id: string; dropped?: boolean }
export type UState = {
  name: string; comment: string | null; engine?: string | null; collation?: string | null
  columns: UCol[]; primaryKey: string[]; indexes: UIdx[]; foreignKeys: UFk[]; checks: UChk[]
}

// Random, not counted: a design restored after a reload brings ids from before, and a counter would hand them out again
export const uid = (): string => `u${Array.from(crypto.getRandomValues(new Uint32Array(3)), (x) => x.toString(36)).join('-')}`

/** `table` is the name the table has in the database now (null for a new table): keys that point at it are self references. */
export function fromDesign(d: TableDesign, schema: string, table: string | null): UState {
  const columns: UCol[] = d.columns.map((c) => ({ ...c, id: uid() }))
  const ids = new Map(columns.map((c) => [c.name, c.id]))
  const map = (names: string[]) => names.map((n) => ids.get(n)).filter((x): x is string => x !== undefined)
  return {
    name: d.name, comment: d.comment, engine: d.engine, collation: d.collation, columns, primaryKey: map(d.primaryKey),
    indexes: d.indexes.map((x) => { const columns = map(x.columns); return { ...x, id: uid(), columns, was: columns.join(), wasUnique: x.unique } }),
    foreignKeys: d.foreignKeys.map((f) => {
      const self = table !== null && f.refSchema === schema && f.refTable === table
      return { ...f, id: uid(), self, columns: map(f.columns), refColumns: self ? map(f.refColumns) : [...f.refColumns] }
    }),
    checks: d.checks.map((c) => ({ ...c, id: uid() }))
  }
}

/** What the worker gets: ids turned into the names the columns have now; dropped and unfinished items left out. */
export function toDesign(u: UState): TableDesign {
  const live = u.columns.filter((c) => !c.dropped)
  const names = new Map(live.map((c) => [c.id, c.name]))
  const map = (ids: string[]) => ids.map((i) => names.get(i)).filter((x): x is string => x !== undefined)
  const foreignKeys: TableDesign['foreignKeys'] = []
  for (const f of u.foreignKeys) {
    if (f.dropped) continue
    const columns = map(f.columns)
    const refColumns = f.self ? map(f.refColumns) : f.refColumns
    const refTable = f.self ? u.name : f.refTable
    // A key that lost a column, or is not finished yet, is not part of the design
    if (!columns.length || !refTable || !refColumns.length || columns.length !== f.columns.length || (f.self && refColumns.length !== f.refColumns.length)) continue
    const { id: _i, dropped: _x, self: _s, ...rest } = f
    foreignKeys.push({ ...rest, from: f.from, name: f.name, columns, refSchema: f.refSchema, refTable, refColumns, onUpdate: f.onUpdate, onDelete: f.onDelete })
  }
  return {
    name: u.name, comment: u.comment, engine: u.engine, collation: u.collation,
    columns: live.map(({ id: _id, dropped: _d, ...c }) => c),
    primaryKey: map(u.primaryKey),
    indexes: u.indexes.filter((x) => !x.dropped).map(({ id: _i, dropped: _x, was, wasUnique, ...x }) => {
      const design = { from: x.from, name: x.name, columns: map(x.columns), unique: x.unique, method: x.method, where: x.where }
      // What the worker knows beyond the form (DESC, prefix length, INCLUDE…) belongs to these very columns
      return x.columns.join() === was && x.unique === wasUnique ? { ...x, ...design } : design
    }).filter((x) => x.columns.length),
    foreignKeys,
    checks: u.checks.filter((c) => !c.dropped && c.expression.trim()).map(({ id: _id, dropped: _d, ...c }) => c)
  }
}

/** A new column goes away at once; an existing one is marked, so Undo can bring it back with its keys. */
export function dropColumn(u: UState, id: string): UState {
  const c = u.columns.find((x) => x.id === id)
  if (!c) return u
  if (c.from !== null) return { ...u, columns: u.columns.map((x) => (x.id === id ? { ...x, dropped: true } : x)) }
  const keep = (ids: string[]) => ids.filter((i) => i !== id)
  return {
    ...u, columns: u.columns.filter((x) => x.id !== id), primaryKey: keep(u.primaryKey),
    indexes: u.indexes.map((x) => ({ ...x, columns: keep(x.columns) })),
    foreignKeys: u.foreignKeys.map((f) => ({ ...f, columns: keep(f.columns), refColumns: f.self ? keep(f.refColumns) : f.refColumns }))
  }
}
export const restoreColumn = (u: UState, id: string): UState => ({ ...u, columns: u.columns.map((x) => (x.id === id ? { ...x, dropped: false } : x)) })

/** Drops or restores one index, foreign key or check by id (a new one is removed outright). */
export function toggleItem<K extends 'indexes' | 'foreignKeys' | 'checks'>(u: UState, kind: K, id: string): UState {
  const list = u[kind] as Array<{ id: string; from: string | null; dropped?: boolean }>
  const next = list.flatMap((x) => (x.id !== id ? [x] : x.from === null ? [] : [{ ...x, dropped: !x.dropped }]))
  return { ...u, [kind]: next } as UState
}
