# Changelog

## 1.0.0

- Fork of Ork DB 0.6.0 under a new id (`db-tools`), so it installs next to it. Connections have to be added again.
- New interface: explorer tree, data grid, SQL console, table designer, DDL, diagram, structure compare,
  search in data, sessions, import and export.
- Read-only connections run every statement in a READ ONLY transaction that is rolled back.
- The SSH tunnel uses a socket in a private folder instead of a local port.
- Tab files that this plugin did not write ask before they open anything.

Versions before the fork:


## 0.6.0

- Renamed to **Ork DB** (plugin id `ork-db`, was `ddev-db`), as it is no longer DDEV only. Being a new
  id, Orca installs it next to the old one: connection profiles have to be added again. Table tabs live in
  `.ork-db/` (was `.ddev-db/`).
- Published for the Orca plugin directory: the manifest is at the repository root, MIT license.
- Docker Compose databases are detected like DDEV projects: every compose service on the PostgreSQL
  (5432) or MySQL/MariaDB (3306) port, credentials from the variables the official and Bitnami images
  read (`POSTGRES_*`, `MYSQL_*`, `MARIADB_*`, `POSTGRESQL_*`), matched to the workspace by the compose
  project's folder. A service needs a published port; one without it, or with its password in a
  `*_PASSWORD_FILE` secret, says so and points to a connection profile.
- DDEV is no longer required: without it (or without Docker) that source is simply empty.
- The user interface, messages and errors are in English; numbers follow the system locale.
- UI and worker tests take their DDEV projects from `DDEV_DB_TEST_PROJECT` / `DDEV_DB_TEST_OTHER_PROJECT`
  and are skipped without them.

## 0.5.0

