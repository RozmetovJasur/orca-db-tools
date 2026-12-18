// The database tree: connections, databases, schemas and everything in them.
import { useEffect, useRef, useState } from 'preact/hooks'
import type { ConnInfo, DbObject, DbProject, ObjectKind, ProfileSummary, SchemaInfo, TableStructure, TabSpec } from '../src/protocol'
import { attempt, Btn, Check, confirmDialog, dialog, Icon, promptDialog, reviewAndRun, runAction, showMenu, Spacer, toast, type MenuItems } from './components'
import { connectionDialog } from './connections'
import { copyText, errText, fmt, fmtBytes, load, MOD, mod, openTab, req, save } from './core'
import { exportDialog } from './export'

type Source = { key: string; label: string; project: DbProject | null; profile: ProfileSummary | null; own: boolean }
type Kind = 'source' | 'database' | 'schema' | 'group' | 'object' | 'sub' | 'leaf' | 'note' | 'title'
type Node = {
  id: string; depth: number; kind: Kind; label: string; icon: string
  extra?: string; right?: string; title?: string; bad?: boolean; off?: boolean; open?: boolean; leaf?: boolean
  source?: Source; conn?: string; schema?: string; obj?: DbObject; group?: string; part?: { kind: 'column' | 'index' | 'fk' | 'trigger' | 'check' | 'key'; name: string }
  ref?: { schema: string; table: string }
}
type Loaded<T> = { data?: T; error?: string; loading?: boolean }

const ROW = 22
const GROUPS: Array<[string, string, ObjectKind[]]> = [
  ['tables', 'tables', ['table', 'foreign']], ['views', 'views', ['view', 'matview']], ['routines', 'routines', ['function', 'procedure']], ['triggers', 'triggers', ['trigger']], ['events', 'scheduled events', ['event']],
  ['sequences', 'sequences', ['sequence']], ['types', 'object types', ['type']], ['extensions', 'extensions', ['extension']]
]
const KIND_WORD: Record<ObjectKind, string> = { table: 'table', foreign: 'foreign table', view: 'view', matview: 'materialized view', sequence: 'sequence', function: 'function', procedure: 'procedure', trigger: 'trigger', type: 'type', event: 'event', extension: 'extension' }
const isData = (k: ObjectKind) => ['table', 'view', 'matview', 'foreign'].includes(k)

