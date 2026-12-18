// What a read-only connection lets through. The database session is read-only as well; this gives a
// clear message first, and stops the statements a read-only session would still accept.
import type { DbType } from './ddev'
import { codeOnly } from './sqltext'

const READING = /^[\s(]*(select|with|show|explain|describe|desc|values|table)\b/i
// Change the session's mode or act outside the transaction, so "read only" does not stop them
const ESCAPES: Array<[RegExp, string]> = [
  [/\bset_config\s*\(/i, 'set_config()'],
  // Run SQL given as text, out of sight of these checks
  [/\b(query_to_xml\w*|cursor_to_xml\w*|table_to_xml\w*|ts_stat|ts_rewrite|crosstab\w*|connectby)\s*\(/i, 'functions that run SQL from text'],
  [/\bpg_(notify|stat_reset\w*|stat_statements_reset|create_(physical|logical)_replication_slot|drop_replication_slot|copy_\w+_slot|replication_\w+)\s*\(/i, 'functions that change the server’s state'],
  [/\bpg_(terminate|cancel)_backend\s*\(/i, 'ending sessions'],
  [/\bpg_(reload_conf|rotate_logfile|switch_wal|promote|create_restore_point|logical_emit_message)\s*\(/i, 'server administration functions'],
  [/\b(dblink\w*|postgres_fdw_\w+|lo_import|lo_export|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_file_\w+)\s*\(/i, 'functions that reach files or other servers'],
  [/\bpg_(try_)?advisory_(xact_)?lock(_shared)?\s*\(/i, 'advisory locks'],
  [/\bget_lock\s*\(/i, 'GET_LOCK()'],
  [/\binto\s+(outfile|dumpfile)\b/i, 'INTO OUTFILE'],
  [/\bload_file\s*\(/i, 'LOAD_FILE()']
]

export function assertReading(sql: string, type: DbType): void {
  const code = codeOnly(sql, type)
  if (!READING.test(code)) throw new Error('Read-only connection: only SELECT, WITH, VALUES, TABLE, SHOW, EXPLAIN and DESCRIBE are allowed')
  if (type === 'postgres' && /\bu&\s*"/i.test(sql)) throw new Error('Read-only connection: names written with Unicode escapes (U&"…") are not allowed')
  // Quoted names are blanked in `code`; a quoted function name ("set_config"(…)) must not slip by
  const unquoted = code + ' ' + [...sql.matchAll(/["`]([A-Za-z_]\w*)["`]\s*\(/g)].map((m) => `${m[1]}(`).join(' ')
  for (const [re, what] of ESCAPES) if (re.test(unquoted)) throw new Error(`Read-only connection: ${what} not allowed`)
}
