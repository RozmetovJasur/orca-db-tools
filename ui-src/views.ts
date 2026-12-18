// What every tab view gets. Each view is one component in its own file; main.tsx picks it by spec.kind.
import type { ConnInfo, TabSpec } from '../src/protocol'

export type Spec<K extends TabSpec['kind']> = Extract<TabSpec, { kind: K }>
export type ViewProps<K extends TabSpec['kind']> = {
  spec: Spec<K>
  /** Null for views without a connection (home, compare). */
  info: K extends 'home' | 'compare' ? null : ConnInfo
  /** The tab's id; names its console session and its saved state. */
  tab: string
  /** What this tab showed before Orca reloaded its page, or null. */
  saved: Record<string, unknown> | null
  /** The tab was asked to show `spec` just now; false when it only comes back with what it showed. */
  request: boolean
  /** Remembers what the tab shows (debounced). `cache` is kept in memory only; the rest survives a restart and must stay small. */
  remember: (state: Record<string, unknown> & { cache?: unknown }) => void
  /** Shows something else in this same tab. */
  go: (spec: TabSpec) => void
}
