import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { DuckDBInstance } from "@duckdb/node-api"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BackupOptions, BackupProgress } from "@rowhound/driver-api"
import { duckdbDriver } from "../src/index.ts"

let dir: string
let source: string
let destination: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-backup-duckdb-"))
  source = join(dir, "source.duckdb")
  destination = join(dir, "backup.sql")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Runs scripts on a file and gives the rows of the last statement. */
async function run(path: string, ...scripts: string[]) {
  const instance = await DuckDBInstance.create(path)
  const connection = await instance.connect()
  try {
    let rows: unknown[] = []
    for (const sql of scripts) rows = await (await connection.run(sql)).getRowsJson()
    return rows
  } finally {
    connection.closeSync()
    instance.closeSync()
  }
}

async function backup(
  options: Partial<BackupOptions> = {},
  onProgress: (progress: BackupProgress) => void = () => {},
  signal = new AbortController().signal,
) {
  const session = await duckdbDriver.connect({ path: source }, {}, { readOnly: true })
  try {
    return await session.backup!({ destinationPath: destination, contents: "all", ...options }, { onProgress, signal })
  } finally {
    await session.close()
  }
}

async function restore(name = "restored.duckdb") {
  const path = join(dir, name)
  await run(path, readFileSync(destination, "utf8"))
  return path
}

const STRUCTURE = `
  SELECT 'table' AS kind, schema_name, table_name AS name, comment, sql FROM duckdb_tables() WHERE NOT internal
  UNION ALL SELECT 'view', schema_name, view_name, comment, sql FROM duckdb_views() WHERE NOT internal
  UNION ALL SELECT 'index', schema_name, index_name, comment, sql FROM duckdb_indexes()
  UNION ALL SELECT 'sequence', schema_name, sequence_name, comment, sql FROM duckdb_sequences()
  UNION ALL SELECT 'trigger', schema_name, trigger_name, comment, sql FROM duckdb_triggers()
  UNION ALL SELECT 'type', schema_name, type_name, comment, logical_type || coalesce(labels::VARCHAR, '')
    FROM duckdb_types() WHERE NOT internal AND database_name = current_database()
  UNION ALL SELECT 'macro', schema_name, function_name, comment, parameters::VARCHAR || parameter_types::VARCHAR || macro_definition
    FROM duckdb_functions() WHERE NOT internal
  UNION ALL SELECT 'column', schema_name, table_name || '.' || column_name, comment, data_type
    FROM duckdb_columns() WHERE NOT internal
  ORDER BY ALL`

