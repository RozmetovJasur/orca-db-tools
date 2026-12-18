// The panel <-> worker contract: every request the UI makes, and the types both sides share.
// `conn` is always a connection key: a DDEV project name, "compose:<project>/<service>" or
// "@<profile id>", optionally followed by "#<database>" for another PostgreSQL database of that server.
import type { DbProject, DbType } from './ddev'
import type { Profile, ProfileSummary } from './profiles'

export type { DbProject, DbType, Profile, ProfileSummary }

/** A value as the database's own text, or NULL. */
export type Cell = string | null
/** What an edit may write: text, NULL, or the column's DEFAULT. */
export type CellEdit = Cell | { default: true }
export type Field = { name: string; type: string }

// ---------- objects and structure ----------

export type ObjectKind =
  | 'table' | 'view' | 'matview' | 'foreign' | 'sequence' | 'function' | 'procedure' | 'trigger' | 'type' | 'event' | 'extension'

export type DbObject = {
  schema: string
  name: string
  kind: ObjectKind
  /** Unique within the schema and kind: the name, or for PostgreSQL routines "name(argument types)", for triggers "table.trigger". */
  id: string
  comment: string | null
  /** Estimated rows of a table or materialized view. */
  rows: number | null
  /** Size on disk in bytes, tables and materialized views. */
  bytes: number | null
  /** Arguments of a routine, base type of a type, table of a trigger. */
  detail: string | null
}

export type SchemaInfo = { name: string; system: boolean; isDefault: boolean }
export type DatabaseInfo = { name: string; current: boolean }

export type ColumnInfo = {
  name: string
  type: string
  nullable: boolean
  pk: boolean
  hasDefault: boolean
  /** Default as an SQL expression ('now()', "'new'::text", "'new'"), never a bare string value. */
  default: string | null
  comment: string | null
  /** 'auto_increment' (MySQL), 'identity always' | 'identity by default' (PostgreSQL). */
  identity: 'auto_increment' | 'identity always' | 'identity by default' | null
  /** Expression of a generated column. */
  generated: string | null
  /** MySQL: "STORED" or "VIRTUAL"; PostgreSQL: "STORED" or "VIRTUAL". */
  generatedKind: string | null
  /** MySQL ON UPDATE expression. */
  onUpdate: string | null
  charset: string | null
  collation: string | null
  /** Labels of an enum (or MySQL set) column, for pickers. */
  enumValues: string[] | null
}
export type IndexInfo = {
  name: string
  /** Column names; an expression appears in parentheses. */
  columns: string[]
  unique: boolean
  primary: boolean
  /** btree, hash, gin, FULLTEXT… */
  method: string | null
  /** Partial index predicate. */
  where: string | null
  definition: string | null
  /** PostgreSQL: name of the UNIQUE or PRIMARY KEY constraint this index backs. */
  constraint: string | null
}
export type ForeignKey = {
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onUpdate: string | null
  onDelete: string | null
}
export type CheckInfo = { name: string; expression: string }
export type TriggerInfo = { name: string; timing: string; events: string; definition: string | null }
/** A foreign key of another table that points at this one. */
export type Reference = { name: string; schema: string; table: string; columns: string[]; refColumns: string[] }
export type TableStructure = {
  schema: string
  name: string
  kind: ObjectKind
  comment: string | null
  engine: string | null
  charset: string | null
  collation: string | null
  owner: string | null
  rows: number | null
  bytes: number | null
  columns: ColumnInfo[]
  indexes: IndexInfo[]
  foreignKeys: ForeignKey[]
  checks: CheckInfo[]
  triggers: TriggerInfo[]
  referencedBy: Reference[]
}

/** The editable part of a table, as the designer shows it. `from` is the current name of an existing item, null for a new one. */
export type TableDesign = {
  name: string
  comment: string | null
  engine?: string | null
  collation?: string | null
  columns: Array<{
    from: string | null
    name: string
    type: string
    nullable: boolean
    default: string | null
    identity: ColumnInfo['identity']
    onUpdate?: string | null
    comment: string | null
  }>
  /** Primary key column names (new names), in order. */
  primaryKey: string[]
  /** Indexes other than the primary key. */
  indexes: Array<{ from: string | null; name: string; columns: string[]; unique: boolean; method: string | null; where?: string | null }>
  foreignKeys: Array<{
    from: string | null; name: string; columns: string[]; refSchema: string; refTable: string; refColumns: string[]
    onUpdate: string | null; onDelete: string | null
  }>
  checks: Array<{ from: string | null; name: string; expression: string }>
}

