// The DDL of one object, in an editor. Views, routines and triggers can be changed and applied.
import { format } from 'sql-formatter'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { ObjectKind } from '../src/protocol'
import { ident, isPg, qualified, splitStatements } from '../src/sqltext'
import { Btn, confirmDialog, ErrorBox, Icon, reviewAndRun, Sep, Spacer, Spinner, toast, useAsync } from './components'
import { copyText, errText, openTab, req } from './core'
import { SqlEditor, type SqlEditorApi } from './sql-editor'
import type { ViewProps } from './views'

const EDITABLE: ObjectKind[] = ['view', 'function', 'procedure', 'trigger']
const HAS_DATA: ObjectKind[] = ['table', 'view', 'matview', 'foreign']
const LANG = { postgres: 'postgresql', mysql: 'mysql', mariadb: 'mariadb' } as const
const KIND_WORD: Partial<Record<ObjectKind, string>> = { view: 'VIEW', function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER' }

export function ObjectView({ spec, info, saved, remember }: ViewProps<'object'>) {
  const ddl = useAsync(() => req('ddl.object', { conn: spec.conn, schema: spec.schema, name: spec.name, kind: spec.objectKind, id: spec.id }), [spec.conn, spec.schema, spec.name, spec.id])
  const completion = useAsync(() => req('meta.completion', { conn: spec.conn }), [spec.conn])
  const api = useRef<SqlEditorApi | null>(null)
  const [text, setText] = useState<string | null>(null)
  const base = ddl.data?.sql ?? null
  const pg = isPg(info.type)
  const editable = EDITABLE.includes(spec.objectKind) && !info.readOnly
  const dirty = editable && base !== null && text !== null && text !== base
  const lastBase = useRef<string | null>(null)

  // First text: what was being edited before a reload, else the server's. A refresh replaces it after asking.
  useEffect(() => {
    if (base === null || lastBase.current === base) return
    const first = lastBase.current === null
    lastBase.current = base
    const keep = first && typeof saved?.text === 'string' && saved.base === base ? (saved.text as string) : base
    setText(keep)
    api.current?.setText(keep)
  }, [base])
  useEffect(() => { if (text !== null && base !== null) remember({ text, base }) }, [text])

  const refresh = async () => {
    if (dirty && !(await confirmDialog('Discard your changes?', 'Reloading replaces the text you edited with the definition from the database.', 'Reload', true))) return
    lastBase.current = null
    ddl.reload()
  }
  const reformat = () => {
    if (text === null) return
    try { api.current?.setText(format(text, { language: LANG[info.type], keywordCase: 'upper' })) } catch (e) { toast(`Could not format this text: ${errText(e)}`, 'error') }
  }

  /** The statements that make the database take the edited text, and what the person must know first. */
  const plan = (source: string): { statements: string[]; warnings: string[] } => {
    const sql = source.trim()
    const word = KIND_WORD[spec.objectKind] as string
    const warnings: string[] = []
    if (!sql) throw new Error('The text is empty.')
    if (pg) {
      let parts = splitStatements(sql, info.type).map((s) => s.sql)
      if (spec.objectKind === 'trigger') {
        const major = parseInt(info.version, 10)
        if (major >= 14) parts = parts.map((s) => s.replace(/^(\s*)CREATE\s+(?:OR\s+REPLACE\s+)?(CONSTRAINT\s+)?TRIGGER/i, '$1CREATE OR REPLACE $2TRIGGER'))
        else {
          const table = spec.id.slice(0, spec.id.length - spec.name.length - 1)
          parts = [`DROP TRIGGER IF EXISTS ${ident(info.type, spec.name)} ON ${qualified(info.type, spec.schema, table)}`, ...parts]
          warnings.push('This PostgreSQL version has no CREATE OR REPLACE TRIGGER: the trigger is dropped first and created again.')
        }
      }
      return { statements: parts, warnings }
    }
    // MySQL and MariaDB: a routine or trigger body holds semicolons, so the text is one statement
    const one = sql.replace(/;\s*$/, '')
    if (spec.objectKind === 'view') {
      return { statements: [one.replace(/^(\s*)CREATE(\s+OR\s+REPLACE)?/i, '$1CREATE OR REPLACE')], warnings }
    }
    warnings.push(`${word[0]}${word.slice(1).toLowerCase()}s cannot be replaced in one step in ${info.type === 'mariadb' ? 'MariaDB' : 'MySQL'}: it is dropped, then created from this text. There is no transaction around the two statements. If the new text has an error, the ${word.toLowerCase()} is gone: keep a copy of the old text.`)
    return { statements: [`DROP ${word} IF EXISTS ${qualified(info.type, spec.schema, spec.name)}`, one], warnings }
  }
  const apply = async () => {
    // The text is read from the editor now and the plan is built from that one copy; the dialog shows and runs exactly it
    const now = api.current?.getText() ?? text ?? ''
    let p: ReturnType<typeof plan>
    try { p = plan(now) } catch (e) { return void toast(errText(e), 'error') }
    if (await reviewAndRun(`Apply ${spec.objectKind} ${spec.name}`, spec.conn, p, { ok: 'Apply', danger: !pg && spec.objectKind !== 'view', schema: spec.schema, readOnly: info.readOnly })) {
      toast(`${spec.name} changed`)
      lastBase.current = null
      ddl.reload()
    }
  }
  const tableSpec = { conn: spec.conn, schema: spec.schema, name: spec.name }
  const err = (e: unknown) => toast(errText(e), 'error')

  return <div class="view">
    <div class="toolbar">
      <Btn icon="refresh" title="Reload the definition from the database" onClick={refresh} />
      <Btn icon="copy" title="Copy the text" disabled={!text} onClick={async () => { if (await copyText(text ?? '')) toast('Copied') }} />
      <Btn icon="format" title="Format the SQL" disabled={!text} onClick={reformat} />
      <Sep />
      {HAS_DATA.includes(spec.objectKind) && <Btn icon="table" title="Open the data" onClick={() => void openTab({ kind: 'table', ...tableSpec, objectKind: spec.objectKind }, true).catch(err)}>Data</Btn>}
      {spec.objectKind === 'table' && <Btn icon="edit" title="Edit the table structure" onClick={() => void openTab({ kind: 'design', ...tableSpec }, true).catch(err)}>Edit table</Btn>}
      <Btn icon="console" title="Open this text in a console" disabled={!text} onClick={() => void openTab({ kind: 'console', conn: spec.conn, schema: spec.schema, sql: text ?? '' }, true).catch(err)}>Console</Btn>
      <Spacer />
      {editable && <>
        <Btn icon="undo" disabled={!dirty} title="Throw away the edits" onClick={() => api.current?.setText(base ?? '')}>Revert</Btn>
        <Btn icon="play" primary disabled={!dirty} title="Review the SQL and apply it" onClick={apply}>Apply…</Btn>
      </>}
      {info.readOnly && EDITABLE.includes(spec.objectKind) && <span class="badge warn"><Icon name="lock" /> read-only connection</span>}
    </div>
    {ddl.error && !ddl.data ? <ErrorBox text={ddl.error} onRetry={ddl.reload} /> : !ddl.data ? <Spinner text="Reading the definition…" /> :
      <SqlEditor key={`${spec.id}`} type={info.type} value={text ?? base ?? ''} readOnly={!editable} completion={completion.data} defaultSchema={spec.schema}
        onChange={(t) => setText(t)} api={(a) => { api.current = a }} />}
    {ddl.error && ddl.data && <ErrorBox text={ddl.error} onRetry={ddl.reload} />}
    <div class="statusbar"><span>{spec.objectKind} {spec.schema}.{spec.name}</span>
      <span>{editable ? (dirty ? 'edited, not applied' : 'you can edit this and apply it') : EDITABLE.includes(spec.objectKind) ? 'read only' : 'definition is for reading; use Edit table or the explorer to change it'}</span></div>
  </div>
}
