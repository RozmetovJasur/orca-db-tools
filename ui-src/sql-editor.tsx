// The SQL editor: CodeMirror 6 with the database's dialect and completion of its tables and columns.
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionContext } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleLineComment } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { MariaSQL, MySQL, PostgreSQL, sql } from '@codemirror/lang-sql'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, Prec, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder as placeholderExt, type DecorationSet } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { useEffect, useRef } from 'preact/hooks'
import type { DbType } from '../src/protocol'
import { statementAt } from '../src/sqltext'

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--sql-keyword)', fontWeight: '600' },
  { tag: t.string, color: 'var(--sql-string)' },
  // A quoted name is a name, not text
  { tag: t.special(t.string), color: 'var(--fg)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--sql-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--sql-comment)', fontStyle: 'italic' },
  { tag: [t.typeName, t.standard(t.name)], color: 'var(--sql-type)' },
  { tag: [t.special(t.name)], color: 'var(--sql-ident)' },
  { tag: [t.operator, t.punctuation], color: 'var(--muted-fg)' }
])
const theme = EditorView.theme({
  '&': { fontSize: '12.5px', height: '100%', backgroundColor: 'var(--bg)', color: 'var(--fg)' },
  '.cm-content': { fontFamily: 'var(--mono)', caretColor: 'var(--fg)', padding: '6px 0' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted-fg)', border: 'none', opacity: '.75' },
  '&.cm-focused': { outline: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--fg) 4%, transparent)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--primary) 28%, transparent) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--fg)' },
  '.cm-placeholder': { color: 'var(--muted-fg)' },
  '.cm-tooltip, .cm-panels': { backgroundColor: 'var(--card)', border: '1px solid var(--border)', color: 'var(--fg)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--primary)', color: 'var(--primary-fg)' },
  '.cm-completionDetail': { color: 'var(--muted-fg)', fontStyle: 'normal', marginLeft: '8px' },
  '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--primary) 20%, transparent)' },
  '.cm-statement': { backgroundColor: 'color-mix(in srgb, var(--primary) 6%, transparent)' },
  '.cm-sql-error': { textDecoration: 'underline wavy var(--danger)', textUnderlineOffset: '3px' }
})
const DIALECT = { postgres: PostgreSQL, mysql: MySQL, mariadb: MariaSQL }

const setError = StateEffect.define<{ from: number; to: number } | null>()
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(d, tr) {
    for (const e of tr.effects) if (e.is(setError)) return e.value && e.value.to > e.value.from ? Decoration.set([Decoration.mark({ class: 'cm-sql-error' }).range(e.value.from, e.value.to)]) : Decoration.none
    // Editing the text is the answer to the error: the mark goes
    return tr.docChanged ? Decoration.none : d
  },
  provide: (f) => EditorView.decorations.from(f)
})

export type Completion = { schemas: Record<string, Record<string, string[]>>; functions: string[] }
export type SqlEditorApi = {
  getText(): string
  setText(text: string): void
  insert(text: string): void
  /** The selection, else the statement under the caret; `from` is its offset. */
  current(): { sql: string; from: number } | null
  selection(): { sql: string; from: number } | null
  markError(from: number): void
  focus(): void
}
type Props = {
  type: DbType
  value: string
  /** Called with the new text on every change. */
  onChange?: (text: string) => void
  /** Mod+Enter: the selection or the statement under the caret. */
  onRun?: (s: { sql: string; from: number }) => void
  /** Mod+Shift+Enter: everything. */
  onRunAll?: () => void
  completion?: Completion | null
  defaultSchema?: string | null
  readOnly?: boolean
  placeholder?: string
  /** Tints the statement that Mod+Enter would run. */
  showStatement?: boolean
  api?: (api: SqlEditorApi) => void
}

