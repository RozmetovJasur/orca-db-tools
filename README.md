# Ork DB (Orca plugin)

A database client for Orca, PhpStorm style: browse, search and edit PostgreSQL, MySQL and MariaDB
databases. DDEV and Docker Compose projects are detected with nothing to configure; any other database,
local or remote (SSH tunnel, read-only by default), is a connection profile.

## Install

In Orca: Settings → Plugins, search for **Ork DB** (community plugins). Or from a terminal:

```bash
orca plugin install gdulamat/ork-db
```

The plugin runs its own worker process (it needs your `ddev`, `docker` and `ssh`), so Orca asks you to
approve it once per version.

## Where databases come from

- **DDEV**: every project from `ddev list`, credentials from `ddev describe`.
- **Docker Compose**: every compose service listening on 5432 (PostgreSQL) or 3306 (MySQL/MariaDB),
  outside DDEV. Credentials come from the variables the official and Bitnami images read
  (`POSTGRES_USER/PASSWORD/DB`, `MYSQL_*` / `MARIADB_*` with the application user first, else root,
  `POSTGRESQL_*`). The service must publish its port (`ports: ["5432"]` is enough, any host port).
  A password in a `*_PASSWORD_FILE` secret is not visible to the plugin: add a connection profile.
- **Connection profiles**: anything else, local or remote (below).

A workspace inside a DDEV project's or compose project's folder opens that database by default.

## Features

- Sidebar panel: project picker, table list with a filter and estimated row counts, SQL console.
  It follows the focused Orca workspace (worktrees inside the project directory count) and keeps
  each project's state when you switch away and back.
- Tables open in their own editor tabs, so several can be open at once, like terminals or browser tabs.
  Click a table, or press Enter in the filter to open the first match.
- Connection profiles (tab **Connections**): per Orca project or for all projects, local or remote, SSH tunnel
  through your `ssh` config, read-only by default, password in Orca's encrypted secrets.
- Structure of a table: → in the list (tree) or **Structure** in its tab.
- Keyboard: ↑↓ Enter → ← in the table list (typing filters), arrows in the grid.
- **Ctrl+Opt+D (Ctrl+Alt+D)** opens a database tab of the workspace's project, ready to type a table name.
- A tab is a small pointer file in `.ork-db/` of the workspace, named for the tab title Orca shows (`<project>/DB.dbtab`, `<project>-2/DB.dbtab`, `<project>/DB · <table>.dbtab`);
  the folder ignores itself in git.
- Data grid: paging, sort by clicking a header, full-text search across all columns, raw `WHERE` filter.
- Editing: double-click a cell (Enter saves the cell, Shift+Enter new line, Esc cancels, Cmd/Ctrl+Backspace sets NULL),
  record view (click the row number) with a NULL button per field, add and delete rows.
  Changes stay pending (highlighted) until **Submit** / Cmd+S applies them in one transaction; any failure rolls back all of them.
  Each UPDATE/DELETE must hit exactly one row by primary key. Tables without a primary key, views and binary columns are read-only.
- SQL console: Cmd/Ctrl+Enter runs the selection or the whole text (auto-commit), first 500 rows shown,
  confirmation for `DROP`, `TRUNCATE` and `UPDATE`/`DELETE` without `WHERE`, per-project history and draft.
- Long values are cut to 1000 characters in the grid; editing fetches the full value.

## Tests

```bash
npm test             # build, then worker and UI regression tests
npm run test:worker  # orca plugin test: worker handlers through Orca's own host checks
npm run test:ui      # headless Chrome: panel and table tab against the real worker
node tests/e2e/harness.mjs   # the same harness for manual checks on http://127.0.0.1:47811
```

They need a running DDEV project with PostgreSQL, named by `DDEV_DB_TEST_PROJECT`; without it the
worker and UI tests are skipped. Docker Compose detection is tested against the compose project named by
`DDEV_DB_TEST_COMPOSE_PROJECT` (read-only), and its parsing without Docker by `npm run test:unit`. Workspace switching also needs a second running DDEV project,
`DDEV_DB_TEST_OTHER_PROJECT`, and is skipped without it. The UI tests need Google Chrome (`CHROME_PATH`
when it is not in `/Applications`). The harness focuses the test project's folder, or
`DDEV_DB_TEST_WORKSPACE`. The tests work on scratch tables they drop afterwards. Run them before tagging
a version:

```bash
DDEV_DB_TEST_PROJECT=my-shop DDEV_DB_TEST_OTHER_PROJECT=my-blog npm test
```

## Releasing

Orca loads `~/orca-plugins/ork-db-live`, not this repo: it ties its approval to the exact files, so
editing the loaded folder would hide the plugin until the next approval. `bash scripts/release.sh`
builds, runs the tests, copies the plugin's files (manifest, `dist/`, `ui/`) there and prints the approval command to run in Orca.

## Development

```bash
npm install
npm run build                        # bundles src/worker.ts + drivers into dist/worker.mjs
npx tsc -p .                         # type-check
orca plugin dev load . --json        # prints the approval command on first load
orca plugin dev watch . --check --shot .orca/shots --json
```

`ui/` is plain HTML/JS/CSS loaded as written. `dist/worker.mjs` is committed because Orca runs it directly.

A release is a `vX.Y.Z` tag on a commit whose `orca-plugin.json` carries that version; the Orca plugin
directory lists the newest tag by itself.

## License

MIT
