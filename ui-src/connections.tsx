// The connection form (PhpStorm's data source properties).
import { useEffect, useState } from 'preact/hooks'
import type { DbType, Profile, ProfileSummary } from '../src/protocol'
import { Btn, Check, confirmDialog, dialog, ErrorBox, Field, Select, Spacer } from './components'
import { errText, req } from './core'

const TYPES: Array<[DbType, string]> = [['postgres', 'PostgreSQL'], ['mysql', 'MySQL'], ['mariadb', 'MariaDB']]
const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'] as const
const PORT: Record<DbType, number> = { postgres: 5432, mysql: 3306, mariadb: 3306 }

type Form = {
  id?: string; name: string; type: DbType; host: string; port: string; user: string; password: string; database: string; readOnly: boolean; ssl: Profile['ssl']
  sshHost: string; sshPort: string; sshUser: string; sshKey: string; color: Profile['color']; production: boolean; scope: string | null
}
const start = (p: ProfileSummary | null, project: string | null): Form => ({
  id: p?.id, name: p?.name ?? '', type: p?.type ?? 'postgres', host: p?.host ?? 'localhost', port: p ? String(p.port) : '', user: p?.user ?? '', password: '', database: p?.database ?? '', readOnly: p?.readOnly ?? false, ssl: p?.ssl ?? 'off',
  sshHost: p?.ssh?.host ?? '', sshPort: p?.ssh?.port ? String(p.ssh.port) : '', sshUser: p?.ssh?.user ?? '', sshKey: p?.ssh?.identityFile ?? '', color: p?.color ?? null, production: p?.production ?? false, scope: p ? p.scope : project
})
const profileOf = (f: Form): Partial<Profile> => ({
  id: f.id, name: f.name || `${f.database || f.type}@${f.sshHost || f.host}`, type: f.type, host: f.host, port: f.port ? Number(f.port) : undefined, user: f.user, database: f.database, readOnly: f.readOnly, ssl: f.ssl, color: f.color, production: f.production, scope: f.scope,
  ssh: f.sshHost ? { host: f.sshHost, port: f.sshPort ? Number(f.sshPort) : null, user: f.sshUser || null, identityFile: f.sshKey || null } : null
})

/** postgres://user:pass@host:5432/db and mysql://… as pasted from an .env file. */
export function parseUrl(text: string): Partial<Form> | null {
  const m = /^\s*(?:jdbc:)?(postgres(?:ql)?|pgsql|mysql|mariadb):\/\//i.exec(text)
  if (!m) return null
  try {
    const u = new URL(text.trim().replace(/^jdbc:/i, '').replace(/^\w+:/, 'http:'))
    const type: DbType = /^p/i.test(m[1]) ? 'postgres' : /^maria/i.test(m[1]) ? 'mariadb' : 'mysql'
    return { type, host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port, user: decodeURIComponent(u.username || u.searchParams.get('user') || ''), password: decodeURIComponent(u.password || u.searchParams.get('password') || ''), database: decodeURIComponent(u.pathname.slice(1)), ...(u.searchParams.get('sslmode') === 'require' ? { ssl: 'require' as const } : {}) }
  } catch { return null }
}

/** New or existing connection; resolves with its key when saved, 'deleted', or undefined. */
export const connectionDialog = (p: ProfileSummary | null, project: string | null) =>
  dialog<string>(p ? 'Connection properties' : 'New connection', (close) => <ConnectionForm p={p} project={project} close={close} />)