describe("DuckDB backup", () => {
  test("restores every kind of object, in an order that works", async () => {
    await run(
      source,
      `CREATE SCHEMA "s 2"`,
      `CREATE TYPE "s 2".mood AS ENUM ('it''s', 'b')`,
      `CREATE TYPE pt AS STRUCT(x INTEGER, m "s 2".mood)`,
      "CREATE SEQUENCE ids START 5",
      "SELECT nextval('ids')",
      "CREATE MACRO plus(a, b := 5, c := 'x, y)') AS a + b",
      "CREATE MACRO many(a) AS a, (a, b := [1, 2]) AS a * len(b)",
      `CREATE MACRO typed(a INTEGER, "odd p" VARCHAR := 'q') AS a`,
      // The names sort in the reverse of the order in which they can be created.
      "CREATE TABLE z_parent (id INTEGER PRIMARY KEY)",
      "CREATE TABLE a_child (parent INTEGER REFERENCES z_parent (id), v INTEGER DEFAULT plus(1))",
      `CREATE TABLE "s 2"."T a" (
         id INTEGER DEFAULT nextval('ids') PRIMARY KEY, m "s 2".mood, p pt,
         twice INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL, name VARCHAR COLLATE nocase, CHECK (id > 0))`,
      "CREATE VIEW z_view AS SELECT * FROM z_parent",
      "CREATE MACRO from_view() AS TABLE SELECT * FROM z_view",
      "CREATE VIEW a_view AS SELECT * FROM from_view()",
      "CREATE TABLE log (n INTEGER)",
      `CREATE SEQUENCE "s 2"."other ids"`,
      `USE "s 2"`,
      `CREATE VIEW inside AS SELECT * FROM "T a"`,
      "USE main",
      `CREATE INDEX by_name ON "s 2"."T a" (lower(name))`,
      `COMMENT ON TABLE "s 2"."T a" IS 'it''s a table'`,
      `COMMENT ON COLUMN "s 2"."T a".id IS 'a column'`,
      "COMMENT ON VIEW z_view IS 'a view'",
      "COMMENT ON SEQUENCE ids IS 'a sequence'",
      "COMMENT ON TYPE pt IS 'a type'",
      "COMMENT ON MACRO plus IS 'a macro'",
      "COMMENT ON MACRO TABLE from_view IS 'a table macro'",
      `COMMENT ON INDEX "s 2".by_name IS 'an index'`,
      "INSERT INTO z_parent VALUES (1), (2)",
      "INSERT INTO a_child VALUES (2, 7)",
      `INSERT INTO "s 2"."T a" (m, p, name) VALUES ('it''s', {x: 1, m: 'b'}, 'n')`,
      "CREATE TRIGGER logs AFTER INSERT ON z_parent FOR EACH STATEMENT INSERT INTO log VALUES (1)",
    )
    expect(await backup()).toEqual({ warnings: [] })
    const path = await restore()
    expect(await run(path, STRUCTURE)).toEqual(await run(source, STRUCTURE))
    for (const table of ["z_parent", "a_child", '"s 2"."T a"', "log", "a_view"]) {
      expect(await run(path, `SELECT * FROM ${table}`)).toEqual(await run(source, `SELECT * FROM ${table}`))
    }
    expect(await run(path, "SELECT plus(1), many(2, [1, 2]), typed(3), nextval('ids')")).toEqual([[6, "4", 3, "7"]])
  })

  test("keeps every value exactly", async () => {
    await run(
      source,
      `CREATE TABLE v (a BIGINT, b DOUBLE, c VARCHAR, d TIMESTAMPTZ, e INTEGER[], f STRUCT(x INTEGER, "y z" VARCHAR),
         g MAP(VARCHAR, INTEGER), h BLOB, i INTERVAL, j HUGEINT, k BOOLEAN, l DECIMAL(38, 10), m UUID, n JSON,
         o BIT, p TIMESTAMP_NS, q INTEGER[2], s FLOAT, t DATE, u TIME)`,
      `INSERT INTO v VALUES
        (-9223372036854775808, 0.1 + 0.2, 'it''s' || chr(0) || chr(10) || '🐕', '2020-01-01 00:00:00.123456+00', [1, NULL],
         {x: 1, 'y z': 'a, "b'}, MAP {'k': 1}, '\\x00\\xFFa', INTERVAL '1 year 2 days', 170141183460469231731687303715884105727,
         true, 1234567890123456789012345678.0123456789, 'eeccb8c5-9943-b2bb-bb5e-222f4e14b687', '{"a": [1, "x"]}',
         '0101', '2020-01-01 00:00:00.123456789', [1, 2], 0.1, '0044-03-15 (BC)', '12:34:56.789'),
        (9223372036854775807, 'nan', '', 'infinity', [], NULL, MAP {}, '', NULL, NULL, false, 0, NULL, 'null',
         NULL, NULL, NULL, '-inf', 'infinity', NULL)`,
      "INSERT INTO v (b) VALUES (5e-324), (1.7976931348623157e308), ('-inf'), (-0.0)",
      "INSERT INTO v (b) SELECT (random() - 0.5) * pow(10, i % 300) FROM range(2000) r(i)",
    )
    await backup()
    const path = await restore()
    const rows = "SELECT COLUMNS(*)::VARCHAR, hash(v) FROM v"
    expect(await run(path, rows)).toEqual(await run(source, rows))
  })

  test("writes rows that refer to rows of the same table after those", async () => {
    await run(
      source,
      "CREATE TABLE node (id INTEGER PRIMARY KEY, up INTEGER REFERENCES node (id))",
      "INSERT INTO node VALUES (3, NULL)",
      "INSERT INTO node VALUES (2, 3)",
      "INSERT INTO node VALUES (1, 2)",
      "INSERT INTO node VALUES (4, NULL)",
    )
    await backup()
    expect(await run(await restore(), "SELECT * FROM node ORDER BY id")).toEqual([[1, 2], [2, 3], [3, null], [4, null]])
  })

  test("refuses values that DuckDB does not read back from text", async () => {
    await run(source, "CREATE TABLE t (id INTEGER, v VARIANT)", "INSERT INTO t VALUES (1, 5::VARIANT)")
    expect(await backup().catch((error) => error)).toEqual({
      kind: "other",
      message: 'Cannot back up the rows of main.t: DuckDB does not read the values of column "v" (VARIANT) back from text',
    })
    expect(readdirSync(dir)).toEqual(["source.duckdb"])
    await backup({ contents: "structure" })
    expect(await run(await restore(), "SELECT * FROM t")).toEqual([])
  })

  test("leaves out a view that no longer works, and says so", async () => {
    await run(source, "CREATE TABLE gone (id INTEGER)", "CREATE VIEW broken AS SELECT * FROM gone", "DROP TABLE gone", "CREATE TABLE t (id INTEGER)")
    expect((await backup()).warnings).toEqual([
      expect.stringMatching(/^The view main\.broken is not in the backup, because it does not work: .*gone does not exist/),
    ])
    expect(await run(await restore(), "SELECT table_name FROM duckdb_tables()")).toEqual([["t"]])
  })

  test("writes only the structure, only the rows, only one schema or only one table", async () => {
    await run(
      source,
      "CREATE SCHEMA s",
      "CREATE SEQUENCE s.ids",
      "CREATE TABLE s.a (id INTEGER DEFAULT nextval('s.ids'))",
      "CREATE TABLE s.b (id INTEGER)",
      "CREATE INDEX a_id ON s.a (id)",
      "CREATE TABLE c (id INTEGER)",
      "INSERT INTO s.a VALUES (1)",
      "INSERT INTO s.b VALUES (2)",
      "INSERT INTO c VALUES (3)",
    )
    const names = "SELECT table_name FROM duckdb_tables() ORDER BY ALL"

    await backup({ contents: "structure" })
    const path = await restore()
    expect(await run(path, STRUCTURE)).toEqual(await run(source, STRUCTURE))
    const rows = "SELECT id FROM s.a UNION ALL SELECT id FROM s.b UNION ALL SELECT id FROM c ORDER BY id"
    expect(await run(path, rows)).toEqual([])
    await backup({ contents: "data" })
    await restore()
    expect(await run(path, rows)).toEqual([[1], [2], [3]])

    await backup({ scope: { schema: "s" } })
    expect(await run(await restore("schema.duckdb"), names)).toEqual([["a"], ["b"]])

    await backup({ scope: { schema: "s", table: "a" } })
    const one = await restore("table.duckdb")
    expect(await run(one, names)).toEqual([["a"]])
    expect(await run(one, "SELECT index_name FROM duckdb_indexes()")).toEqual([["a_id"]])
    expect(await run(one, "SELECT * FROM s.a")).toEqual([[1]])
  })

  test("reports progress and can be cancelled", async () => {
    await run(source, "CREATE TABLE big AS SELECT range AS i FROM range(2000000)")
    const controller = new AbortController()
    const seen: BackupProgress[] = []
    const result = await backup({}, (progress) => {
      seen.push(progress)
      if (progress.rowsWritten) controller.abort()
    }, controller.signal).catch((error) => error)
    expect(result).toEqual({ kind: "cancelled", message: "Backup cancelled" })
    expect(seen[0]).toEqual({ object: "main.big", rowsWritten: 0 })
    expect(seen.at(-1)!.rowsWritten!).toBeLessThan(2000000)
    expect(readdirSync(dir)).toEqual(["source.duckdb"])
  })
})
