// SQL consoles: one database connection per console tab, so transactions, SET and temporary tables
// behave as in any SQL client. Results stay here; the UI fetches the rows it shows.
import { randomUUID } from 'node:crypto'
import { CommitUnknown, type Db, type Session } from './conn'
import type { JobContext } from './jobs'
import type { Cell, Field, PlanNode, StatementResult, TxMode } from './protocol'
import { assertReading } from './readonly'
import { codeOnly, ident, isPg, splitStatements } from './sqltext'
import type { DbType } from './ddev'

type Console = { conn: string; db: Db; session: Session; schema: string | null; inTransaction: boolean; version: string; results: string[]; busy: boolean; usedAt: number }
type StoredResult = { fields: Field[]; rows: Cell[][] }

const consoles = new Map<string, Console>()
/** Tabs whose open transaction ended without them: they must hear it, not a "Committed". */
const lost = new Map<string, string>()
const results = new Map<string, StoredResult>()
/** Consoles idle this long without a transaction give their connection back. */
const IDLE_MS = 15 * 60 * 1000
/** Orca does not tell when a tab is closed for good; a forgotten transaction must not hold its locks for ever. */
const IDLE_TX_MS = 60 * 60 * 1000
const idleTimer = setInterval(() => {
  for (const [tab, c] of consoles) if (!c.busy && Date.now() - c.usedAt > (c.inTransaction ? IDLE_TX_MS : IDLE_MS)) void closeSession(tab, 'it was not used for an hour')
}, 60000)
idleTimer.unref()

const TX_START = /^\s*(begin|start\s+transaction)\b/i
const TX_END = /^\s*(commit|rollback(?!\s+to\b)|end|abort)\b/i

async function consoleFor(tab: string, conn: string, db: Db, schema: string | null): Promise<Console> {
  let c = consoles.get(tab)
  if (c?.busy) throw new Error('This console is still running a statement: wait for it or cancel it')
  // Another database object for the same connection means a reconnect; an open transaction lives on in its own session
  if (c && (c.conn !== conn || c.session.closed || (c.db !== db && !c.inTransaction))) {
    await closeSession(tab, c.session.closed ? 'the connection was lost' : 'the connection changed')
    c = undefined
  }
  assertNotLost(tab)
  if (!c) {
    c = { conn, db, session: await db.session(), schema: null, inTransaction: false, version: isPg(db.type) ? '' : (await db.query('SELECT version()')).rows[0][0] ?? '', results: [], busy: false, usedAt: Date.now() }
    consoles.set(tab, c)
  }
  if (schema && schema !== c.schema) {
    await c.session.exec(isPg(db.type) ? `SET search_path = ${ident(db.type, schema)}${schema === 'public' ? '' : ', public'}` : `USE ${ident(db.type, schema)}`)
    c.schema = schema
  }
  return c
}

/** Says once that a transaction is gone; the next call starts afresh. */
function assertNotLost(tab: string): void {
  const why = lost.get(tab)
  lost.delete(tab)
  if (why) throw new Error(`The open transaction was rolled back because ${why}. Nothing of it was saved; run its statements again.`)
}

/** `why` completes "the transaction was rolled back because …" for the tab, when one is open. */
async function closeSession(tab: string, why: string): Promise<void> {
  const c = consoles.get(tab)
  consoles.delete(tab)
  if (c?.inTransaction) lost.set(tab, why)
  await c?.session.close()
}

export async function closeConsole(tab: string): Promise<void> {
  for (const id of consoles.get(tab)?.results ?? []) results.delete(id)
  await closeSession(tab, 'the console was closed')
  lost.delete(tab)
}

export async function closeConsolesOf(match: (conn: string) => boolean): Promise<void> {
  await Promise.all([...consoles].filter(([, c]) => match(c.conn)).map(([tab]) => closeSession(tab, 'the connection was closed')))
}

export const openTransactions = (match: (conn: string) => boolean): number => [...consoles.values()].filter((c) => match(c.conn) && c.inTransaction).length

export function shutdownConsoles(): Promise<void> {
  clearInterval(idleTimer)
  return closeConsolesOf(() => true)
}

export const consoleState = (tab: string) => {
  const c = consoles.get(tab)
  return { inTransaction: Boolean(c?.inTransaction && !c.session.closed), connected: Boolean(c && !c.session.closed), running: Boolean(c?.busy) }
}

