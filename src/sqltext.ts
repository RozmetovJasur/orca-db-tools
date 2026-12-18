// SQL as text: quoting and splitting, shared by the worker and the UI. No database access here.
import type { DbType } from './ddev'

export type Statement = { sql: string; from: number; to: number }

export const isPg = (type: DbType): boolean => type === 'postgres'

/** Quoted identifier. */
export function ident(type: DbType, name: string): string {
  return isPg(type) ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``
}

export const qualified = (type: DbType, schema: string | null | undefined, name: string): string =>
  schema ? `${ident(type, schema)}.${ident(type, name)}` : ident(type, name)

/** String literal (NULL for null). MySQL treats a backslash as an escape, PostgreSQL does not. */
export function literal(type: DbType, v: string | null): string {
  if (v === null) return 'NULL'
  const s = isPg(type) ? v : v.replace(/\\/g, '\\\\').replace(/\u0000/g, '\\0')
  return `'${s.replace(/'/g, "''")}'`
}

const WORD = /[A-Za-z0-9_$]/

/** End of the quoted text, comment or dollar string that starts at `i`, or `i` when none does. */
export function skipQuoted(sql: string, i: number, type: DbType): number {
  const c = sql[i]
  const two = sql.slice(i, i + 2)
  if (two === '--' && (isPg(type) || /\s|$/.test(sql[i + 2] ?? ''))) return lineEnd(sql, i)
  if (c === '#' && !isPg(type)) return lineEnd(sql, i)
  if (two === '/*') {
    let depth = 1
    let j = i + 2
    while (j < sql.length && depth) {
      if (isPg(type) && sql.startsWith('/*', j)) { depth++; j += 2 } else if (sql.startsWith('*/', j)) { depth--; j += 2 } else j++
    }
    return j
  }
  if (c === "'" || c === '"' || (c === '`' && !isPg(type))) {
    const escapes = isPg(type) ? c === "'" && /e/i.test(sql[i - 1] ?? '') && !WORD.test(sql[i - 2] ?? '') : c !== '`'
    let j = i + 1
    while (j < sql.length) {
      if (escapes && sql[j] === '\\') { j += 2; continue }
      if (sql[j] === c) {
        if (sql[j + 1] === c) { j += 2; continue }
        return j + 1
      }
      j++
    }
    return sql.length
  }
  if (c === '$' && isPg(type) && !WORD.test(sql[i - 1] ?? '')) {
    const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 70))?.[0]
    if (tag) {
      const end = sql.indexOf(tag, i + tag.length)
      return end < 0 ? sql.length : end + tag.length
    }
  }
  return i
}

const lineEnd = (sql: string, i: number) => {
  const e = sql.indexOf('\n', i)
  return e < 0 ? sql.length : e + 1
}

/**
 * Splits a script into statements. Knows strings, comments, dollar quotes, MySQL's DELIMITER and the
 * BEGIN … END body of a routine, whose semicolons do not end the statement.
 */
