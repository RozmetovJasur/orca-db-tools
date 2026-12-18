// Sessions of the server: who is connected, what runs, who blocks whom; and stopping one.
import type { Db } from './conn'
import { objects } from './conn'
import type { SessionInfo } from './protocol'
import { isPg } from './sqltext'

const num = (v: string | null | undefined): number | null => (v === null || v === undefined || v === '' ? null : Number(v))

export async function sessions(db: Db): Promise<SessionInfo[]> {
  if (isPg(db.type)) {
    const rows = await objects(db, `SELECT pid::text AS id, usename AS "user", datname AS database, client_addr::text AS client, application_name AS application, state,
        EXTRACT(EPOCH FROM (now() - CASE WHEN state = 'active' THEN query_start ELSE state_change END))::float8 AS seconds,
        concat_ws(':', wait_event_type, wait_event) AS wait, array_to_string(pg_blocking_pids(pid), ',') AS blocked, left(query, 4000) AS query,
        (pid = pg_backend_pid() OR application_name = 'DB Tools') AS self
      FROM pg_stat_activity WHERE backend_type = 'client backend'
      ORDER BY (state = 'active') DESC NULLS LAST, 7 DESC NULLS LAST`)
    return rows.map((r) => ({
      id: r.id!, user: r.user ?? '', database: r.database || null, client: r.client || null, application: r.application || null, state: r.state,
      seconds: num(r.seconds), wait: r.wait || null, blockedBy: r.blocked || null, query: r.query || null, self: r.self === 't'
    }))
  }
  const rows = await objects(db, `SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS seconds, STATE AS state, INFO AS query, CONNECTION_ID() AS own
    FROM information_schema.PROCESSLIST`)
  // Who waits for whom, and what program each connection says it is: readable only with the right privileges
  const blocked = new Map<string, string>()
  const apps = new Map<string, string>()
  const oldWaits = `SELECT r.trx_mysql_thread_id AS waiting, b.trx_mysql_thread_id AS blocking FROM information_schema.INNODB_LOCK_WAITS w
        JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id`
  const waits = db.type === 'mariadb' ? oldWaits : `SELECT t.PROCESSLIST_ID AS waiting, b.PROCESSLIST_ID AS blocking FROM performance_schema.data_lock_waits w
        JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID`
  // MySQL 5.7 has MariaDB's older tables
  for (const r of await objects(db, waits).catch(() => objects(db, oldWaits).catch(() => []))) if (r.waiting && r.blocking && !blocked.has(r.waiting)) blocked.set(r.waiting, r.blocking)
  for (const r of await objects(db, `SELECT PROCESSLIST_ID AS id, ATTR_NAME AS name, ATTR_VALUE AS value FROM performance_schema.session_connect_attrs
    WHERE ATTR_NAME IN ('program_name', '_client_name')`).catch(() => [])) {
    if (r.id && (r.name === 'program_name' || !apps.has(r.id))) apps.set(r.id, r.value ?? '')
  }
  return rows.map((r) => {
    const idle = r.command === 'Sleep'
    return {
      id: r.id!, user: r.user ?? '', database: r.db || null, client: r.host ? r.host.replace(/:\d+$/, '') : null, application: apps.get(r.id!) || null,
      state: idle ? 'idle' : 'active', seconds: num(r.seconds), wait: r.state || null, blockedBy: blocked.get(r.id!) ?? null, query: r.query || null,
      // Only this connection is known for sure; the plugin's other connections show up as its client library
      self: r.id === r.own || /mysql-?2/i.test(apps.get(r.id!) ?? '')
    }
  }).sort((a, b) => Number(b.state === 'active') - Number(a.state === 'active') || (b.seconds ?? 0) - (a.seconds ?? 0))
}

export async function kill(db: Db, id: string, mode: 'cancel' | 'terminate'): Promise<void> {
  if (db.readOnly) throw new Error('Read-only connection: stopping sessions is not allowed on it')
  if (!/^\d{1,18}$/.test(id)) throw new Error('This is not a session number')
  if (isPg(db.type)) {
    const r = await db.query(`SELECT ${mode === 'cancel' ? 'pg_cancel_backend' : 'pg_terminate_backend'}($1::bigint::int)`, [id])
    if (r.rows[0]?.[0] !== 't') throw new Error(`The server did not stop session ${id}: it may have ended already, or your user is not allowed to`)
    return
  }
  // The pool hands out any connection, so the id is a number written into the statement, never text
  await db.query(`KILL ${mode === 'cancel' ? 'QUERY ' : ''}${Number(id)}`)
}