/** `value` sets the text only at first; afterwards the editor owns it (use the api to replace it). */
export function SqlEditor(p: Props) {
  const host = useRef<HTMLDivElement>(null)
  const props = useRef(p)
  props.current = p
  const view = useRef<EditorView | null>(null)
  const language = useRef(new Compartment())

  const lang = () => {
    const { type, completion, defaultSchema } = props.current
    const support = sql({ dialect: DIALECT[type], upperCaseKeywords: true, schema: completion?.schemas ?? {}, defaultSchema: defaultSchema ?? undefined })
    const functions = (completion?.functions ?? []).map((f) => ({ label: f, type: 'function', apply: `${f}(` }))
    return [support, support.language.data.of({
      autocomplete: (c: CompletionContext) => {
        const w = c.matchBefore(/[\w$]{2,}/)
        // After a dot come columns, never functions
        if (!w || c.state.sliceDoc(w.from - 1, w.from) === '.') return null
        return { from: w.from, options: functions, validFor: /^[\w$]*$/ }
      }
    })]
  }

  useEffect(() => {
    const current = () => {
      const s = (view.current as EditorView).state
      const sel = s.selection.main
      if (!sel.empty) return { sql: s.sliceDoc(sel.from, sel.to), from: sel.from }
      const at = statementAt(s.doc.toString(), sel.head, props.current.type)
      return at && { sql: at.sql, from: at.from }
    }
    const tint = EditorView.decorations.compute(['doc', 'selection'], (s) => {
      if (!props.current.showStatement || !s.selection.main.empty || s.doc.length > 200_000) return Decoration.none
      const at = statementAt(s.doc.toString(), s.selection.main.head, props.current.type)
      if (!at) return Decoration.none
      const marks = []
      for (let pos = at.from; pos <= at.to;) { const line = s.doc.lineAt(pos); marks.push(Decoration.line({ class: 'cm-statement' }).range(line.from)); pos = line.to + 1 }
      return Decoration.set(marks)
    })
    const v = new EditorView({
      parent: host.current as HTMLDivElement,
      state: EditorState.create({
        doc: p.value,
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), history(), closeBrackets(), bracketMatching(), highlightActiveLine(), highlightSelectionMatches(), search({ top: true }),
          autocompletion({ activateOnTyping: true, icons: false }), syntaxHighlighting(highlight), language.current.of(lang()),
          placeholderExt(p.placeholder ?? ''), EditorView.lineWrapping, theme, errorField, tint,
          EditorState.readOnly.of(Boolean(p.readOnly)),
          Prec.highest(keymap.of([
            { key: 'Mod-Enter', run: () => { const c = current(); if (c && props.current.onRun) props.current.onRun(c); return Boolean(props.current.onRun) } },
            { key: 'Mod-Shift-Enter', run: () => { props.current.onRunAll?.(); return Boolean(props.current.onRunAll) } },
            { key: 'Mod-/', run: toggleLineComment }
          ])),
          keymap.of([...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
          EditorView.updateListener.of((u) => { if (u.docChanged) props.current.onChange?.(u.state.doc.toString()) })
        ]
      })
    })
    view.current = v
    const api: SqlEditorApi = {
      getText: () => v.state.doc.toString(),
      setText: (text) => v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: text.length } }),
      insert: (text) => v.dispatch(v.state.replaceSelection(text)),
      current,
      selection: () => { const s = v.state.selection.main; return s.empty ? null : { sql: v.state.sliceDoc(s.from, s.to), from: s.from } },
      markError: (from) => {
        const at = Math.max(0, Math.min(from, v.state.doc.length))
        const word = /^[\w$"`]+|^\S/.exec(v.state.sliceDoc(at, at + 80))?.[0].length ?? 0
        v.dispatch({ effects: [setError.of({ from: at, to: Math.min(v.state.doc.length, at + Math.max(1, word)) }), EditorView.scrollIntoView(at, { y: 'nearest' })] })
      },
      focus: () => v.focus()
    }
    p.api?.(api)
    return () => v.destroy()
  }, [])
  useEffect(() => { view.current?.dispatch({ effects: language.current.reconfigure(lang()) }) }, [p.type, p.completion, p.defaultSchema])
  return <div class="sql-editor" ref={host} />
}
