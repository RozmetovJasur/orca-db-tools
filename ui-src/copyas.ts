// Rows as text, for the clipboard.
import type { Cell, DbType, Field } from '../src/protocol'
import { ident, literal, qualified } from '../src/sqltext'
import { isNumeric } from './core'

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'insert' | 'update' | 'where' | 'in' | 'markdown'
export const COPY_FORMATS: Array<[CopyFormat, string]> = [
  ['tsv', 'Tab-separated'], ['csv', 'CSV'], ['json', 'JSON'], ['insert', 'SQL INSERT'], ['update', 'SQL UPDATE'], ['where', 'WHERE condition'], ['in', 'IN list (first column)'], ['markdown', 'Markdown table']
]

type Source = { type: DbType; fields: Field[]; rows: Cell[][]; schema?: string | null; table: string; keys: string[] }

/** A value as SQL: numbers bare, everything else quoted. */
export const sqlValue = (type: DbType, field: Field, v: Cell): string =>
  v !== null && isNumeric(field.type) && /^-?\d+(\.\d+)?$/.test(v) ? v : literal(type, v)

export function copyAs(format: CopyFormat, s: Source): string {
  const { type, fields, rows } = s
  const names = fields.map((f) => f.name)
  const table = qualified(type, s.schema, s.table)
  const eq = (i: number, v: Cell) => (v === null ? `${ident(type, names[i])} IS NULL` : `${ident(type, names[i])} = ${sqlValue(type, fields[i], v)}`)
  switch (format) {
    case 'tsv': return rows.map((r) => r.map((v) => (v !== null && /[\t\r\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v ?? '')).join('\t')).join('\n')
    case 'csv': {
      const cell = (v: Cell) => (v === null ? '' : v === '' || /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
      return [names, ...rows].map((r) => r.map(cell).join(',')).join('\n')
    }
    case 'json':
      return JSON.stringify(rows.map((r) => Object.fromEntries(r.map((v, i) => {
        const f = fields[i]
        if (v !== null && isNumeric(f.type) && String(Number(v)) === v) return [f.name, Number(v)]
        if (v !== null && /^bool/i.test(f.type)) return [f.name, v === 't' || v === 'true']
        if (v !== null && /^json/i.test(f.type)) { try { return [f.name, JSON.parse(v)] } catch { /* cut value: keep the text */ } }
        return [f.name, v]
      }))), null, 2)
    case 'insert':
      return `INSERT INTO ${table} (${names.map((n) => ident(type, n)).join(', ')})\nVALUES ` + rows.map((r) => `(${r.map((v, i) => sqlValue(type, fields[i], v)).join(', ')})`).join(',\n       ') + ';'
    case 'update': {
      const key = s.keys.map((k) => names.indexOf(k))
      if (!key.length || key.includes(-1)) throw new Error('UPDATE needs the primary key among the copied columns')
      return rows.map((r) => `UPDATE ${table} SET ${r.map((v, i) => (key.includes(i) ? null : `${ident(type, names[i])} = ${sqlValue(type, fields[i], v)}`)).filter(Boolean).join(', ')} WHERE ${key.map((i) => eq(i, r[i])).join(' AND ')};`).join('\n')
    }
    case 'where': return rows.map((r) => r.map((v, i) => eq(i, v)).join(' AND ')).map((x, _, a) => (a.length > 1 ? `(${x})` : x)).join('\n OR ')
    case 'in': return `(${[...new Set(rows.map((r) => sqlValue(type, fields[0], r[0])))].join(', ')})`
    case 'markdown': {
      const cell = (v: Cell) => (v === null ? 'NULL' : v.replace(/\|/g, '\\|').replace(/\r?\n/g, ' '))
      return [`| ${names.map(cell).join(' | ')} |`, `|${names.map(() => ' --- ').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n')
    }
  }
}

/** Text as a text box holds it; the browser turns every line break into \n. */
export const boxed = (v: string): string => v.replace(/\r\n?/g, '\n')
/** What was typed, with the line breaks the value had before. */
export const unboxed = (typed: string, before: string | null | undefined): string => (before?.includes('\r\n') ? typed.replace(/\r?\n/g, '\r\n') : typed)

// The last copy from a grid on this page: pasting it back keeps NULLs and line breaks exactly
let lastCopy: { text: string; cells: Cell[][] } | null = null
export const rememberCopy = (text: string, cells: Cell[][]): void => { lastCopy = { text: boxed(text), cells } }
/** Cells of pasted text. Into one cell goes text without tabs as it is, line breaks included. */
export function pasted(text: string, single: boolean): Cell[][] {
  if (lastCopy && lastCopy.text === boxed(text)) return lastCopy.cells
  if (!single || text.includes('\t')) return parseTsv(text)
  // Spreadsheets end even one cell with a line break, and quote it when it holds line breaks itself
  const one = text.replace(/\r?\n$/, '')
  return [[/^"(?:[^"]|"")*"$/.test(one) && /[\r\n]/.test(one) ? one.slice(1, -1).replace(/""/g, '"') : one]]
}

/** Clipboard text as cells: tab-separated, with quoted fields as spreadsheets write them. */
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [[]]
  let i = 0
  const s = text.replace(/\r\n?/g, '\n').replace(/\n$/, '')
  while (i <= s.length) {
    let v = ''
    if (s[i] === '"' && /"(?:[^"]|"")*"(?=\t|\n|$)/y.test(s.slice(i))) {
      const m = /^"((?:[^"]|"")*)"/.exec(s.slice(i)) as RegExpExecArray
      v = m[1].replace(/""/g, '"')
      i += m[0].length
    } else {
      const e = s.slice(i).search(/[\t\n]/)
      v = e < 0 ? s.slice(i) : s.slice(i, i + e)
      i += v.length
    }
    rows[rows.length - 1].push(v)
    if (s[i] === '\n') rows.push([])
    else if (s[i] !== '\t') break
    i++
  }
  return rows
}