/** One statement at a time per console; a cancelled job asks the server to stop it. */
async function exclusive<T>(c: Console, ctx: JobContext, fn: () => Promise<T>): Promise<T> {
  if (c.busy) throw new Error('This console is still running a statement: wait for it or cancel it')
  c.busy = true
  const stop = () => { c.session.cancel().catch(() => undefined) }
  ctx.signal.addEventListener('abort', stop)
  try {
    return await fn()
  } finally {
    ctx.signal.removeEventListener('abort', stop)
    c.busy = false
    c.usedAt = Date.now()
  }
}

export type RunInput = { tab: string; conn: string; sql: string; from: number; schema: string | null; mode: TxMode; limit: number; continueOnError?: boolean }

export async function runConsole(db: Db, input: RunInput, ctx: JobContext): Promise<{ results: StatementResult[]; inTransaction: boolean; schema: string | null }> {
  const t = db.type
  const list = splitStatements(input.sql, t)
  if (!list.length) throw new Error('There is no statement to run')
  if (db.readOnly) for (const s of list) assertReading(s.sql, t)
  const c = await consoleFor(input.tab, input.conn, db, input.schema)
  return exclusive(c, ctx, async () => {
    // Results of the previous run are replaced, as in PhpStorm's unpinned result tabs; the UI keeps
    // pinned ones by asking for them before the next run
    const old = c.results
    c.results = []
    const limit = Math.min(Math.max(1, Math.trunc(input.limit) || 500), 50000)
    const out: StatementResult[] = []
    // The server knows; DDL, deadlocks and typed BEGIN or COMMIT all show up in its answer
    const sync = async () => {
      const was = c.inTransaction
      c.inTransaction = await c.session.inTransaction().catch(() => false)
      // A rolled-back transaction takes its SET search_path with it
      if (was && !c.inTransaction) c.schema = null
    }
    let moved = false
    for (const [i, s] of list.entries()) {
      if (ctx.signal.aborted) break
      ctx.progress(i, list.length, s.sql.replace(/\s+/g, ' ').slice(0, 120))
      const base = { sql: s.sql, from: input.from + s.from }
      const code = codeOnly(s.sql, t)
      const started = Date.now()
      try {
        if (input.mode === 'manual' && !c.inTransaction && !TX_START.test(code) && !TX_END.test(code)) {
          await c.session.begin()
          c.inTransaction = true
        }
        const r = await c.session.query(s.sql, [], { maxRows: limit })
        const ms = Date.now() - started
        await sync()
        if (/^\s*use\b|\bsearch_path\b|^\s*(reset|discard)\b/i.test(code)) moved = true
        if (r.fields.length) {
          const resultId = randomUUID()
          results.set(resultId, { fields: r.fields, rows: r.rows })
          c.results.push(resultId)
          out.push({ ...base, ms, notices: r.notices, kind: 'rows', resultId, fields: r.fields, rowCount: r.rows.length, truncated: r.truncated })
        } else {
          out.push({ ...base, ms, notices: r.notices, kind: 'command', command: r.command, rowCount: r.rowCount })
        }
      } catch (e) {
        const err = e as { message?: string; position?: string; detail?: string; hint?: string; code?: string }
        const message = [ctx.signal.aborted ? 'Cancelled.' : err.message ?? String(e), err.detail].filter(Boolean).join('\n')
        out.push({ ...base, ms: Date.now() - started, notices: [], kind: 'error', message, position: err.position ? Number(err.position) - 1 : mysqlPosition(err.message, s.sql), hint: err.hint ?? null })
        if (c.session.closed) { if (c.inTransaction) out[out.length - 1] = { ...out[out.length - 1], hint: 'The connection was lost, so the open transaction was rolled back: nothing of it was saved.' } as StatementResult; c.inTransaction = false; break }
        await sync()
        if (!input.continueOnError || ctx.signal.aborted) break
      }
    }
    for (const id of old) results.delete(id)
    // What the statements themselves chose stays chosen; the schema box follows
    if (moved && !c.session.closed) c.schema = await c.session.exec(isPg(t) ? 'SELECT current_schema()' : 'SELECT DATABASE()').then((r) => r.rows[0]?.[0] ?? null, () => c.schema)
    return { results: out, inTransaction: c.inTransaction, schema: c.schema }
  })
}

/** MySQL names the text near the error and a line, not an offset. */
function mysqlPosition(message: string | undefined, sql: string): number | null {
  const near = /near '([\s\S]+?)' at line (\d+)$/.exec(message ?? '')
  if (!near) return null
  const lineStart = sql.split('\n').slice(0, Number(near[2]) - 1).join('\n').length
  const at = sql.indexOf(near[1], Math.max(0, lineStart))
  return at < 0 ? null : at
}