- Tabs are titled for what they are. Orca titles an editor tab with its file name and offers a plugin no
  other way to name it, so the pointer files are named for the title: a DB tab is `DB.dbtab` (each in a
  folder of its own under `.ddev-db/`, so every DB tab can carry the same name), a table opened in its
  own tab `DB · orders.dbtab` (another project's: `DB · shop · orders.dbtab`). Was `shop-4.ddevdb`,
  `orders.ddevtable`. A DB tab keeps its title when it shows a table; the table is named inside it.
- Tabs open before this release keep working: `.ddevdb` and `.ddevtable` are still opened.

## 0.4.4

- Keys typed in the SQL editor stay in it: Enter (accepting a completion or a new line), arrows and "/"
  no longer open the highlighted table, move the list cursor or jump to the search, and in a table they
  no longer edit, move or copy the selected grid cell. The keyboard handler took the editor
  (a contenteditable) for the page itself.

## 0.4.3

- The SQL editor above a DB tab's table list takes typing again: a click in it moved the cursor to the
  table search, because the editor (CodeMirror) is a contenteditable and the list's "click anywhere
  focuses the search" rule only spared inputs and textareas.

## 0.4.2

- Ctrl+Opt+D opens a new DB tab every time (`project.ddevdb`, `project-2.ddevdb`, …) instead of taking
  over the project's open one, which lost the table and the SQL it showed. Orca does not tell a plugin
  which tabs are open, so a file name is never handed out twice. A table clicked in the sidebar and ←
  still go to the project's DB tab.
- A newer request to a tab (a table clicked in the sidebar) replaces what it shows, never the SQL typed
  in it.
- SQL typed while a tab is still restoring (just after it comes back into view) is kept and saved; the
  restore used to overwrite it with the saved text.

## 0.4.1

- SQL typed in a tab belongs to that tab: it is saved with the tab's state and comes back when the tab
  does, and a new tab starts with an empty editor. Before, every tab of a project loaded the project's
  last draft. The sidebar keeps its one draft per project; the query history stays per project.

## 0.4.0

- SQL console with syntax highlighting and completion of the database's tables and columns
  (CodeMirror 6, PostgreSQL / MySQL / MariaDB dialects, bundled from ui-src/); Cmd+Enter runs the
  selection or everything, Ctrl+Space completes.
- Foreign keys: ↗ in a key cell (or Cmd+B / Cmd+↓ on it) opens the referenced row in the same tab;
  the record view lists what the row points to and the rows pointing at it; ← steps back.
- Range selection with Shift (click or arrows); Cmd+C copies it as tab-separated text.
  "Copy as…": INSERT, UPDATE, JSON, CSV, TSV or Markdown of the selected rows (or the page).
- Connection colour (stripe and header tint) and a red "PRODUCTION" banner for production profiles.
- SQL in the DB tab too: a compact editor above the table list and between search and WHERE in a
  table; its result takes the place of the list or grid until closed (×).
- Tabs keep their state: Orca reloads a tab's page whenever it comes back into view, so the page saves
  the source, table, filters, sort, page, Data/Structure, ← history, scroll and pending edits (by primary
  key) under the tab's id and restores them. A newer request (sidebar click, shortcut) wins.
- No blink when a tab comes back: it paints the saved screen (rows of the page, table list) at once and
  refreshes it from the database in the background; no "Loading…" before the pointer is read.
  Orca refuses storage values above ~64 KB: the tab state is stored apart from the screen cache, which
  is trimmed to fit, so a big page never costs the state.

## 0.3.0

- Connection profiles per Orca project (or for every project): PostgreSQL, MySQL, MariaDB, local or remote,
  optionally through an SSH tunnel made by the system `ssh` (config aliases, agent). Passwords in Orca's
  encrypted secrets. "Test connection" before saving.
- Read-only connections (the default for new ones): the database session refuses writes and the plugin
  blocks editing and anything but SELECT / WITH / SHOW / EXPLAIN / DESCRIBE.
- Table structure: a tree under each table in the list (→ / ←) and a "Structure" mode in the table tab
  (columns with defaults and comments, indexes, foreign keys, tables pointing back; click to open them).
- Keyboard: arrows, Page Up/Down, Enter and → / ← in the table list, typing goes to the filter;
  arrows and Tab move the selected cell in the grid, Escape clears it.
- The sidebar follows the focused workspace also when several projects call it "main" (terminal paths
  from the orca CLI); when it still cannot tell, it stays on the current source.
- Themed thin scrollbars.
- "/" (and Cmd+F outside Orca, which keeps Cmd+F for its own find) focuses the table filter in the list
  and the data search in a table tab.
- The "new connection tab" shortcut is now Ctrl+Opt+D (Cmd+Shift+D splits Orca's terminal, Cmd+Opt+B opens its browser).
- Removed the "+" entry: Orca saves such new files as untitled-N.ddevdb in the project root.
- ← in a table tab goes back to the project's connection tab.
- Ctrl+Opt+D opens a tab with this project's connections only (its DDEV project, its profiles, global profiles), picking the only one automatically;
  "Show all" lists the rest.
- Security: a remote profile needs an SSH tunnel or SSL (Required / with certificate verification), so logins
  and data never cross a network in clear text; the form says how Orca protects stored passwords.
- Orca gives a plugin tab the keyboard only after a click inside it; in the table list that first click
  puts the cursor in the search, so typing, arrows and Enter work at once.
- Needs the new `secrets:own` capability.

## 0.2.0

- Tables open in their own editor tabs (custom editor on `.ddevtable` pointer files in `.ddev-db/`).
- Ctrl+Opt+D (Ctrl+Alt+D) opens a database tab to pick a table; Enter in the table filter opens the first match.
- The sidebar panel follows the focused workspace and keeps each project's state.
- Fixed: opening a table failed in Orca with "input: Invalid input" (undefined field in the request).
- Fixed: ddev failed in Orca's worker without `HOME`.
- Regression tests: worker (`orca plugin test`) and UI (headless Chrome).
- Needs the new `workspace:write` capability (opening tabs) and Orca 1.4.248.

## 0.1.0

- Sidebar panel: DDEV project picker, tables, data grid with search, WHERE, sort and paging,
  pending edits committed in one transaction, record view, SQL console with history.