/** SQL about to run: shown to the person first, executed with `ddl.execute`. */
export type SqlPlan = { statements: string[]; warnings: string[] }

/** Object actions of the explorer's menus. */
export type ObjectAction =
  | { type: 'rename'; kind: ObjectKind; schema: string; name: string; id: string; to: string }
  | { type: 'drop'; objects: Array<{ kind: ObjectKind; schema: string; name: string; id: string }>; cascade: boolean }
  | { type: 'truncate'; tables: Array<{ schema: string; name: string }>; cascade: boolean; restartIdentity: boolean }
  | { type: 'createSchema'; name: string }
  | { type: 'dropSchema'; name: string; cascade: boolean }
  | { type: 'renameSchema'; name: string; to: string }
  | { type: 'createDatabase'; name: string }
  | { type: 'duplicateTable'; schema: string; name: string; to: string; withData: boolean }
  | { type: 'dropColumn'; schema: string; table: string; column: string }
  | { type: 'dropIndex'; schema: string; table: string; index: string }
  | { type: 'dropForeignKey'; schema: string; table: string; name: string }
  | { type: 'comment'; schema: string; name: string; kind: ObjectKind; comment: string }
  | { type: 'refreshMatview'; schema: string; name: string }

export type CompareItem = {
  kind: ObjectKind
  name: string
  id: string
  /** Seen from the target: 'missing' there, 'extra' there, or 'different'. */
  status: 'missing' | 'extra' | 'different'
  /** Human-readable differences: "column price: numeric(10,2) -> numeric(12,2)". */
  details: string[]
  /** Statements that make the target like the source for this item. */
  statements: string[]
  /** What applying them loses or cannot undo. */
  warnings: string[]
  sourceDdl: string | null
  targetDdl: string | null
}

// ---------- data ----------

export type SortKey = { column: string; dir: 'asc' | 'desc' }
export type RowsRequest = {
  conn: string
  schema: string
  table: string
  where?: string
  /** Text searched in every column. */
  search?: string
  orderBy?: SortKey[]
  /** Raw ORDER BY text; wins over orderBy. */
  orderText?: string
  limit: number
  offset: number
  /** Exact total; otherwise only the estimate is known. */
  count: boolean
}
export type RowsAnswer = {
  columns: ColumnInfo[]
  /** Columns that identify a row for edits: the primary key, else a unique NOT NULL index; empty: not editable. */
  keyColumns: string[]
  rows: Cell[][]
  /** Cells cut for display, [row, column]; `data.cell` fetches the full value. */
  clipped: Array<[number, number]>
  total: number | null
  ms: number
  /** The answer was full before the page was: ask again from offset + rows.length for the rest. */
  cut: boolean
  /** The SELECT that ran, for "open in console". */
  sql: string
}
export type RowKey = Record<string, Cell>
export type TableChanges = {
  updates: Array<{ key: RowKey; set: Record<string, CellEdit> }>
  deletes: Array<{ key: RowKey }>
  inserts: Array<Record<string, CellEdit>>
}

// ---------- console ----------

export type StatementResult = {
  sql: string
  /** Offset of the statement in the text that was run. */
  from: number
  ms: number
  notices: string[]
} & (
  | { kind: 'rows'; resultId: string; fields: Field[]; rowCount: number; truncated: boolean }
  | { kind: 'command'; command: string; rowCount: number | null }
  /** `position` is an offset inside `sql`, when the server told where the error is. */
  | { kind: 'error'; message: string; position: number | null; hint: string | null }
)
export type TxMode = 'auto' | 'manual'
export type PlanNode = {
  label: string
  detail: string[]
  /** Estimated rows, and actual ones after ANALYZE. */
  estRows: number | null
  actualRows: number | null
  cost: number | null
  ms: number | null
  loops: number | null
  children: PlanNode[]
}

// ---------- long-running work ----------

export type JobStatus = {
  id: string
  state: 'running' | 'done' | 'failed' | 'cancelled'
  /** Counts for a progress line. */
  done: number
  total: number | null
  message: string
  error: string | null
  /** The job's answer once done (its shape belongs to the request that started it). */
  result: unknown
}