export async function endTransaction(tab: string, action: 'commit' | 'rollback'): Promise<{ inTransaction: boolean }> {
  const c = consoles.get(tab)
  if (c?.busy) throw new Error('This console is still running a statement: wait for it or cancel it')
  if (c?.session.closed) await closeSession(tab, 'the connection was lost')
  assertNotLost(tab)
  const open = c && !c.session.closed && (c.inTransaction = await c.session.inTransaction())
  if (!c || !open) {
    if (action === 'commit') throw new Error('No transaction is open any more, so there was nothing to commit. Check your data: a statement may have ended it.')
    return { inTransaction: false }
  }
  const r = await c.session.end(action).catch((e) => { throw action === 'commit' && c.session.closed ? new CommitUnknown(e) : e })
  c.inTransaction = false
  // Its SET search_path is undone on a rollback
  c.schema = null
  c.usedAt = Date.now()
  // PostgreSQL answers ROLLBACK to a COMMIT when an earlier statement had failed
  if (action === 'commit' && r.command === 'ROLLBACK') throw new Error('Nothing was saved: a statement in this transaction had failed, so PostgreSQL rolled it back')
  return { inTransaction: false }
}

export function resultRows(resultId: string): StoredResult {
  const r = results.get(resultId)
  if (!r) throw new Error('This result is no longer kept; run the statement again')
  return r
}

// ---------- EXPLAIN ----------

export async function explain(db: Db, input: Omit<RunInput, 'mode' | 'limit' | 'from'> & { analyze: boolean }, ctx: JobContext): Promise<{ plan: PlanNode | null; text: string }> {
  const t = db.type
  const list = splitStatements(input.sql, t)
  if (list.length !== 1) throw new Error('Choose one statement to explain')
  const sql = list[0].sql.replace(/^explain\s+(\([^)]*\)\s*|analyze\s+|verbose\s+|format\s*=\s*\w+\s+)*/i, '')
  if (db.readOnly) assertReading(sql, t)
  const c = await consoleFor(input.tab, input.conn, db, input.schema)
  return exclusive(c, ctx, async () => {
    if (isPg(t)) return explainPg(c, sql, input.analyze)
    return explainMysql(c, sql, input.analyze, t)
  })
}

async function explainPg(c: Console, sql: string, analyze: boolean): Promise<{ plan: PlanNode | null; text: string }> {
  // ANALYZE runs the statement: whatever it changed is undone
  const nested = c.inTransaction
  if (analyze) await (nested ? c.session.exec('SAVEPOINT dbtools_explain') : c.session.begin())
  try {
    const r = await c.session.query(`EXPLAIN (FORMAT JSON${analyze ? ', ANALYZE, BUFFERS' : ''}) ${sql}`)
    const doc = JSON.parse(r.rows.map((x) => x[0]).join('\n')) as Array<Record<string, unknown> & { Plan: Record<string, unknown> }>
    const node = (p: Record<string, unknown>): PlanNode => {
      const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : null)
      const name = [p['Node Type'], p['Join Type'] && p['Join Type'] !== 'Inner' ? `${p['Join Type']} Join` : null].filter(Boolean).join(' · ')
      const rel = p['Relation Name'] ? `${p['Relation Name']}${p.Alias && p.Alias !== p['Relation Name'] ? ` ${p.Alias}` : ''}` : null
      const shown = ['Index Name', 'Index Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'Rows Removed by Filter', 'Recheck Cond', 'Sort Key', 'Sort Method', 'Group Key', 'Heap Fetches', 'CTE Name', 'Workers Launched', 'Shared Read Blocks', 'Temp Written Blocks']
      return {
        label: [name, rel].filter(Boolean).join(' on '),
        detail: shown.filter((k) => p[k] !== undefined && p[k] !== 0).map((k) => `${k}: ${Array.isArray(p[k]) ? (p[k] as unknown[]).join(', ') : String(p[k])}`),
        estRows: num('Plan Rows'), actualRows: num('Actual Rows'), cost: num('Total Cost'),
        ms: num('Actual Total Time') === null ? null : (num('Actual Total Time') as number) * (num('Actual Loops') ?? 1),
        loops: num('Actual Loops'), children: ((p.Plans as Array<Record<string, unknown>>) ?? []).map(node)
      }
    }
    const extra = ['Planning Time', 'Execution Time'].filter((k) => doc[0][k] !== undefined).map((k) => `${k}: ${String(doc[0][k])} ms`)
    return { plan: node(doc[0].Plan), text: [...extra, JSON.stringify(doc[0].Plan, null, 2)].join('\n') }
  } finally {
    if (analyze) await (nested ? c.session.exec('ROLLBACK TO SAVEPOINT dbtools_explain') : c.session.end('rollback')).catch(() => undefined)
  }
}

