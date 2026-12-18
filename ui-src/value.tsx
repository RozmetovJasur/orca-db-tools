// The value pane: one cell in full, with JSON laid out, and editing for table data.
import { useEffect, useState } from 'preact/hooks'
import type { Cell } from '../src/protocol'
import { Btn, ErrorBox, Spacer, toast } from './components'
import { boxed, unboxed } from './copyas'
import { copyText, errText, plural } from './core'

const pretty = (v: string): string | null => {
  if (!/^\s*[[{]/.test(v)) return null
  // Reading numbers would round long ones: lay the text out instead of rebuilding it
  try { JSON.parse(v) } catch { return null }
  let out = ''; let depth = 0; let i = 0
  const nl = () => `\n${'  '.repeat(depth)}`
  while (i < v.length) {
    const c = v[i]
    if (c === '"') { let j = i + 1; while (v[j] !== '"') j += v[j] === '\\' ? 2 : 1; out += v.slice(i, j + 1); i = j + 1; continue }
    if (/\s/.test(c)) { i++; continue }
    if (c === '{' || c === '[') {
      const close = /^\s*[}\]]/.exec(v.slice(i + 1))
      if (close) { out += c + close[0].trim(); i += 1 + close[0].length; continue }
      depth++; out += c + nl()
    } else if (c === '}' || c === ']') { depth--; out += nl() + c } else if (c === ',') out += c + nl()
    else if (c === ':') out += ': '
    else out += c
    i++
  }
  return out
}

type Props = {
  title: string; type: string
  /** Changes when another cell is shown. */
  id: string
  load: () => Promise<Cell | undefined>
  canEdit: boolean; nullable: boolean
  onSave: (v: Cell) => void
  onClose: () => void
}
export function ValuePane(p: Props) {
  const [value, setValue] = useState<Cell | undefined>(undefined)
  const [text, setText] = useState('')
  const [laidOut, setLaidOut] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const show = (v: Cell | undefined, format: boolean) => { setValue(v); setText(v ? (format && pretty(v)) || boxed(v) : '') }
  useEffect(() => {
    let on = true
    setError(null)
    p.load().then((v) => on && show(v, laidOut), (e) => on && setError(errText(e)))
    return () => { on = false }
  }, [p.id])
  const json = value ? pretty(value) !== null : false
  const shown = value ? (laidOut && pretty(value)) || boxed(value) : ''
  const changed = text !== shown
  return <div class="view value-pane">
    <div class="toolbar">
      <span class="title ellipsis" title={p.title}>{p.title}</span><span class="muted">{p.type}</span><Spacer />
      {json && <Btn icon="format" title="Lay out JSON" active={laidOut} onClick={() => { setLaidOut(!laidOut); show(value, !laidOut) }} />}
      <Btn icon="copy" title="Copy value" onClick={async () => { if (await copyText(value ?? '')) toast('Value copied') }} />
      <Btn icon="close" title="Close value pane" onClick={p.onClose} />
    </div>
    {error ? <ErrorBox text={error} /> : <textarea class="value-text" spellcheck={false} readOnly={!p.canEdit} value={text} placeholder={value === null ? '<null>' : value === undefined ? '' : 'empty string'} onInput={(e) => setText(e.currentTarget.value)}
      onKeyDown={(e) => { e.stopPropagation() }} />}
    <div class="statusbar"><span>{value === null ? 'NULL' : value === undefined ? '' : plural(value.length, 'character')}</span><Spacer />
      {p.canEdit && p.nullable && value !== null && <button class="link" onClick={() => { p.onSave(null); show(null, laidOut) }}>Set NULL</button>}
      {p.canEdit && changed && <><button class="link" onClick={() => show(value, laidOut)}>Cancel</button><button class="link" onClick={() => { const v = unboxed(text, value); p.onSave(v); show(v, laidOut) }}>Apply to cell</button></>}
    </div>
  </div>
}