export function splitStatements(sql: string, type: DbType): Statement[] {
  const out: Statement[] = []
  let delimiter = ';'
  let start = 0
  let i = 0
  let depth = 0
  let words: string[] = []
  const push = (end: number) => {
    let a = start
    // Leading blanks and comments stay out of the statement, so its offset points at real SQL
    for (;;) {
      while (a < end && /\s/.test(sql[a])) a++
      const isComment = sql.startsWith('--', a) || sql.startsWith('/*', a) || (!isPg(type) && sql[a] === '#')
      // MySQL's /*! … */ is code
      if (!isComment || (!isPg(type) && /^\/\*M?!/.test(sql.slice(a, a + 4)))) break
      const next = skipQuoted(sql, a, type)
      if (next === a) break
      a = next
    }
    let b = end
    while (b > a && /\s/.test(sql[b - 1])) b--
    if (b > a) out.push({ sql: sql.slice(a, b), from: a, to: b })
    depth = 0
    words = []
  }
  const routine = () => words[0] === 'CREATE' && words.some((w) => ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'].includes(w))
  while (i < sql.length) {
    const j = skipQuoted(sql, i, type)
    if (j > i) { i = j; continue }
    if (!isPg(type) && words.length === 0 && /^delimiter[ \t]/i.test(sql.slice(i, i + 10)) && /(^|\n)[ \t]*$/.test(sql.slice(Math.max(0, i - 200), i))) {
      push(i)
      const e = lineEnd(sql, i)
      delimiter = sql.slice(i + 10, e).trim() || ';'
      i = start = e
      continue
    }
    if (sql.startsWith(delimiter, i) && (delimiter !== ';' || depth === 0)) {
      push(i)
      i = start = i + delimiter.length
      continue
    }
    if (WORD.test(sql[i])) {
      let e = i + 1
      // "END$$": a delimiter of word characters ends the word
      while (e < sql.length && WORD.test(sql[e]) && !(delimiter !== ';' && sql.startsWith(delimiter, e))) e++
      const w = sql.slice(i, e).toUpperCase()
      if (words.length < 12) words.push(w)
      if (routine()) {
        if (w === 'CASE') depth++
        else if (w === 'BEGIN' && (!isPg(type) || /^\s+ATOMIC\b/i.test(sql.slice(e, e + 20)))) depth++
        else if (w === 'END' && depth) {
          // END IF, END LOOP… close blocks that were not counted; END CASE closes a counted one
          const next = /^\s+(IF|LOOP|WHILE|REPEAT|CASE)\b/i.exec(sql.slice(e, e + 20))
          if (!next) depth--
          else {
            if (/case/i.test(next[1])) depth--
            e += next[0].length
          }
        }
      }
      i = e
      continue
    }
    i++
  }
  push(sql.length)
  return out
}

/** The statement the caret is in (or just after), PhpStorm style. */
export function statementAt(sql: string, pos: number, type: DbType): Statement | null {
  const all = splitStatements(sql, type)
  return all.find((s) => pos >= s.from && pos <= s.to + 1) ?? [...all].reverse().find((s) => s.to <= pos) ?? all[0] ?? null
}

/** SQL with strings, quoted names and comments blanked out (same length), for keyword checks. */
export function codeOnly(sql: string, type: DbType): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    // MySQL runs what is inside /*! … */ (MariaDB also /*M! … */): keep it visible to the checks
    const inline = isPg(type) ? null : /^\/\*M?!/.exec(sql.slice(i, i + 4))
    if (inline) { out += ' '.repeat(inline[0].length); i += inline[0].length; continue }
    const j = skipQuoted(sql, i, type)
    if (j > i) { out += sql.slice(i, j).replace(/[^\n]/g, ' '); i = j } else { out += sql[i]; i++ }
  }
  return out
}

/** Why a statement deserves a question before it runs, or null. */
export function riskOf(sql: string, type: DbType): string | null {
  const s = codeOnly(sql, type).trim()
  const first = /^\w+/.exec(s)?.[0].toUpperCase()
  if (first === 'DROP') return 'DROP'
  if (first === 'TRUNCATE') return 'TRUNCATE'
  if ((first === 'DELETE' || first === 'UPDATE') && !/\bwhere\b/i.test(s)) return `${first} without WHERE`
  if (first === 'ALTER' && /\bdrop\b/i.test(s)) return 'ALTER … DROP'
  return null
}

/** Named parameters (:name) of a statement, in order of appearance; casts (::type) and strings do not count. */
export function parametersOf(sql: string, type: DbType): string[] {
  const names = new Set<string>()
  for (const m of codeOnly(sql, type).matchAll(/(^|[^:\w]):([A-Za-z_]\w*)/g)) names.add(m[2])
  return [...names]
}

/** Puts values in place of :name. A value is written as a literal, or as is when `raw`. */
export function bindParameters(sql: string, type: DbType, values: Record<string, { value: string; raw: boolean }>): string {
  const code = codeOnly(sql, type)
  let out = ''
  let last = 0
  for (const m of code.matchAll(/(^|[^:\w]):([A-Za-z_]\w*)/g)) {
    const v = values[m[2]]
    if (!v) continue
    const at = m.index + m[1].length
    out += sql.slice(last, at) + (v.raw ? v.value : literal(type, v.value))
    last = at + 1 + m[2].length
  }
  return out + sql.slice(last)
}
