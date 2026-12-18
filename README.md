# DB Tools (Orca plugin)

Database tools for [Orca](https://onorca.dev) in the spirit of PhpStorm and DataGrip: browse, edit, query and
design PostgreSQL, MySQL and MariaDB databases without leaving the editor.

![Table data with pending edits](docs/table.png)

A fork of [Ork DB](https://github.com/gdulamat/ork-db) 0.6.0 (MIT): database detection and connection
profiles come from there, the rest is rewritten.

## Install

```bash
orca plugin install RozmetovJasur/orca-db-tools
```

The plugin runs its own worker process with your user's rights (it needs `docker`, `ddev` and `ssh`), so Orca
lists what it may do and asks you to approve each version.

## Getting started

1. Open the **Database** panel in Orca's sidebar. Running Docker Compose and DDEV databases are already there;
   add any other with **+ → Connection…** (pasting a `postgresql://` or `mysql://` URL into Host fills the form).
2. Double-click a table to see and edit its data. Right-click anything for what can be done with it.
3. Press **Ctrl+Alt+D** for an SQL console of the project's database.

For a production database, tick **Read-only** and **Production** in the connection.

| SQL console | Diagram |
|---|---|
| ![SQL console with results](docs/console.png) | ![Entity-relationship diagram](docs/diagram.png) |

![Table designer with the SQL it will run](docs/design.png)

## What it does

- **Explorer** (sidebar): connections, databases, schemas, tables, views, routines, triggers, sequences,
  types; columns, keys, indexes and foreign keys of a table. Type to filter. Create, rename, duplicate,
  comment, truncate, drop: the SQL is always shown before it runs.
- **Table data**: paging, WHERE and ORDER BY fields, sorting, search in all columns, inline editing,
  paste from a spreadsheet, NULL and DEFAULT, row as a form, value pane with JSON layout, foreign-key
  navigation, copy as CSV / JSON / INSERT / UPDATE / Markdown. Edits wait until **Submit** writes them in
  one transaction; if one fails, none is saved.
- **SQL console**: completion of tables, columns and functions, the statement under the caret, several
  results with pinning, parameters (`:name`), manual transactions with commit and roll back, stop,
  EXPLAIN as a tree, history, reformat.
- **Table designer**, **DDL** of every object, **diagram** with SVG and PNG export, **structure compare**
  between two schemas with a migration script, **search in data**, **sessions** (cancel, terminate).
- **Export** (CSV, TSV, JSON, SQL, Markdown, HTML, XML, SQL script of a schema's tables) and **import** (CSV, SQL script).

## Databases

Running Docker Compose and DDEV databases appear by themselves. Others are connections: direct (TLS
required unless local) or through SSH with your `~/.ssh/config`. Passwords go to Orca's encrypted secrets.

A **read-only** connection runs every statement in a READ ONLY transaction that is rolled back, and refuses
what such a transaction would still let through. For a production server, also use a database user that may
only read. **Production** shows a red banner and asks before changes.

## Keys

| | |
|---|---|
| Ctrl+Alt+D | New console |
| Ctrl+Enter, Ctrl+Shift+Enter | Console: run the statement under the caret, run everything |
| Ctrl+Alt+L | Console: reformat |
| Ctrl+O | Go to table or column |
| Enter or typing, Ctrl+Enter | Table: edit the cell, submit |
| Alt+Insert, Ctrl+D, Ctrl+Y | Table: add, duplicate, delete row |
| Ctrl+Alt+N, Ctrl+Alt+U | Table: set NULL, set DEFAULT |
| Ctrl+B, F5, Ctrl+F | Table: go to the referenced row, reload, search |
| Enter, Ctrl+B, Ctrl+E, F4, F2, Delete | Explorer: open, DDL, edit table, console, rename, drop |

## Limits

- Tables without a primary key or a unique NOT NULL index, views and binary columns cannot be edited.
- Aggregate functions have no DDL. Changing the columns of an index in the designer drops its DESC, INCLUDE and
  operator classes; it warns first.
- Structure compare sees a renamed column as dropped and added; such items start unticked, with a warning.
- Orca does not tell a plugin that a tab was closed: a console's open transaction is rolled back after an hour without use.
- The schema SQL script holds tables only, no views or routines.
- Tested on PostgreSQL 19 and MySQL 8.4; most of it on MySQL 5.7 and MariaDB 11. Not tested on Windows or macOS.

## Development

```bash
npm install
scripts/test-dbs.sh           # throwaway PostgreSQL and MySQL on local ports ("down" removes them)
npm test                      # types, database tests, build, browser tests (Google Chrome)
node scripts/test.mjs design  # some test files only
node tests/e2e/harness.mjs    # the pages in a normal browser, on http://127.0.0.1:47811
scripts/release.sh            # build and copy to the folder Orca loads; prints the approval command
```

`src/protocol.ts` is the contract between the UI (`ui-src/`, Preact) and the worker (`src/`).
`dist/` and `ui/app.js` are built files that Orca runs directly.

## Feedback

Please open an issue with the server and its version, what you did, and the message you saw. Leave out
passwords and real data.

## License

MIT. Copyright of the original Ork DB: Mateusz Gdula.