export type ExportFormat = 'csv' | 'tsv' | 'json' | 'jsonl' | 'sql-insert' | 'sql-update' | 'markdown' | 'html' | 'xml'
export type ExportOptions = {
  format: ExportFormat
  header?: boolean
  /** Text written for NULL in CSV and TSV. */
  nullText?: string
  delimiter?: string
  /** SQL: CREATE TABLE before the data. */
  withDdl?: boolean
  /** SQL: rows per INSERT. */
  batch?: number
}
export type ExportSource =
  | { type: 'table'; schema: string; table: string; where?: string; search?: string; orderBy?: SortKey[]; orderText?: string; columns?: string[] }
  | { type: 'query'; sql: string; schema?: string; name?: string }
  /** Structure and/or data of many tables as one SQL script. */
  | { type: 'dump'; schema: string; tables: string[]; structure: boolean; data: boolean; drop: boolean }
export type ExportResult = { file: string; name: string; bytes: number; rows: number; mime: string }

export type ImportOptions = { delimiter?: string; header: boolean; nullText?: string; encoding?: string }
export type ImportPreview = { fields: string[]; rows: Cell[][]; delimiter: string; suggestedTypes: string[]; bytes: number }
export type ImportTarget =
  | { type: 'existing'; schema: string; table: string; mapping: Array<{ field: number; column: string }>; truncate: boolean }
  | { type: 'new'; schema: string; table: string; columns: Array<{ field: number; name: string; type: string }> }

export type SearchHit = { schema: string; table: string; column: string; key: RowKey; value: string }
export type SessionInfo = {
  id: string
  user: string
  database: string | null
  client: string | null
  application: string | null
  state: string | null
  seconds: number | null
  wait: string | null
  blockedBy: string | null
  query: string | null
  self: boolean
}

// ---------- tabs ----------

/** What an editor tab shows; also the content of its pointer file. */
export type TabSpec =
  | { kind: 'home' }
  | { kind: 'table'; conn: string; schema: string; name: string; objectKind: ObjectKind; where?: string }
  | { kind: 'console'; conn: string; schema?: string | null; sql?: string }
  | { kind: 'object'; conn: string; schema: string; name: string; objectKind: ObjectKind; id: string }
  | { kind: 'design'; conn: string; schema: string; name: string | null }
  | { kind: 'diagram'; conn: string; schema: string; table?: string | null }
  | { kind: 'compare'; source: { conn: string; schema: string } | null; target: { conn: string; schema: string } | null }
  | { kind: 'search'; conn: string; schema: string }
  | { kind: 'sessions'; conn: string }
  | { kind: 'import'; conn: string; schema: string; table?: string | null }

export type ConnInfo = {
  conn: string
  type: DbType
  version: string
  database: string
  host: string
  port: number
  user: string
  readOnly: boolean
  label: string
  ssh: string | null
  color: string | null
  production: boolean
  defaultSchema: string
}

type Conn = { conn: string }
type Ok = { ok: true }

declare module 'orca' {
  interface PluginRequests {
    // connections
    'sources.list': {
      output: { projects: DbProject[]; profiles: ProfileSummary[]; suggested: string | null; orcaProject: string | null; workspace: string | null }
    }
    'profiles.save': { input: { profile: Partial<Profile>; password?: string | null }; output: { id: string } }
    'profiles.delete': { input: { id: string }; output: Ok }
    'profiles.test': { input: { profile: Partial<Profile>; password?: string | null }; output: { ms: number; version: string } }
    'secrets.status': { output: { protection: string } }
    'conn.info': { input: Conn; output: ConnInfo }
    /** Closes the connection's sessions. With transactions open in consoles it only counts them, unless `force`. */
    'conn.reconnect': { input: Conn & { force?: boolean }; output: { done: boolean; openTransactions: number } }

    // structure
    'meta.databases': { input: Conn; output: DatabaseInfo[] }
    'meta.schemas': { input: Conn; output: SchemaInfo[] }
    'meta.objects': { input: Conn & { schema: string }; output: DbObject[] }
    'meta.table': { input: Conn & { schema: string; table: string }; output: TableStructure }
    /** schema -> table -> columns, for SQL completion. */
    'meta.completion': { input: Conn; output: { schemas: Record<string, Record<string, string[]>>; functions: string[] } }
    /** Tables of a schema with columns and keys in one go, for the diagram. */
    'meta.graph': { input: Conn & { schema: string }; output: TableStructure[] }