async function explainMysql(c: Console, sql: string, analyze: boolean, type: DbType): Promise<{ plan: PlanNode | null; text: string }> {
  if (analyze) {
    // ANALYZE runs the statement; MySQL takes SELECT only, MariaDB would also run a change
    if (!/^[\s(]*(select|with|table)\b/i.test(codeOnly(sql, type)) || /\b(insert|update|delete|replace)\b/i.test(codeOnly(sql, type))) throw new Error('EXPLAIN ANALYZE runs the statement, so here it is available for SELECT only')
    if (type === 'mariadb') {
      const r = await c.session.query(`ANALYZE FORMAT=JSON ${sql}`)
      return { plan: null, text: r.rows.map((x) => x.join('\n')).join('\n') }
    }
    const r = await c.session.query(`EXPLAIN ANALYZE ${sql}`).catch((e: { errno?: number }) => {
      // 1064: a server older than 8.0.18 does not know the word
      throw e.errno === 1064 && !/^8\.|^9\./.test(c.version) ? new Error('This MySQL version cannot measure a plan (that needs 8.0.18); use “Explain plan”') : e
    })
    const text = r.rows.map((x) => x[0]).join('\n')
    return { plan: treePlan(text), text }
  }
  // The tree form reads like a plan; older servers and MariaDB have the table only
  try {
    if (type === 'mariadb') throw new Error('no tree')
    const r = await c.session.query(`EXPLAIN FORMAT=TREE ${sql}`)
    const text = r.rows.map((x) => x[0]).join('\n')
    return { plan: treePlan(text), text }
  } catch {
    const r = await c.session.query(`EXPLAIN ${sql}`)
    const at = (name: string) => r.fields.findIndex((f) => f.name.toLowerCase() === name)
    const children = r.rows.map((x): PlanNode => ({
      label: `${x[at('select_type')]} · ${x[at('type')] ?? ''} on ${x[at('table')] ?? ''}`,
      detail: ['possible_keys', 'key', 'ref', 'extra'].filter((k) => at(k) >= 0 && x[at(k)]).map((k) => `${k}: ${x[at(k)]}`),
      estRows: x[at('rows')] === null ? null : Number(x[at('rows')]), actualRows: null, cost: null, ms: null, loops: null, children: []
    }))
    const text = [r.fields.map((f) => f.name).join('\t'), ...r.rows.map((x) => x.join('\t'))].join('\n')
    return { plan: { label: 'Query', detail: [], estRows: null, actualRows: null, cost: null, ms: null, loops: null, children }, text }
  }
}

/** MySQL's "-> Nested loop (cost=1 rows=2) (actual time=0.1..0.2 rows=3 loops=1)" lines, nested by indentation. */
export function treePlan(text: string): PlanNode | null {
  const root: PlanNode = { label: 'Query', detail: [], estRows: null, actualRows: null, cost: null, ms: null, loops: null, children: [] }
  const stack: Array<{ indent: number; node: PlanNode }> = [{ indent: -1, node: root }]
  for (const line of text.split('\n')) {
    const m = /^(\s*)->\s*(.*)$/.exec(line)
    if (!m) continue
    const est = /\(cost=([\d.e+]+)(?:\.\.([\d.e+]+))?\s+rows=([\d.e+]+)\)/.exec(m[2])
    const act = /\(actual time=([\d.e+]+)\.\.([\d.e+]+)\s+rows=([\d.e+]+)\s+loops=(\d+)\)/.exec(m[2])
    const full = m[2].replace(/\s*\((cost|actual time)=[^)]*\)/g, '').trim()
    const cut = full.indexOf(': ')
    const node: PlanNode = {
      label: cut > 0 ? full.slice(0, cut) : full, detail: cut > 0 ? [full.slice(cut + 2)] : [],
      estRows: est ? Number(est[3]) : null, cost: est ? Number(est[2] ?? est[1]) : null,
      actualRows: act ? Number(act[3]) : null, ms: act ? Number(act[2]) * Number(act[4]) : null, loops: act ? Number(act[4]) : null, children: []
    }
    while (stack.length > 1 && stack[stack.length - 1].indent >= m[1].length) stack.pop()
    stack[stack.length - 1].node.children.push(node)
    stack.push({ indent: m[1].length, node })
  }
  if (!root.children.length) return null
  return root.children.length === 1 ? root.children[0] : root
}
