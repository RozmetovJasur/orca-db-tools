# Roadmap

PhpStorm's database tools (the DataGrip engine) are the reference. Research summary from the
JetBrains docs, 2026-11 (data-editor-and-viewer, run-a-query, configuring-database-connections,
configuring-ssh-and-ssl, database-explorer, query-execution-plan, import-data, schema-comparison).

## 0.3 (in progress)

- Connection profiles per Orca project (plus "all projects"), password in Orca's encrypted secrets
- Remote databases, SSH tunnel through the system `ssh` (config aliases, agent)
- Read-only connections, enforced by the database session and by the plugin
- Table structure: columns, indexes, foreign keys, referenced by (panel tree and "Structure" in the tab)
- Keyboard navigation in the table list and the grid
- The sidebar follows the focused workspace, also when several projects call it "main"
- Themed scrollbars

## Next, ranked for daily backend work

1. Foreign-key navigation from a cell to the referenced row, and back to referencing rows
2. Copy rows as INSERT / UPDATE / JSON / CSV / Markdown / TSV
3. Value editor with JSON and PHP-serialized formatting (e.g. serialized PHP arrays stored in config tables)
4. Connection colour and a production banner (with read-only on remote profiles)
5. Go to table from anywhere (Cmd+O style) and from a table name in SQL
6. "Filter by this value" and IS NULL / NOT NULL from a cell
7. Table and column completion in the console, JOIN … ON from foreign keys
8. EXPLAIN / EXPLAIN ANALYZE with a readable tree
9. Manual transaction mode in the console with a visible "uncommitted" state
10. Quick structure popup without opening a tab
11. Generate / copy DDL of a table
12. Set DEFAULT, clone row, revert one change
13. Query parameters (`:name`, `?`) with remembered values
14. Several result tabs with pinning
15. Export results to CSV/JSON, import CSV into a table

Later: aggregates over selected cells, transpose, full-text search across tables, compare structure
between two connections, ER diagram, SSL options, introspection filters.