    // DDL
    'ddl.object': { input: Conn & { schema: string; name: string; kind: ObjectKind; id: string }; output: { sql: string } }
    /** `base`: the design the editor started from. When the table has changed since, the answer is an error, not a plan that undoes somebody's change. */
    'ddl.design': { input: Conn & { schema: string; original: string | null; base: TableDesign | null; design: TableDesign }; output: SqlPlan }
    'ddl.action': { input: Conn & { action: ObjectAction }; output: SqlPlan }
    'ddl.execute': { input: Conn & { schema?: string; statements: string[] }; output: { executed: number; ms: number } }
    'compare.start': {
      input: { source: { conn: string; schema: string }; target: { conn: string; schema: string } }
      /** Job result: CompareItem[]. */
      output: { jobId: string }
    }

    // data
    'data.rows': { input: RowsRequest; output: RowsAnswer }
    'data.count': { input: Pick<RowsRequest, 'conn' | 'schema' | 'table' | 'where' | 'search'>; output: { total: number } }
    'data.cell': { input: Conn & { schema: string; table: string; column: string; key: RowKey }; output: { value: Cell } }
    'data.preview': { input: Conn & { schema: string; table: string; changes: TableChanges }; output: { statements: string[] } }
    'data.apply': { input: Conn & { schema: string; table: string; changes: TableChanges }; output: { updated: number; deleted: number; inserted: number } }

    // console; `tab` names the console session (one connection per tab)
    'console.run': {
      input: Conn & { tab: string; sql: string; from: number; schema: string | null; mode: TxMode; limit: number; continueOnError?: boolean }
      /** Job result: { results: StatementResult[]; inTransaction: boolean; schema: string | null }; a cancelled run has one too, with what was done before. */
      output: { jobId: string }
    }
    'console.rows': { input: { resultId: string; offset: number; limit: number }; output: { rows: Cell[][]; clipped: Array<[number, number]>; total: number } }
    'console.cell': { input: { resultId: string; row: number; column: number }; output: { value: Cell } }
    'console.transaction': { input: { tab: string; action: 'commit' | 'rollback' }; output: { inTransaction: boolean } }
    'console.state': { input: { tab: string }; output: { inTransaction: boolean; connected: boolean; running: boolean } }
    'console.close': { input: { tab: string }; output: Ok }
    'console.explain': {
      input: Conn & { tab: string; sql: string; schema: string | null; analyze: boolean }
      output: { jobId: string } /** Job result: { plan: PlanNode | null; text: string }. */
    }

    // long-running work
    /** Waits until the job ends, or `waitMs` (at most 20 s) passes. */
    'job.wait': { input: { id: string; waitMs?: number }; output: JobStatus }
    'job.cancel': { input: { id: string }; output: Ok }
    'export.start': { input: Conn & { source: ExportSource; options: ExportOptions }; output: { jobId: string } /** ExportResult */ }
    'export.chunk': { input: { file: string; offset: number }; output: { base64: string; next: number | null } }
    /** Copies a finished export to ~/Downloads under a free name; answers the path. */
    'export.keep': { input: { file: string; name: string }; output: { path: string } }
    'import.chunk': { input: { id: string; base64: string; first: boolean }; output: { bytes: number } }
    'import.preview': { input: { id: string; options: Partial<ImportOptions> }; output: ImportPreview }
    'import.start': { input: Conn & { id: string; options: ImportOptions; target: ImportTarget }; output: { jobId: string } /** { rows: number } */ }
    'script.start': { input: Conn & { id: string; schema: string | null }; output: { jobId: string } /** { statements: number } */ }
    'search.start': {
      input: Conn & { schema: string; text: string; tables?: string[]; caseSensitive?: boolean; exact?: boolean }
      output: { jobId: string } /** Job result: { hits: SearchHit[]; skipped: string[] }. */
    }
    'admin.sessions': { input: Conn; output: SessionInfo[] }
    'admin.kill': { input: Conn & { id: string; mode: 'cancel' | 'terminate' }; output: Ok }

    // tabs
    'tab.open': { input: { spec: TabSpec; newTab?: boolean }; output: { opened: true } }
    /** `pass` comes from tab.load. */
    'tab.save': { input: { tab: string; pass: string; state: unknown }; output: Ok }
    /**
     * Takes the text of the pointer file. Null: this plugin did not write it on this computer, and it must not
     * act before the person agrees (tab.adopt). `tab` is the id to use from here on.
     */
    'tab.load': { input: { text: string }; output: { tab: string; pass: string; state: unknown } | null }
    'tab.adopt': { input: { text: string }; output: Ok }
  }
}
