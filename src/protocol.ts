// The panel <-> worker contract. The panel is plain JS (ui/app.js), so this file documents the
// requests and types the worker side.
import type { Cell, Column, QueryResult, TableChanges, TableInfo, TableStructure } from './db'
import type { DbProject, DbType } from './ddev'
import type { Profile, ProfileSummary } from './profiles'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Detected databases (DDEV projects, Docker Compose services) and the one matching the focused Orca workspace. */
    'projects.list': {
      output: { projects: DbProject[]; profiles: ProfileSummary[]; suggested: string | null; ambiguous: string[]; orcaProject: string | null }
    }
    /** Connection summary (no password) for the header. `project` is a DDEV name, "compose:<project>/<service>" or "@<profile id>". */
    'db.info': {
      input: { project: string }
      output: {
        type: DbType; database: string; port: number; host: string; readOnly: boolean; label: string; ssh: string | null
        color: string | null; production: boolean
      }
    }
    'db.schema': { input: { project: string }; output: Record<string, string[]> }
    'db.structure': { input: { project: string; schema: string; table: string }; output: TableStructure }
    'profiles.list': { output: ProfileSummary[] }
    'secrets.status': { output: { protection: string; error?: string } }
    /** `password`: omitted keeps the stored one, '' removes it. */
    'profiles.save': { input: { profile: Partial<Profile>; password?: string | null }; output: { id: string } }
    'profiles.delete': { input: { id: string }; output: { ok: true } }
    'profiles.test': { input: { profile: Partial<Profile>; password?: string | null }; output: { ms: number; version: string } }
    'db.tables': { input: { project: string }; output: TableInfo[] }
    'db.columns': { input: { project: string; schema: string; table: string }; output: Column[] }
    'db.rows': {
      input: {
        project: string
        schema: string
        table: string
        where?: string
        search?: string
        orderBy?: { column: string; dir: 'asc' | 'desc' }
        limit: number
        offset: number
        countExact: boolean
      }
      output: { columns: Column[]; rows: Cell[][]; clipped: Array<[number, number]>; total: number | null; ms: number }
    }
    'db.apply': {
      input: { project: string; schema: string; table: string; changes: TableChanges }
      output: { updated: number; deleted: number; inserted: number }
    }
    /** Rows results carry `clipped` like db.rows. */
    'db.run': { input: { project: string; sql: string }; output: QueryResult & { clipped?: Array<[number, number]> } }
    /** The full value of one (clipped) cell. */
    'db.cell': {
      input: { project: string; schema: string; table: string; column: string; pk: Record<string, Cell> }
      output: { value: Cell }
    }
    /** Opens a table in an editor tab of the focused workspace (a small `.dbtab` pointer file named for the tab title). */
    'table.open': {
      input: { project: string; schema: string; table: string; kind: 'table' | 'view'; estimatedRows: number; newTab?: boolean }
      output: { opened: true }
    }
    'workspace.context': { output: { context: unknown; focused: { id: string; path: string } | null } }
    /** Shows the focused project's connection tab (table list). */
    'database.open': { output: { opened: true } }
    /** Drops cached connections, e.g. after `ddev restart` changed the port. */
    'db.reconnect': { input: { project: string }; output: { ok: true } }
  }
}
