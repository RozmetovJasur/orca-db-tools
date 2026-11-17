// SQL editor for the panel: CodeMirror 6 with the database's dialect and completion of its tables
// and columns. Bundled by `npm run build:ui` into ui/sql-editor.js (plugins get no network).
import { autocompletion, closeBrackets, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { MySQL, PostgreSQL, MariaSQL, sql, type SQLNamespace } from '@codemirror/lang-sql'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap, placeholder as placeholderExt, highlightActiveLine } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

export type SqlEditorOptions = {
  doc: string
  placeholder: string
  /** Cmd/Ctrl+Enter: runs the selection, or everything when nothing is selected. */
  onRun: (sql: string) => void
  onChange: (doc: string) => void
}

export type SqlEditor = {
  dom: HTMLElement
  getText(): string
  setText(text: string): void
  /** The selected text, or the whole document. */
  selectionOrAll(): string
  setDialect(type: 'postgres' | 'mysql' | 'mariadb', schema: Record<string, string[]>): void
  focus(): void
}

// Colours come from the panel's CSS variables, so light and dark Orca themes both work
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--sql-keyword)', fontWeight: '600' },
  { tag: [t.string, t.special(t.string)], color: 'var(--sql-string)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--sql-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--sql-comment)', fontStyle: 'italic' },
  { tag: [t.typeName, t.standard(t.name)], color: 'var(--sql-type)' },
  { tag: [t.special(t.name)], color: 'var(--sql-ident)' },
  { tag: [t.operator, t.punctuation], color: 'var(--muted-fg)' }
])

const theme = EditorView.theme({
  '&': { fontSize: '12px', height: '100%', backgroundColor: 'var(--bg)', color: 'var(--fg)' },
  '.cm-content': { fontFamily: 'var(--mono)', caretColor: 'var(--fg)', padding: '6px 0' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.5' },
  '&.cm-focused': { outline: 'none' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--fg) 4%, transparent)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--primary) 28%, transparent) !important'
  },
  '.cm-cursor': { borderLeftColor: 'var(--fg)' },
  '.cm-placeholder': { color: 'var(--muted-fg)' },
  '.cm-tooltip': { backgroundColor: 'var(--card)', border: '1px solid var(--border)', color: 'var(--fg)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--primary)', color: 'var(--primary-fg)' },
  '.cm-completionDetail': { color: 'var(--muted-fg)', fontStyle: 'normal', marginLeft: '8px' },
  '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--primary) 20%, transparent)' }
})

const DIALECT = { postgres: PostgreSQL, mysql: MySQL, mariadb: MariaSQL }

export function createSqlEditor(opts: SqlEditorOptions): SqlEditor {
  const language = new Compartment()
  const dom = document.createElement('div')
  dom.className = 'sql-cm'
  let view: EditorView

  const selectionOrAll = () => {
    const sel = view.state.selection.main
    return sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to)
  }

  view = new EditorView({
    parent: dom,
    state: EditorState.create({
      doc: opts.doc,
      extensions: [
        history(),
        closeBrackets(),
        bracketMatching(),
        highlightActiveLine(),
        autocompletion({ activateOnTyping: true, icons: false }),
        syntaxHighlighting(highlight),
        language.of(sql({ dialect: PostgreSQL, upperCaseKeywords: true })),
        placeholderExt(opts.placeholder),
        EditorView.lineWrapping,
        theme,
        // Run before the default keymap, which binds Mod-Enter to "insert blank line"
        Prec.highest(keymap.of([{ key: 'Mod-Enter', run: () => { opts.onRun(selectionOrAll()); return true } }])),
        keymap.of([...completionKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => { if (u.docChanged) opts.onChange(u.state.doc.toString()) })
      ]
    })
  })

  return {
    dom,
    getText: () => view.state.doc.toString(),
    setText: (text) => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } })
    },
    selectionOrAll,
    setDialect: (type, schema) => {
      view.dispatch({
        effects: language.reconfigure(sql({ dialect: DIALECT[type] ?? PostgreSQL, upperCaseKeywords: true, schema: schema as SQLNamespace }))
      })
    },
    focus: () => view.focus()
  }
}