function ConnectionForm({ p, project, close }: { p: ProfileSummary | null; project: string | null; close: (v?: string) => void }) {
  const [f, setF] = useState(() => start(p, project))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [protection, setProtection] = useState('')
  const [ssh, setSsh] = useState(Boolean(f.sshHost))
  useEffect(() => { req('secrets.status').then((r) => setProtection(r.protection), () => undefined) }, [])
  const set = (x: Partial<Form>) => { setF((y) => ({ ...y, ...x })); setOk(null); setError(null) }
  const text = (k: 'name' | 'host' | 'port' | 'user' | 'database' | 'sshHost' | 'sshPort' | 'sshUser' | 'sshKey', label: string, placeholder = '', cls = '') =>
    <label class={`field ${cls}`}><span class="field-label">{label}</span><input id={`c-${k}`} value={f[k]} placeholder={placeholder} spellcheck={false} autocomplete="off" onInput={(e) => set({ [k]: e.currentTarget.value })}
      onPaste={(e) => { const u = k === 'host' && parseUrl(e.clipboardData?.getData('text/plain') ?? ''); if (u) { e.preventDefault(); set(u) } }} /></label>
  // Nothing typed keeps the stored password
  const password = () => (f.password !== '' ? f.password : p?.hasPassword ? undefined : '')
  const act = async (fn: () => Promise<void>) => { setBusy(true); setError(null); setOk(null); try { await fn() } catch (e) { setError(errText(e)) } finally { setBusy(false) } }
  const form = ssh ? f : { ...f, sshHost: '' }
  const test = () => act(async () => { const r = await req('profiles.test', { profile: profileOf(form), password: password() }); setOk(`Connected in ${r.ms} ms: ${r.version}`) })
  const submit = () => act(async () => { const { id } = await req('profiles.save', { profile: profileOf(form), password: password() }); close(`@${id}`) })
  const remove = async () => { if (p && await confirmDialog('Delete connection', `Delete “${p.name}” and its saved password? The database itself is not touched.`, 'Delete', true)) await act(async () => { await req('profiles.delete', { id: p.id }); close('deleted') }) }
  return <form class="conn-form" onSubmit={(e) => { e.preventDefault(); void submit() }}>
    <div class="dialog-body">
      <div class="form-row"><Field label="Database type"><Select id="c-type" value={f.type} options={TYPES} onChange={(type) => set({ type })} /></Field>{text('name', 'Name', 'Shown in the tree')}</div>
      <div class="form-row">{text('host', 'Host (or paste a connection URL)', 'localhost')}{text('port', 'Port', String(PORT[f.type]), 'narrow')}</div>
      <div class="form-row">{text('user', 'User')}<label class="field"><span class="field-label">Password</span><input id="c-password" type="password" autocomplete="off" value={f.password} placeholder={p?.hasPassword ? 'Saved, leave empty to keep' : ''} onInput={(e) => set({ password: e.currentTarget.value })} /></label></div>
      <div class="form-row">{text('database', 'Database', f.type === 'postgres' ? 'postgres' : 'all databases')}<Field label="Encryption"><Select id="c-ssl" value={f.ssl} options={[['off', 'None'], ['require', 'TLS'], ['verify', 'TLS, verify certificate']]} onChange={(ssl) => set({ ssl })} /></Field></div>
      <Check label="Connect through SSH" checked={ssh} onChange={(v) => { setSsh(v); setOk(null); setError(null) }} />
      {ssh && <><div class="form-row">{text('sshHost', 'SSH host', 'Address or alias from ~/.ssh/config')}{text('sshPort', 'Port', '22', 'narrow')}</div><div class="form-row">{text('sshUser', 'SSH user', 'From ~/.ssh/config')}{text('sshKey', 'Key file', 'From ~/.ssh/config or the agent')}</div><div class="field-hint">The database host above is the address as the SSH server sees it, often localhost.</div></>}
      <div class="form-row"><Check label="Read-only" checked={f.readOnly} onChange={(readOnly) => set({ readOnly })} /><Check label="Production (warn before changes)" checked={f.production} onChange={(production) => set(production && !p ? { production, readOnly: true, color: f.color ?? 'red' } : { production })} />
        {(project || f.scope) && <Check label={`Only in project ${f.scope ?? project}`} checked={f.scope !== null} onChange={(v) => set({ scope: v ? p?.scope ?? project : null })} />}</div>
      <div class="swatches" role="group" aria-label="Colour">{[null, ...COLORS].map((c) => <button type="button" class={`swatch ${c ? `c-${c}` : ''} ${f.color === c ? 'on' : ''}`} title={c ?? 'No colour'} aria-label={c ?? 'No colour'} onClick={() => set({ color: c })} />)}</div>
      {error && <ErrorBox text={error} />}{ok && <div class="good">{ok}</div>}
      <div class="field-hint">{protection === 'unavailable' ? 'This computer has no key store that Orca can use, so a password cannot be saved.' : 'The password is kept in Orca’s encrypted storage, not in the project.'}</div>
    </div>
    <div class="dialog-foot">{p && <Btn danger disabled={busy} onClick={remove}>Delete</Btn>}<Btn id="c-test" disabled={busy} onClick={test}>{busy ? 'Connecting…' : 'Test connection'}</Btn><Spacer /><Btn onClick={() => close()}>Cancel</Btn><button class="btn primary" id="c-save" disabled={busy}>Save</button></div>
  </form>
}