export function Explorer({ inTab = false }: { inTab?: boolean }) {
  const cache = useRef({ info: new Map<string, Loaded<ConnInfo>>(), databases: new Map<string, Loaded<string[]>>(), schemas: new Map<string, Loaded<SchemaInfo[]>>(), objects: new Map<string, Loaded<DbObject[]>>(), tables: new Map<string, Loaded<TableStructure>>() }).current
  const [sources, setSources] = useState<Source[] | null>(null)
  const [project, setProject] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [openIds, setOpenIds] = useState<Set<string>>(new Set())
  const [picked, setPicked] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [system, setSystem] = useState(false)
  const [, bump] = useState(0)
  const draw = () => bump((n) => n + 1)
  const [view, setView] = useState({ top: 0, h: 600 })
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const ready = useRef(false)

  // ---------- loading ----------

  const fetchInto = async <T,>(map: Map<string, Loaded<T>>, key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    const has = map.get(key)
    if (has?.loading) return undefined
    map.set(key, { ...has, loading: true, error: undefined })
    draw()
    try {
      const data = await fn()
      map.set(key, { data })
      return data
    } catch (e) {
      map.set(key, { error: errText(e) })
      return undefined
    } finally { draw() }
  }
  const K = (...p: string[]) => p.join('\u0000')
  const loadConn = async (conn: string) => {
    const info = cache.info.get(conn)?.data ?? await fetchInto(cache.info, conn, () => req('conn.info', { conn }))
    if (!info) return null
    if (!cache.schemas.get(conn)?.data) await fetchInto(cache.schemas, conn, () => req('meta.schemas', { conn }))
    return info
  }
  const loadObjects = (conn: string, schema: string) => fetchInto(cache.objects, K(conn, schema), () => req('meta.objects', { conn, schema }))
  const loadTable = (conn: string, schema: string, table: string) => fetchInto(cache.tables, K(conn, schema, table), () => req('meta.table', { conn, schema, table }))

  const openSource = async (src: Source) => {
    const ids = new Set([src.key])
    setOpenIds((o) => new Set([...o, src.key]))
    const info = await loadConn(src.key)
    if (!info) return
    if (info.type === 'postgres' && !cache.databases.get(src.key)?.data) void fetchInto(cache.databases, src.key, async () => (await req('meta.databases', { conn: src.key })).map((d) => d.name))
    ids.add(`${src.key}/db`)
    // Straight to the tables of the default schema, the usual place to go
    if (info.defaultSchema) {
      ids.add(`${src.key}/s:${info.defaultSchema}`); ids.add(`${src.key}/s:${info.defaultSchema}/tables`)
      void loadObjects(src.key, info.defaultSchema)
    }
    setOpenIds((o) => new Set([...o, ...ids]))
  }

  const loadSources = async () => {
    try {
      const r = await req('sources.list')
      setError(null)
      setProject(r.orcaProject)
      const list: Source[] = [
        ...r.projects.map((p) => ({ key: p.name, label: p.label, project: p, profile: null, own: p.name === r.suggested })),
        ...r.profiles.map((p) => ({ key: `@${p.id}`, label: p.name, project: null, profile: p, own: Boolean(p.scope && p.scope === r.orcaProject) }))
      ]
      const rank = (x: Source) => (x.own ? 0 : x.profile && !x.profile.scope ? 1 : x.profile ? 2 : x.project?.status === 'running' ? 3 : 4)
      list.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
      setSources(list)
      return list
    } catch (e) {
      setError(errText(e))
      setSources([])
      return []
    }
  }
  useEffect(() => {
    void (async () => {
      setSystem(await load('showSystem', false))
      const list = await loadSources()
      ready.current = true
      const first = list.find((x) => x.own && (x.profile || x.project?.status === 'running')) ?? (list.filter((x) => x.profile || x.project?.status === 'running').length === 1 ? list.find((x) => x.profile || x.project?.status === 'running') : undefined)
      if (first) { setPicked([first.key]); void openSource(first) }
    })()
    // Another workspace in front: its databases come first
    let last = ''
    const sub = orca.on('workspace.changed', (e: { context: { displayName: string; branch: string } | null }) => {
      const key = `${e.context?.displayName}\u0000${e.context?.branch}`
      if (key === last) return
      last = key
      if (ready.current) void loadSources().then((list) => { const own = list.find((x) => x.own && (x.profile || x.project?.status === 'running')); if (own) void openSource(own) })
    })
    const el = box.current as HTMLDivElement
    const o = new ResizeObserver(() => setView((v) => ({ ...v, h: el.clientHeight })))
    o.observe(el)
    return () => { (sub as { dispose(): void } | undefined)?.dispose?.(); o.disconnect() }
  }, [])

  /** Closes a connection's sessions; asks first when that would roll back work in a console. */
  const reconnect = async (key: string): Promise<boolean> => {
    const r = await req('conn.reconnect', { conn: key }).catch(() => ({ done: true, openTransactions: 0 }))
    if (r.done) return true
    if (!(await confirmDialog('Open transactions', `${r.openTransactions === 1 ? 'A console has an open transaction' : `${r.openTransactions} consoles have open transactions`} on this connection. Reconnecting rolls the uncommitted work back.`, 'Roll back and reconnect', true))) return false
    await req('conn.reconnect', { conn: key, force: true })
    return true
  }
  const refresh = async (n?: Node) => {
    if (n?.conn && n.schema) {
      for (const k of cache.tables.keys()) if (k.startsWith(K(n.conn, n.schema))) cache.tables.delete(k)
      await loadObjects(n.conn, n.schema)
      for (const id of openIds) { const t = new RegExp(`^${escapeRe(n.conn)}/s:${escapeRe(n.schema)}/tables/([^/]+)$`).exec(id); if (t) void loadTable(n.conn, n.schema, decodeURIComponent(t[1])) }
      return
    }
    for (const key of [...openIds].filter((i) => sources?.some((x) => x.key === i))) if (!(await reconnect(key))) return
    Object.values(cache).forEach((c) => c.clear())
    const list = await loadSources()
    for (const x of list) if (openIds.has(x.key)) void openSource(x)
  }

  // ---------- tree as a flat list ----------

  const f = filter.trim().toLowerCase()
  const nodes: Node[] = []
  const note = (id: string, depth: number, label: string, bad = false) => nodes.push({ id: `${id}/note`, depth, kind: 'note', label, icon: bad ? 'warn' : '', bad, leaf: true })
  const tableParts = (base: Node, conn: string, schema: string, o: DbObject) => {
    const t = cache.tables.get(K(conn, schema, o.name))
    const d = base.depth + 1
    if (!t?.data) return note(base.id, d, t?.error ?? 'Loading…', Boolean(t?.error))
    const s = t.data
    const common = { conn, schema, obj: o }
    const fkCols = new Set(s.foreignKeys.flatMap((x) => x.columns))
    for (const c of s.columns) nodes.push({ ...common, id: `${base.id}/c:${c.name}`, depth: d, kind: 'leaf', leaf: true, label: c.name, icon: c.pk ? 'key' : fkCols.has(c.name) ? 'fk' : 'column', extra: `${c.type}${c.nullable ? '' : ' not null'}${c.default ? ` = ${c.default}` : ''}${c.identity ? ` ${c.identity}` : ''}`, title: c.comment ?? undefined, part: { kind: 'column', name: c.name } })
    const sub = (key: string, label: string, n: number, items: () => void) => { if (!n) return; const id = `${base.id}/${key}`; const open = openIds.has(id); nodes.push({ ...common, id, depth: d, kind: 'sub', label, icon: 'folder', right: String(n), open }); if (open) items() }
    sub('keys', 'keys', s.indexes.filter((i) => i.primary || i.constraint).length, () => s.indexes.filter((i) => i.primary || i.constraint).forEach((i) => nodes.push({ ...common, id: `${base.id}/keys/${i.name}`, depth: d + 1, kind: 'leaf', leaf: true, label: i.name, icon: 'key', extra: `(${i.columns.join(', ')})`, part: { kind: 'key', name: i.name } })))
    sub('fks', 'foreign keys', s.foreignKeys.length, () => s.foreignKeys.forEach((x) => nodes.push({ ...common, id: `${base.id}/fks/${x.name}`, depth: d + 1, kind: 'leaf', leaf: true, label: x.name, icon: 'fk', extra: `(${x.columns.join(', ')}) → ${x.refTable} (${x.refColumns.join(', ')})`, part: { kind: 'fk', name: x.name }, ref: { schema: x.refSchema, table: x.refTable } })))
    sub('indexes', 'indexes', s.indexes.length, () => s.indexes.forEach((i) => nodes.push({ ...common, id: `${base.id}/indexes/${i.name}`, depth: d + 1, kind: 'leaf', leaf: true, label: i.name, icon: 'index', extra: `(${i.columns.join(', ')})${i.unique ? ' unique' : ''}`, title: i.definition ?? undefined, part: { kind: 'index', name: i.name } })))
    sub('checks', 'checks', s.checks.length, () => s.checks.forEach((x) => nodes.push({ ...common, id: `${base.id}/checks/${x.name}`, depth: d + 1, kind: 'leaf', leaf: true, label: x.name, icon: 'check', extra: x.expression, part: { kind: 'check', name: x.name } })))
    sub('triggers', 'triggers', s.triggers.length, () => s.triggers.forEach((x) => nodes.push({ ...common, id: `${base.id}/triggers/${x.name}`, depth: d + 1, kind: 'leaf', leaf: true, label: x.name, icon: 'trigger', extra: `${x.timing} ${x.events}`, part: { kind: 'trigger', name: x.name } })))
    sub('refs', 'referenced by', s.referencedBy.length, () => s.referencedBy.forEach((x) => nodes.push({ ...common, id: `${base.id}/refs/${x.table}.${x.name}`, depth: d + 1, kind: 'leaf', leaf: true, label: x.table, icon: 'table', extra: `(${x.columns.join(', ')})`, ref: { schema: x.schema, table: x.table } })))
  }
  const schemaNodes = (src: Source, conn: string, depth: number) => {
    const list = cache.schemas.get(conn)
    if (!list?.data) return note(conn, depth, list?.error ?? 'Loading…', Boolean(list?.error))
    for (const sc of list.data) {
      if (sc.system && !system) continue
      const id = `${conn}/s:${sc.name}`
      const objs = cache.objects.get(K(conn, sc.name))
      const hits = f && objs?.data ? objs.data.filter((o) => o.name.toLowerCase().includes(f)) : null
      if (f && objs?.data && !hits?.length && !sc.name.toLowerCase().includes(f)) continue
      const open = openIds.has(id) || Boolean(hits?.length)
      nodes.push({ id, depth, kind: 'schema', label: sc.name, icon: 'schema', source: src, conn, schema: sc.name, open, off: sc.system, extra: sc.isDefault && list.data.length > 1 ? 'default' : undefined })
      if (!open) continue
      if (!objs?.data) { note(id, depth + 1, objs?.error ?? 'Loading…', Boolean(objs?.error)); continue }
      let any = false
      for (const [g, label, kinds] of GROUPS) {
        const items = (hits ?? objs.data).filter((o) => kinds.includes(o.kind))
        if (!items.length) continue
        any = true
        const gid = `${id}/${g}`
        const gopen = openIds.has(gid) || Boolean(hits)
        nodes.push({ id: gid, depth: depth + 1, kind: 'group', label, icon: 'folder', source: src, conn, schema: sc.name, group: g, open: gopen, right: fmt(items.length) })
        if (!gopen) continue
        for (const o of items) {
          const n: Node = { id: `${gid}/${encodeURIComponent(o.kind === 'table' ? o.name : `${o.kind}:${o.id}`)}`, depth: depth + 2, kind: 'object', label: o.name, icon: o.kind, source: src, conn, schema: sc.name, obj: o, leaf: !isData(o.kind), extra: o.detail ?? undefined, right: o.kind === 'table' && o.rows !== null ? `~${fmt(o.rows)}` : undefined, title: [o.comment, o.bytes !== null && fmtBytes(o.bytes)].filter(Boolean).join('\n') || undefined }
          n.open = !n.leaf && openIds.has(n.id)
          nodes.push(n)
          if (n.open) tableParts(n, conn, sc.name, o)
        }
      }
      if (!any) note(id, depth + 1, 'Empty schema')
    }
  }
  let section = ''
  for (const src of sources ?? []) {
    const title = src.own ? `Project ${project ?? ''}`.trim() : src.project && src.project.status !== 'running' ? 'Not running' : 'Other databases'
    if (title !== section && (sources?.length ?? 0) > 1) { nodes.push({ id: `title:${title}`, depth: 0, kind: 'title', label: title, icon: '', leaf: true, open: title !== 'Not running' || openIds.has('stopped') }); section = title }
    // Stopped projects can be many: one line until asked for
    if (title === 'Not running' && !openIds.has('stopped') && (sources?.length ?? 0) > 1) continue
    const running = !src.project || src.project.status === 'running'
    const info = cache.info.get(src.key)
    const open = openIds.has(src.key) && running
    nodes.push({ id: src.key, depth: 0, kind: 'source', label: src.label, icon: 'server', source: src, conn: src.key, open, off: !running, leaf: !running, extra: !running ? src.project?.status : info?.data ? `${info.data.type === 'postgres' ? 'PostgreSQL' : info.data.type === 'mysql' ? 'MySQL' : 'MariaDB'} ${/[\d.]+/.exec(info.data.version)?.[0] ?? ''}${info.data.readOnly ? ' · read-only' : ''}` : src.profile ? `${src.profile.type}` : src.project?.source === 'ddev' ? 'DDEV' : 'Docker Compose',
      title: src.profile ? `${src.profile.user}@${src.profile.host}:${src.profile.port}${src.profile.ssh ? ` through ${src.profile.ssh.host}` : ''}` : src.project?.approot })
    if (!open) continue
    if (!info?.data) { note(src.key, 1, info?.error ?? 'Connecting…', Boolean(info?.error)); continue }
    if (info.data.type === 'postgres') {
      const dbid = `${src.key}/db`
      const dopen = openIds.has(dbid)
      nodes.push({ id: dbid, depth: 1, kind: 'database', label: info.data.database, icon: 'database', source: src, conn: src.key, open: dopen })
      if (dopen) schemaNodes(src, src.key, 2)
      for (const name of cache.databases.get(src.key)?.data ?? []) {
        if (name === info.data.database) continue
        const conn = `${src.key}#${name}`
        const o = openIds.has(conn)
        nodes.push({ id: conn, depth: 1, kind: 'database', label: name, icon: 'database', source: src, conn, open: o })
        if (o) schemaNodes(src, conn, 2)
      }
    } else schemaNodes(src, src.key, 1)
  }
  const cur = nodes.findIndex((n) => n.id === picked[picked.length - 1])
  const current = nodes[cur] as Node | undefined
  const readOnlyOf = (conn?: string) => Boolean(conn && (cache.info.get(conn)?.data ?? cache.info.get(conn.split('#')[0])?.data)?.readOnly)
  const selected = nodes.filter((n) => picked.includes(n.id))

  // ---------- actions ----------

  const toggle = (n: Node, open = !n.open) => {
    if (n.kind === 'title' && n.label === 'Not running') { setOpenIds((o) => { const x = new Set(o); if (!x.delete('stopped')) x.add('stopped'); return x }); return }
    if (n.leaf || n.kind === 'title') return
    setOpenIds((o) => { const x = new Set(o); if (open) x.add(n.id); else x.delete(n.id); return x })
    if (!open) return
    if (n.kind === 'source' && n.source) void openSource(n.source)
    else if (n.kind === 'database' && n.conn) void loadConn(n.conn).then((i) => { if (i && n.conn !== n.source?.key) { const sc = `${n.conn}/s:${i.defaultSchema}`; setOpenIds((o) => new Set([...o, sc, `${sc}/tables`])); void loadObjects(n.conn as string, i.defaultSchema) } })
    else if (n.kind === 'schema' && n.conn && n.schema) { setOpenIds((o) => new Set([...o, `${n.id}/tables`])); if (!cache.objects.get(K(n.conn, n.schema))?.data) void loadObjects(n.conn, n.schema) } else if (n.kind === 'object' && n.conn && n.schema && n.obj) void loadTable(n.conn, n.schema, n.obj.name)
  }
  const specOf = (n: Node): TabSpec | null => {
    if (n.ref && n.conn) return { kind: 'table', conn: n.conn, schema: n.ref.schema, name: n.ref.table, objectKind: 'table' }
    if (n.kind !== 'object' || !n.obj || !n.conn || !n.schema) return null
    return isData(n.obj.kind) ? { kind: 'table', conn: n.conn, schema: n.schema, name: n.obj.name, objectKind: n.obj.kind } : { kind: 'object', conn: n.conn, schema: n.schema, name: n.obj.name, objectKind: n.obj.kind, id: n.obj.id }
  }
  const activate = (n: Node) => { const s = specOf(n); if (s) void attempt(() => openTab(s)); else toggle(n) }
  const ddl = (n: Node) => { const o = n.obj; if (o && n.conn && n.schema) void attempt(() => openTab({ kind: 'object', conn: n.conn as string, schema: n.schema as string, name: o.name, objectKind: o.kind, id: o.id })) }
  const newConsole = (n?: Node) => { const conn = n?.conn ?? sources?.find((x) => x.own)?.key; if (!conn) return toast('Choose a database first', 'error'); void attempt(() => openTab({ kind: 'console', conn, schema: n?.schema }, false)) }
  const after = (n: Node, ok: boolean, text: string) => { if (ok) { toast(text); void refresh(n) } }

  /** One plan runs on one connection; a selection across several must not all land on the first. */
  const oneConnection = (list: Node[]): boolean => {
    if (new Set(list.map((x) => x.conn)).size < 2) return true
    toast('The selection spans several connections. Select objects of one connection.', 'error')
    return false
  }
  const where = (n: Node) => `${n.source?.label ?? ''}${n.conn?.includes('#') ? ` › ${n.conn.split('#')[1]}` : ''} › ${n.schema}`
  const drop = (list: Node[]) => attempt(async () => {
    const objs = list.filter((n) => n.kind === 'object' && n.obj)
    const n = objs[0]
    if (!n?.conn || !n.obj || !oneConnection(objs)) return
    const o = n.obj
    const what = objs.length === 1 ? `${KIND_WORD[o.kind]} ${o.name}` : `${objs.length} objects`
    const pg = cache.info.get(n.conn)?.data?.type === 'postgres'
    const go = await dialog<{ cascade: boolean }>('Drop', (close) => <DropForm what={what} names={objs.map((x) => x.label)} canCascade={pg} close={close} />)
    if (!go) return
    after(n, await runAction(`Drop ${what} in ${where(n)}`, n.conn, { type: 'drop', objects: objs.map((x) => ({ kind: (x.obj as DbObject).kind, schema: x.schema as string, name: (x.obj as DbObject).name, id: (x.obj as DbObject).id })), cascade: go.cascade }, { ok: 'Drop', danger: true, readOnly: readOnlyOf(n.conn) }), `Dropped ${what}`)
  })
  const truncate = (list: Node[]) => attempt(async () => {
    const t = list.filter((n) => n.obj?.kind === 'table')
    const n = t[0]
    if (n?.conn && oneConnection(t)) after(n, await runAction(`Delete all rows of ${t.length === 1 ? n.label : `${t.length} tables`} in ${where(n)}`, n.conn, { type: 'truncate', tables: t.map((x) => ({ schema: x.schema as string, name: (x.obj as DbObject).name })), cascade: false, restartIdentity: true }, { ok: 'Truncate', danger: true, readOnly: readOnlyOf(n.conn) }), 'Truncated')
  })
  const rename = (n: Node) => attempt(async () => {
    const ro = { readOnly: readOnlyOf(n.conn) }
    if (n.kind === 'schema' && n.conn && n.schema) { const to = await promptDialog('Rename schema', 'New name', n.schema, 'Next'); if (to && to !== n.schema) { const ok = await runAction('Rename schema', n.conn, { type: 'renameSchema', name: n.schema, to }, ro); if (ok) { toast('Renamed'); cache.schemas.delete(n.conn); void loadConn(n.conn) } } return }
    const o = n.obj
    if (!o || !n.conn || n.kind !== 'object') return
    const to = await promptDialog(`Rename ${KIND_WORD[o.kind]}`, 'New name', o.name, 'Next')
    if (to && to !== o.name) after(n, await runAction(`Rename ${o.name}`, n.conn, { type: 'rename', kind: o.kind, schema: o.schema, name: o.name, id: o.id, to }, ro), `Renamed to ${to}`)
  })
  const dropPart = (n: Node) => attempt(async () => {
    if (!n.part || !n.conn || !n.schema || !n.obj) return
    const at = { schema: n.schema, table: n.obj.name }
    const a = n.part.kind === 'column' ? { type: 'dropColumn' as const, ...at, column: n.part.name } : n.part.kind === 'fk' ? { type: 'dropForeignKey' as const, ...at, name: n.part.name } : { type: 'dropIndex' as const, ...at, index: n.part.name }
    if (await runAction(`Drop ${n.part.name}`, n.conn, a, { ok: 'Drop', danger: true, readOnly: readOnlyOf(n.conn) })) { toast(`Dropped ${n.part.name}`); void loadTable(n.conn, n.schema, n.obj.name) }
  })
  const duplicate = (n: Node) => attempt(async () => {
    const o = n.obj
    if (!o || !n.conn) return
    const r = await dialog<{ to: string; withData: boolean }>('Duplicate table', (close) => <DuplicateForm name={o.name} close={close} />)
    if (r) after(n, await runAction(`Duplicate ${o.name}`, n.conn, { type: 'duplicateTable', schema: o.schema, name: o.name, ...r }, { readOnly: readOnlyOf(n.conn) }), `Created ${r.to}`)
  })
  const comment = (n: Node) => attempt(async () => {
    const o = n.obj
    if (!o || !n.conn) return
    const text = await dialog<string>('Comment', (close) => <CommentForm value={o.comment ?? ''} close={close} />)
    if (text !== undefined) after(n, await runAction(`Comment on ${o.name}`, n.conn, { type: 'comment', schema: o.schema, name: o.name, kind: o.kind, comment: text }, { readOnly: readOnlyOf(n.conn) }), 'Comment saved')
  })
  const create = (what: 'schema' | 'database', n: Node) => attempt(async () => {
    const name = await promptDialog(`New ${what}`, 'Name', '', 'Next')
    if (!name || !n.conn) return
    if (await runAction(`Create ${what}`, n.conn, what === 'schema' ? { type: 'createSchema', name } : { type: 'createDatabase', name }, { readOnly: readOnlyOf(n.conn) })) {
      toast(`Created ${name}`)
      cache.schemas.delete(n.conn); cache.databases.delete(n.source?.key ?? '')
      if (n.source) void openSource(n.source)
    }
  })
  const dropSchema = (n: Node) => attempt(async () => {
    if (!n.conn || !n.schema) return
    const pg = cache.info.get(n.conn)?.data?.type === 'postgres'
    const r = await dialog<{ cascade: boolean }>('Drop schema', (close) => <DropForm what={`schema ${n.schema}`} names={[`${fmt(cache.objects.get(K(n.conn as string, n.schema as string))?.data?.length ?? null) || 'all'} objects in it`]} canCascade={pg} close={close} />)
    if (r && await runAction(`Drop schema ${n.schema}`, n.conn, { type: 'dropSchema', name: n.schema, cascade: r.cascade }, { ok: 'Drop', danger: true, readOnly: readOnlyOf(n.conn) })) { toast('Dropped'); cache.schemas.delete(n.conn); void loadConn(n.conn) }
  })
  const editConnection = async (src: Source | null) => {
    const r = await connectionDialog(src?.profile ?? null, project)
    if (!r) return
    for (const m of Object.values(cache)) for (const k of [...m.keys()]) if (src && (k === src.key || k.startsWith(`${src.key}\u0000`) || k.startsWith(`${src.key}#`))) m.delete(k)
    const list = await loadSources()
    const made = list.find((x) => x.key === r)
    if (made) { setPicked([made.key]); void openSource(made) }
  }

  const menuFor = (n: Node): MenuItems => {
    const list = selected.length > 1 && picked.includes(n.id) ? selected : [n]
    const tabsOf = (spec: TabSpec, newTab = false) => () => attempt(() => openTab(spec, newTab))
    const conn = n.conn as string
    const schema = n.schema as string
    const ro = readOnlyOf(conn)
    const copyName = { label: 'Copy name', icon: 'copy', onClick: () => attempt(() => copyText(list.map((x) => x.obj && x.part ? x.part.name : x.schema && x.kind === 'object' ? x.label : x.label).join(', '))) }
    const consoleItem = { label: 'New console', icon: 'console', hint: 'F4', onClick: () => newConsole(n) }
    if (n.kind === 'title' || n.kind === 'note') return n.bad ? [{ label: 'Copy message', icon: 'copy', onClick: () => attempt(() => copyText(n.label)) }, { label: 'Try again', icon: 'refresh', onClick: () => refresh() }] : []
    if (n.kind === 'source' || n.kind === 'database') {
      const info = cache.info.get(conn)?.data
      return [consoleItem, info && { label: 'Sessions', icon: 'sessions', onClick: tabsOf({ kind: 'sessions', conn }) }, '-',
        info && { label: 'New schema…', icon: 'add', disabled: ro, onClick: () => create('schema', n) }, info?.type === 'postgres' && { label: 'New database…', icon: 'add', disabled: ro, onClick: () => create('database', n) }, '-',
        n.source?.profile && { label: 'Connection properties…', icon: 'settings', onClick: () => editConnection(n.source as Source) }, { label: 'Reconnect', icon: 'refresh', hint: 'F5', onClick: () => refresh() }, copyName]
    }
    if (n.kind === 'schema' || n.kind === 'group') {
      const tables = cache.objects.get(K(conn, schema))?.data?.filter((o) => o.kind === 'table').map((o) => o.name) ?? []
      return [consoleItem, { label: 'New table…', icon: 'table', disabled: ro, onClick: tabsOf({ kind: 'design', conn, schema, name: null }) }, '-',
        { label: 'Diagram', icon: 'diagram', onClick: tabsOf({ kind: 'diagram', conn, schema }) }, { label: 'Search in data…', icon: 'search', onClick: tabsOf({ kind: 'search', conn, schema }) }, { label: 'Compare with…', icon: 'compare', onClick: tabsOf({ kind: 'compare', source: { conn, schema }, target: null }) }, '-',
        { label: 'Export as SQL…', icon: 'download', disabled: !tables.length, onClick: () => exportDialog(conn, { type: 'dump', schema, tables, structure: true, data: true, drop: false }, schema) }, { label: 'Import file…', icon: 'upload', disabled: ro, onClick: tabsOf({ kind: 'import', conn, schema }) }, '-',
        n.kind === 'schema' && { label: 'Rename…', disabled: ro, onClick: () => rename(n) }, n.kind === 'schema' && { label: 'Drop schema…', icon: 'trash', danger: true, disabled: ro, onClick: () => dropSchema(n) }, { label: 'Refresh', icon: 'refresh', hint: 'F5', onClick: () => refresh(n) }, n.kind === 'schema' && copyName]
    }
    if (n.part || n.kind === 'sub') {
      return [n.ref && { label: `Open ${n.ref.table}`, icon: 'table', onClick: () => activate(n) }, { label: 'Edit table', icon: 'edit', onClick: tabsOf({ kind: 'design', conn, schema, name: (n.obj as DbObject).name }) }, n.part && copyName,
        n.part && ['column', 'index', 'fk', 'key'].includes(n.part.kind) && '-', n.part && ['column', 'index', 'fk', 'key'].includes(n.part.kind) && { label: 'Drop…', icon: 'trash', danger: true, disabled: ro, onClick: () => dropPart(n) }]
    }
    const o = n.obj
    if (!o) return n.ref ? [{ label: `Open ${n.ref.table}`, icon: 'table', onClick: () => activate(n) }] : []
    const tables = list.filter((x) => x.obj?.kind === 'table')
    const one = list.length === 1
    const table = o.kind === 'table'
    return [
      isData(o.kind) && one && { label: 'Open data', icon: 'table', hint: 'Enter', onClick: () => activate(n) }, isData(o.kind) && one && { label: 'Open data in a new tab', onClick: () => attempt(() => openTab(specOf(n) as TabSpec, true)) },
      one && { label: 'Show DDL', icon: 'format', hint: `${MOD}B`, onClick: () => ddl(n) }, table && one && { label: 'Edit table', icon: 'edit', hint: `${MOD}E`, onClick: tabsOf({ kind: 'design', conn, schema, name: o.name }) }, consoleItem, '-',
      table && one && { label: 'Diagram', icon: 'diagram', onClick: tabsOf({ kind: 'diagram', conn, schema, table: o.name }) }, isData(o.kind) && one && { label: 'Export data…', icon: 'download', onClick: () => exportDialog(conn, { type: 'table', schema, table: o.name }, o.name) },
      tables.length > 0 && { label: tables.length > 1 ? `Export ${tables.length} tables as SQL…` : 'Export as SQL…', icon: 'download', onClick: () => exportDialog(conn, { type: 'dump', schema, tables: tables.filter((x) => x.conn === conn && x.schema === schema).map((x) => x.label), structure: true, data: true, drop: false }, tables.length === 1 ? o.name : schema) },
      table && one && { label: 'Import CSV…', icon: 'upload', disabled: ro, onClick: tabsOf({ kind: 'import', conn, schema, table: o.name }) }, '-', copyName,
      table && one && { label: 'Duplicate…', icon: 'clone', disabled: ro, onClick: () => duplicate(n) }, one && ['table', 'view', 'matview'].includes(o.kind) && { label: 'Comment…', disabled: ro, onClick: () => comment(n) }, one && { label: 'Rename…', hint: 'F2', disabled: ro, onClick: () => rename(n) },
      o.kind === 'matview' && one && { label: 'Refresh data', icon: 'refresh', disabled: ro, onClick: () => attempt(async () => { if (await runAction(`Refresh ${o.name}`, conn, { type: 'refreshMatview', schema, name: o.name })) toast('Refreshed') }) }, '-',
      tables.length > 0 && { label: 'Truncate…', danger: true, disabled: ro, onClick: () => truncate(list) }, { label: one ? 'Drop…' : `Drop ${list.length} objects…`, icon: 'trash', danger: true, hint: 'Del', disabled: ro, onClick: () => drop(list) }
    ]
  }

  const pick = (n: Node, e?: MouseEvent | KeyboardEvent) => {
    if (n.kind === 'title') return
    if (e && mod(e)) setPicked((p) => (p.includes(n.id) ? p.filter((x) => x !== n.id) : [...p, n.id]))
    else if (e?.shiftKey && current) { const a = nodes.indexOf(current); const b = nodes.indexOf(n); const range = nodes.slice(Math.min(a, b), Math.max(a, b) + 1).filter((x) => x.kind === 'object').map((x) => x.id); setPicked([...range.filter((x) => x !== n.id), n.id]) } else setPicked([n.id])
  }
  const show = (i: number) => { const el = box.current as HTMLDivElement; if (i * ROW < el.scrollTop) el.scrollTop = i * ROW; else if ((i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * ROW - el.clientHeight }
  const onKey = (e: KeyboardEvent) => {
    const k = e.key
    const inInput = e.target === input.current
    const n = current
    const step = (d: number) => { let i = cur; do { i += d } while (nodes[i]?.kind === 'title'); i = Math.max(0, Math.min(nodes.length - 1, cur < 0 ? nodes.findIndex((x) => x.kind !== 'title') : i)); if (nodes[i] && nodes[i].kind !== 'title') { pick(nodes[i]); show(i) } }
    const done = () => { e.preventDefault(); e.stopPropagation() }
    if (k === 'ArrowDown') { done(); step(1) } else if (k === 'ArrowUp') { done(); step(-1) } else if (k === 'PageDown' || k === 'PageUp') { done(); for (let i = 0; i < 1; i++) { const to = Math.max(0, Math.min(nodes.length - 1, cur + (k === 'PageDown' ? 1 : -1) * Math.floor(view.h / ROW))); if (nodes[to]) { pick(nodes[to]); show(to) } } } else if (k === 'Enter') { done(); const hit = inInput && f && (!n || n.kind !== 'object' || !n.label.toLowerCase().includes(f)) ? nodes.find((x) => x.kind === 'object') : n; if (hit) activate(hit) } else if (k === 'Escape' && filter) { done(); setFilter(''); box.current?.focus() } else if (k === 'F5') { done(); void refresh(n?.schema ? n : undefined) } else if (k === 'F4') { done(); newConsole(n) } else if (inInput) return
    else if (k === 'ArrowRight' && n) { done(); if (!n.open && !n.leaf) toggle(n, true); else step(1) } else if (k === 'ArrowLeft' && n) { done(); if (n.open) toggle(n, false); else { for (let i = cur - 1; i >= 0; i--) if (nodes[i].depth < n.depth && nodes[i].kind !== 'title') { pick(nodes[i]); show(i); break } } } else if (k === 'Delete' && n) { done(); if (readOnlyOf(n.conn)) toast('Read-only connection', 'error'); else if (n.part) void dropPart(n); else if (n.kind === 'object') void drop(selected) } else if (k === 'F2' && n) { done(); if (!readOnlyOf(n.conn)) void rename(n) } else if (mod(e) && k.toLowerCase() === 'b' && n) { done(); ddl(n) } else if (mod(e) && k.toLowerCase() === 'e' && n?.obj?.kind === 'table' && n.conn && n.schema) { done(); const spec: TabSpec = { kind: 'design', conn: n.conn, schema: n.schema, name: n.obj.name }; void attempt(() => openTab(spec)) } else if (k === 'ContextMenu' && n) { done(); const b = (box.current as HTMLDivElement).getBoundingClientRect(); showMenu({ x: b.left + 30, y: b.top + (cur + 1) * ROW - view.top }, menuFor(n)) } else if (k.length === 1 && !mod(e) && !e.altKey && k !== ' ') { done(); setFilter(filter + k); input.current?.focus() }
  }
  const mark = (s: string) => { const i = f ? s.toLowerCase().indexOf(f) : -1; return i < 0 ? s : <>{s.slice(0, i)}<mark>{s.slice(i, i + f.length)}</mark>{s.slice(i + f.length)}</> }

  const first = Math.max(0, Math.floor(view.top / ROW) - 6)
  const lastRow = Math.min(nodes.length, Math.ceil((view.top + view.h) / ROW) + 6)
  return <div class="view" onKeyDown={onKey}>
    <div class="toolbar">
      <Btn icon="add" id="new" title="New" onClick={(e) => showMenu(e, [{ label: 'Connection…', icon: 'server', onClick: () => editConnection(null) }, '-', { label: 'Console', icon: 'console', disabled: !current?.conn, onClick: () => newConsole(current) }, { label: 'Table…', icon: 'table', disabled: !current?.schema || readOnlyOf(current?.conn), onClick: () => attempt(() => openTab({ kind: 'design', conn: current?.conn as string, schema: current?.schema as string, name: null })) },
        { label: 'Schema…', icon: 'schema', disabled: !current?.conn || readOnlyOf(current?.conn), onClick: () => create('schema', current as Node) }])} />
      <Btn icon="refresh" title="Refresh (F5)" onClick={() => refresh(current?.schema ? current : undefined)} />
      <Btn icon="console" title="New console (F4)" disabled={!current?.conn} onClick={() => newConsole(current)} />
      <Btn icon="diagram" title="Diagram" disabled={!current?.schema} onClick={() => attempt(() => openTab({ kind: 'diagram', conn: current?.conn as string, schema: current?.schema as string, table: current?.obj?.kind === 'table' ? current.obj.name : null }))} />
      <Spacer />
      <Btn icon="collapse" title="Collapse all" onClick={() => setOpenIds(new Set())} />
      <Btn icon="more" title="Options" onClick={(e) => showMenu(e, [{ label: 'Show system schemas', checked: system, onClick: () => { setSystem(!system); save('showSystem', !system) } }, { label: 'Compare structure…', icon: 'compare', onClick: () => attempt(() => openTab({ kind: 'compare', source: null, target: null })) }, !inTab && { label: 'Open this tree in a tab', onClick: () => attempt(() => openTab({ kind: 'home' })) }])} />
    </div>
    <div class="tree-filter"><input ref={input} id="filter" type="search" placeholder="Find an object" value={filter} spellcheck={false} onInput={(e) => setFilter(e.currentTarget.value)} /></div>
    <div class="tree" ref={box} tabIndex={0} role="tree" aria-label="Databases" onScroll={(e) => setView((v) => ({ ...v, top: (e.target as HTMLElement).scrollTop }))}>
      {sources === null && <div class="empty"><span class="spinner" /> Looking for databases…</div>}
      {error && <div class="error"><pre>{error}</pre></div>}
      {sources?.length === 0 && !error && <div class="empty"><p>No databases yet.</p><p>Docker Compose and DDEV databases appear here while they run. For any other server:</p><Btn primary icon="add" onClick={() => editConnection(null)}>New connection</Btn></div>}
      <div class="tree-in" style={{ height: nodes.length * ROW }}>
        {nodes.slice(first, lastRow).map((n, i) => <div key={n.id} role="treeitem" aria-expanded={n.leaf ? undefined : n.open} aria-selected={picked.includes(n.id)} data-id={n.id} data-kind={n.kind} title={n.title ?? (n.bad ? n.label : undefined)} style={{ top: (first + i) * ROW, paddingLeft: 4 + n.depth * 14 }}
          class={`tnode ${picked.includes(n.id) ? 'sel' : ''} ${n.off ? 'off' : ''} ${n.kind === 'title' ? 'section-title' : ''}`} onPointerDown={(e) => { if (e.button !== 0) return; if (n.kind === 'title') toggle(n); else if (!(e.target as Element).closest('.tw')) pick(n, e) }} onDblClick={(e) => { if (!(e.target as Element).closest('.tw')) activate(n) }}
          onContextMenu={(e) => { if (!picked.includes(n.id)) pick(n); const m = menuFor(n); if (m.length) showMenu(e, m); else e.preventDefault() }}>
          {n.kind !== 'title' && <span class={`tw ${n.open ? 'open' : ''}`} onClick={() => toggle(n)}>{!n.leaf && <Icon name="chevron" />}</span>}
          {n.source?.profile?.color && n.kind === 'source' && <span class={`dot c-${n.source.profile.color}`} />}{n.icon && <Icon name={n.icon} />}
          <span class={`label ${n.bad ? 'bad' : ''} ${n.kind === 'note' ? 'muted' : ''}`}>{n.kind === 'object' ? mark(n.label) : n.label}{n.kind === 'title' && n.label === 'Not running' && <>: {sources?.filter((x) => x.project && x.project.status !== 'running').length}<span class={`tw ${n.open ? 'open' : ''}`}><Icon name="chevron" /></span></>}</span>{n.extra && <span class="extra">{n.extra}</span>}{n.source?.profile?.production && n.kind === 'source' && <span class="badge prod">prod</span>}{n.right && <span class="right">{n.right}</span>}
        </div>)}
      </div>
    </div>
  </div>
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function DropForm({ what, names, canCascade, close }: { what: string; names: string[]; canCascade: boolean; close: (v?: { cascade: boolean }) => void }) {
  const [cascade, setCascade] = useState(false)
  return <><div class="dialog-body"><div>Drop {what}? This cannot be undone.</div>{names.length > 1 && <pre class="sql-preview">{names.join('\n')}</pre>}{canCascade && <Check label="Also drop everything that depends on it (CASCADE)" checked={cascade} onChange={setCascade} />}</div>
    <div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><Btn danger onClick={() => close({ cascade })}>Show SQL</Btn></div></>
}
function DuplicateForm({ name, close }: { name: string; close: (v?: { to: string; withData: boolean }) => void }) {
  const [to, setTo] = useState(`${name}_copy`)
  const [withData, setData] = useState(true)
  return <form onSubmit={(e) => { e.preventDefault(); if (to.trim()) close({ to: to.trim(), withData }) }}><div class="dialog-body"><label class="field"><span class="field-label">Name of the copy</span><input value={to} onInput={(e) => setTo(e.currentTarget.value)} /></label><Check label="Copy the rows too" checked={withData} onChange={setData} /></div>
    <div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><button class="btn primary">Show SQL</button></div></form>
}
function CommentForm({ value, close }: { value: string; close: (v?: string) => void }) {
  const [v, setV] = useState(value)
  return <form onSubmit={(e) => { e.preventDefault(); close(v) }}><div class="dialog-body"><textarea rows={3} value={v} onInput={(e) => setV(e.currentTarget.value)} /></div><div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><button class="btn primary">Show SQL</button></div></form>
}

// ---------- go to table ----------

type Target = { schema: string; table: string; column: string | null }
/** Finds a table or column of the connection by name; `open` gets the chosen table. */
export function goToTable(info: ConnInfo, open: (t: TabSpec) => unknown): void {
  void dialog<Target>('Go to table or column', (close) => <GoTo info={info} close={close} />).then((t) => { if (t) void attempt(() => open({ kind: 'table', conn: info.conn, schema: t.schema, name: t.table, objectKind: 'table' })) })
}
function GoTo({ info, close }: { info: ConnInfo; close: (t?: Target) => void }) {
  const [all, setAll] = useState<Record<string, Record<string, string[]>> | null>(null)
  const [q, setQ] = useState('')
  const [cur, setCur] = useState(0)
  useEffect(() => { req('meta.completion', { conn: info.conn }).then((r) => setAll(r.schemas), () => setAll({})) }, [])
  const text = q.toLowerCase()
  const hits: Array<Target & { rank: number }> = []
  for (const [schema, tables] of Object.entries(all ?? {})) for (const [table, columns] of Object.entries(tables)) {
    const i = table.toLowerCase().indexOf(text)
    const own = schema === info.defaultSchema ? 0 : 1
    if (i >= 0) hits.push({ schema, table, column: null, rank: own + (i === 0 ? 0 : 4) + table.length / 100 })
    else if (text.length > 1) for (const column of columns) { const j = column.toLowerCase().indexOf(text); if (j >= 0) hits.push({ schema, table, column, rank: 10 + own + (j === 0 ? 0 : 4) + column.length / 100 }) }
  }
  hits.sort((a, b) => a.rank - b.rank)
  const list = hits.slice(0, 200)
  return <div class="dialog-body"><input placeholder="Name" value={q} spellcheck={false} onInput={(e) => { setQ(e.currentTarget.value); setCur(0) }} onKeyDown={(e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setCur(Math.min(list.length - 1, cur + 1)) } else if (e.key === 'ArrowUp') { e.preventDefault(); setCur(Math.max(0, cur - 1)) } else if (e.key === 'Enter' && list[cur]) { e.preventDefault(); close(list[cur]) }
  }} /><div class="goto-list">{list.map((h, i) => <div key={`${h.schema}.${h.table}.${h.column}`} class={`item ${i === cur ? 'cur' : ''}`} ref={(el) => { if (i === cur) el?.scrollIntoView({ block: 'nearest' }) }} onClick={() => close(h)}><Icon name={h.column ? 'column' : 'table'} /><span>{h.column ?? h.table}</span><span class="muted">{h.column ? `${h.table} · ` : ''}{h.schema}</span></div>)}
    {!list.length && <div class="empty">{all ? 'Nothing found' : 'Loading…'}</div>}</div></div>
}
export { reviewAndRun }
