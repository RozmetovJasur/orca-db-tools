// Serves ui/ in a normal browser with a stand-in for Orca's frame API, answered by the real
// bundled worker. Used by the UI tests (tests/e2e/ui.e2e.mjs) and for manual checks:
//   node tests/e2e/harness.mjs   ->  http://127.0.0.1:47811/ (panel), /tab.html?doc=<json> (tab)
// Started by hand it has the two connections of scripts/test-dbs.sh.
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const UI = path.join(PLUGIN, 'ui')

// The frame shim: what Orca installs as window.orca, plus test hooks (__focus)
const shim = `<script>
(() => {
  const handlers = []
  const hasUndefined = (v) => v === undefined || (v !== null && typeof v === 'object' && Object.values(v).some(hasUndefined))
  const params = new URLSearchParams(location.search)
  const docText = params.get('doc')
  // Each test page gets its own storage space (kept across reloads of the same URL)
  const ns = params.get('ns') ?? ''
  window.__focus = async (name, path, branch = 'main') => {
    await fetch('/__focus', { method: 'POST', body: JSON.stringify({ name, path, branch }) })
    for (const h of handlers) h({ context: { displayName: name, branch, terminals: [] } })
  }
  window.orca = {
    host: { call: async () => null, has: () => false },
    on: (event, handler) => {
      if (event === 'workspace.changed') {
        handlers.push(handler)
        fetch('/__focused').then((r) => r.json()).then((f) => handler({ context: { displayName: f.name, branch: f.branch, terminals: [] } }))
      }
      return { dispose() {} }
    },
    plugin: {
      request: async (name, input) => {
        // Orca's bridge accepts plain JSON only
        if (input !== undefined && hasUndefined(input)) { const e = new Error('input: Invalid input'); e.code = 'invalid_argument'; throw e }
        const r = await fetch('/__request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, input }) })
        const j = await r.json()
        if (!j.ok) { const e = new Error(j.error); e.code = 'handler_error'; throw e }
        return j.output
      }
    },
    files: { saveAs: async (o) => { window.__saved = { name: o.suggestedName, size: o.data.byteLength ?? o.data.length, text: typeof o.data === 'string' ? o.data : new TextDecoder().decode(o.data) }; return { status: 'saved' } } },
    storage: {
      get: async (k) => { const v = localStorage.getItem('t:' + ns + ':' + k); return v === null ? null : JSON.parse(v) },
      // Like Orca, refuse values above 64 KB
      set: async (k, v) => {
        const json = JSON.stringify(v)
        if (json.length > 65536) { const e = new Error('the message is larger than Orca accepts'); e.code = 'too_large'; throw e }
        localStorage.setItem('t:' + ns + ':' + k, json)
      }
    },
    document: docText === null ? undefined : {
      get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: docText } }),
      onDidChange: (h) => { setTimeout(() => h({ version: 1, readOnly: false, content: { kind: 'text', text: docText } }), 0); return { dispose() {} } }
    }
  }
})()
</script>`

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

async function body(req) {
  let s = ''
  for await (const chunk of req) s += chunk
  return s
}

const defaultFocused = () => ({ name: 'demo', path: mkdtempSync(path.join(tmpdir(), 'dbtools-ws-')), branch: 'main' })

export const PG = { name: 'Shop PG', type: 'postgres', host: '127.0.0.1', port: 55432, user: 'test', database: 'shop_ui', readOnly: false, scope: 'demo', color: 'blue' }
export const MY = { name: 'Shop MySQL', type: 'mysql', host: '127.0.0.1', port: 53306, user: 'root', database: 'shop_ui', readOnly: false, scope: null }

/**
 * Starts the harness. `focused` is the workspace Orca reports as focused; `editorOpens` collects
 * the worker's editor.open calls.
 */
export async function startHarness({ port = 0, focused = defaultFocused() } = {}) {
  const handlers = new Map()
  const commands = new Map()
  // `delays`: request name -> ms, to make the page wait for the database like a slow connection would
  const state = { focused, editorOpens: [], logs: [], storage: new Map(), secrets: new Map(), delays: {} }
  const fakeOrca = {
    panels: { handle: (name, fn) => handlers.set(name, fn), post: () => undefined },
    commands: { register: (id, fn) => { commands.set(id, fn); return { dispose() {} } } },
    host: {
      call: async (method, params) => {
        if (method === 'workspace.readContext') return { branch: state.focused.branch, displayName: state.focused.name, terminals: [] }
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-' + state.focused.name, kind: 'worktree', name: state.focused.name, project: state.focused.project ?? state.focused.name, path: state.focused.path, branch: state.focused.branch, hostId: 'local' }], truncated: false }
        }
        if (method === 'secrets.protection') return { status: 'os-keyring' }
        if (method === 'editor.open') {
          if (path.isAbsolute(params.path)) throw new Error('path must be relative and inside the workspace')
          state.editorOpens.push(params)
          return { opened: true }
        }
        throw new Error(`unsupported ${method}`)
      }
    },
    log: (m) => state.logs.push(m),
    events: { on: () => ({ dispose() {} }) },
    storage: {
      get: async (k) => (state.storage.has(k) ? structuredClone(state.storage.get(k)) : null),
      set: async (k, v) => { state.storage.set(k, structuredClone(v)) },
      delete: async (k) => { state.storage.delete(k) },
      keys: async () => [...state.storage.keys()]
    },
    secrets: {
      get: async (k) => state.secrets.get(k) ?? null,
      set: async (k, v) => { state.secrets.set(k, v) },
      delete: async (k) => { state.secrets.delete(k) }
    }
  }
  const worker = await import(pathToFileURL(path.join(PLUGIN, 'dist/worker.mjs')).href)
  worker.default(fakeOrca)

  async function call(name, input) {
    const fn = handlers.get(name)
    if (!fn) throw new Error(`unknown_method ${name}`)
    return fn(input, { panel: { id: 'explorer' }, signal: new AbortController().signal })
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/__focus') {
        state.focused = JSON.parse(await body(req))
        return res.writeHead(200).end('{}')
      }
      if (req.url === '/__focused') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.focused))
      if (req.method === 'POST' && req.url === '/__request') {
        const { name, input } = JSON.parse(await body(req))
        if (state.delays[name]) await new Promise((r) => setTimeout(r, state.delays[name]))
        try {
          const output = await call(name, input)
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, output }))
        } catch (e) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: e.message }))
        }
        return
      }
      const pathname = req.url.split('?')[0]
      const rel = pathname === '/' ? '/index.html' : pathname
      const file = path.join(UI, path.normalize(rel))
      if (!file.startsWith(UI)) return res.writeHead(403).end()
      let data = await readFile(file, 'utf8')
      if (rel.endsWith('.html')) data = data.replace('<script type="module"', shim + '\n<script type="module"')
      res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'text/plain' }).end(data)
    } catch {
      res.writeHead(404).end()
    }
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  return {
    url,
    state,
    call,
    /** Agrees to a pointer file, as the person would; returns its text. */
    known: async (pointer) => { const text = JSON.stringify(pointer); await call('tab.adopt', { text }); return text },
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      await worker.deactivate?.()
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const h = await startHarness({ port: 47811 })
  const pg = await h.call('profiles.save', { profile: PG, password: 'test' })
  const my = await h.call('profiles.save', { profile: MY, password: 'test' })
  console.log(JSON.stringify({ url: h.url, pg: `@${pg.id}`, my: `@${my.id}` }))
}
