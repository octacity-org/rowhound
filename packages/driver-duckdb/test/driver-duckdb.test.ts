import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CellValue, QueryHandle, Session } from "@rowhound/driver-api"
import { duckdbDriver } from "../src/index.ts"

const folders: string[] = []
const sessions: Session[] = []

function temporaryPath(name = "test.duckdb"): string {
  const folder = mkdtempSync(join(tmpdir(), "rowhound-duckdb-"))
  folders.push(folder)
  return join(folder, name)
}

async function newDatabase(): Promise<string> {
  const path = temporaryPath()
  await duckdbDriver.createDatabase!(path)
  return path
}

async function connect(path: string, readOnly = false): Promise<Session> {
  const session = await duckdbDriver.connect({ path }, {}, { readOnly })
  sessions.push(session)
  return session
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => "succeeded",
    (error) => error,
  )

async function all(handle: QueryHandle) {
  const rows: CellValue[][] = []
  for (let batch = await handle.fetch(1000); batch; batch = await handle.fetch(1000)) rows.push(...batch)
  return rows
}

async function cell(session: Session, sql: string) {
  return (await all(session.execute(sql)))[0]?.[0]
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()))
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe("duckdbDriver", () => {
  test("creates a database file that can be written to, and never replaces a file", async () => {
    const path = await newDatabase()
    const session = await connect(path)
    await session.execute("CREATE TABLE t (id INTEGER)").rowsAffected()
    await session.close()

    const before = readFileSync(path)
    expect(await failure(duckdbDriver.createDatabase!(path))).toMatchObject({
      kind: "other",
      message: `A file already exists at ${path}`,
    })
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  test("reports a missing file instead of creating it, and a file of another kind", async () => {
    const path = temporaryPath("typo.duckdb")
    for (const readOnly of [false, true]) {
      expect(await failure(connect(path, readOnly))).toMatchObject({
        kind: "other",
        message: `Database file not found: ${path}`,
      })
    }
    expect(existsSync(path)).toBe(false)

    writeFileSync(path, "something else")
    expect(await failure(connect(path))).toMatchObject({
      message: expect.stringContaining("not a valid DuckDB database file"),
    })
  })

  test("keeps the exact value of every type", async () => {
    const session = await connect(await newDatabase())
    const cases: [string, unknown][] = [
      ["true", { kind: "boolean", value: true }],
      ["170141183460469231731687303715884105727::HUGEINT", { kind: "integer", value: "170141183460469231731687303715884105727" }],
      ["0.1::FLOAT", { kind: "float", value: 0.1 }],
      ["12345678901234567890.123::DECIMAL(30, 3)", { kind: "text", value: "12345678901234567890.123" }],
      ["DATE '2024-01-02'", { kind: "date", value: "2024-01-02" }],
      ["TIME '10:11:12.123456'", { kind: "time", value: "10:11:12.123456" }],
      ["TIMESTAMP '2024-01-02 03:04:05.678901'", { kind: "datetime", value: "2024-01-02 03:04:05.678901" }],
      ["INTERVAL '1 month 2 days'", { kind: "text", value: "1 month 2 days" }],
      ["'\\xAA\\x01'::BLOB", { kind: "bytes", value: new Uint8Array([0xaa, 1]) }],
      ["'550e8400-e29b-41d4-a716-446655440000'::UUID", { kind: "text", value: "550e8400-e29b-41d4-a716-446655440000" }],
      ["'{\"a\": [1, null]}'::JSON", { kind: "json", value: { a: [1, null] } }],
      ["[1, NULL, 9223372036854775807]", { kind: "json", value: [1, null, "9223372036854775807"] }],
      ["{'a': 1, 'b': [DATE '2024-01-02']}", { kind: "json", value: { a: 1, b: ["2024-01-02"] } }],
      ["MAP {'k': 1}", { kind: "json", value: { k: 1 } }],
    ]
    for (const [sql, expected] of cases) {
      expect([sql, await cell(session, `SELECT ${sql}`)]).toEqual([sql, expected])
    }
  })

  test("reports columns, changed rows, and values bound to a statement", async () => {
    const session = await connect(await newDatabase())
    const create = session.execute("CREATE TABLE t (id INTEGER, name TEXT, raw BLOB)")
    expect(await create.columns()).toEqual([])
    expect(await create.fetch(10)).toBeNull()
    expect(await create.rowsAffected()).toBeNull()

    const insert = session.execute("INSERT INTO t VALUES ($1, $2, $3), (2, 'b', NULL)", [
      1,
      "a",
      new Uint8Array([7]),
    ])
    expect(await insert.columns()).toEqual([])
    expect(await insert.rowsAffected()).toBe(2)

    const select = session.execute("SELECT id, id, name, raw FROM t ORDER BY id")
    expect(await select.columns()).toEqual([
      { name: "id", type: "INTEGER" },
      { name: "id", type: "INTEGER" },
      { name: "name", type: "VARCHAR" },
      { name: "raw", type: "BLOB" },
    ])
    expect(await select.fetch(1)).toEqual([
      [
        { kind: "integer", value: 1 },
        { kind: "integer", value: 1 },
        { kind: "text", value: "a" },
        { kind: "bytes", value: new Uint8Array([7]) },
      ],
    ])
    expect(await select.fetch(5)).toHaveLength(1)
    expect(await select.fetch(5)).toBeNull()
    expect(await all(session.execute("SELECT 1 WHERE false"))).toEqual([])
  })

  test("places errors in the statement", async () => {
    const session = await connect(await newDatabase())
    const at = async (sql: string) => failure(session.execute(sql).columns())
    expect(await at("SELECT 'é😀' form t")).toEqual({
      kind: "syntax",
      message: 'Parser Error: syntax error at or near "t"',
      position: [..."SELECT 'é😀' form "].length + 1,
    })
    expect(await at("SELECT a\nFROM missing")).toMatchObject({
      kind: "other",
      message: expect.stringContaining("Table with name missing does not exist"),
      position: 15,
    })
  })

  test("a new statement ends the unfinished result of the one before", async () => {
    const session = await connect(await newDatabase())
    const first = session.execute("SELECT * FROM range(100000)")
    expect(await first.fetch(10)).toHaveLength(10)
    expect(await cell(session, "SELECT 1")).toEqual({ kind: "integer", value: 1 })
    expect(await failure(first.fetch(10))).toMatchObject({ kind: "cancelled" })
  })

  test("follows transactions, also after an error", async () => {
    const session = await connect(await newDatabase())
    const state = () => session.transaction!()
    const run = (sql: string) => session.execute(sql).rowsAffected()
    await run("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    expect(await state()).toBe("idle")
    await run("/* start */ BEGIN")
    expect(await state()).toBe("open")
    await session.execute("SELECT * FROM range(100000)").fetch(10)
    expect(await state()).toBe("open")
    await failure(run("SELECT nothing"))
    expect(await state()).toBe("failed")
    await run("ROLLBACK")
    expect(await state()).toBe("idle")
    await failure(run("SELECT nothing"))
    expect(await state()).toBe("idle")
  })

  test("cancels a statement before, during and between its batches", async () => {
    const session = await connect(await newDatabase())
    const slow = "SELECT count(*) FROM range(10000000) a, range(100000) b"

    const waiting = session.execute(slow)
    await session.cancel!(waiting)
    expect(await failure(waiting.fetch(1))).toMatchObject({ kind: "cancelled" })

    const running = session.execute(slow)
    const result = failure(running.fetch(1))
    await session.cancel!(running)
    expect(await result).toMatchObject({ kind: "cancelled" })

    const partly = session.execute("SELECT * FROM range(100000)")
    await partly.fetch(1)
    await session.cancel!(partly)
    expect(await failure(partly.fetch(1))).toMatchObject({ kind: "cancelled" })
    expect(await cell(session, "SELECT 1")).toEqual({ kind: "integer", value: 1 })
  })

  test("closes while a statement runs, and then lets go of the file", async () => {
    const path = await newDatabase()
    const session = await connect(path)
    const running = failure(
      session.execute("SELECT count(*) FROM range(10000000) a, range(100000) b").fetch(1),
    )
    await Bun.sleep(25)
    await session.close()
    expect(await running).toMatchObject({ kind: "cancelled" })

    // Another way of opening the file fails while anything still has it open.
    const readOnly = await connect(path, true)
    expect(await failure(readOnly.execute("CREATE TABLE t (id INTEGER)").rowsAffected())).toMatchObject({
      message: expect.stringContaining("read-only mode"),
    })
  })

  test("sessions share one open file, whichever mode they ask for", async () => {
    const path = await newDatabase()
    const writer = await connect(path)
    const other = await connect(path)
    await writer.execute("CREATE TABLE t AS SELECT 1 AS id").rowsAffected()
    expect(await cell(other, "SELECT id FROM t")).toEqual({ kind: "integer", value: 1 })

    // The schema browser's session. It has no protection of its own, so it runs no statements.
    const reader = await connect(path, true)
    expect(await reader.introspect.objects("main")).toHaveLength(1)
    expect(() => reader.execute("DELETE FROM t")).toThrow(
      expect.objectContaining({
        kind: "busy",
        message: expect.stringContaining("open for writing in another connection"),
      }),
    )
    expect(await cell(writer, "SELECT count(*) FROM t")).toEqual({ kind: "integer", value: 1 })
  })

  test("refuses to write to a file that another connection has open read-only", async () => {
    const path = await newDatabase()
    await connect(path, true)
    expect(await failure(connect(path))).toMatchObject({
      kind: "busy",
      message: expect.stringContaining("open read-only in another connection"),
    })
  })

  test("introspects schemas, tables, views, columns, indexes and constraints", async () => {
    const session = await connect(await newDatabase())
    for (const sql of [
      "CREATE SCHEMA sales",
      "CREATE TABLE authors (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE)",
      `CREATE TABLE books (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES authors(id),
        title TEXT NOT NULL DEFAULT 'Untitled', CHECK (id > 0))`,
      "CREATE INDEX books_title ON books (title, (lower(title)))",
      "CREATE VIEW titles AS SELECT title FROM books",
      "CREATE TABLE sales.books (id INTEGER, sold INTEGER)",
    ]) {
      await session.execute(sql).rowsAffected()
    }
    const { introspect } = session
    expect(await introspect.schemas()).toEqual(["main", "sales"])
    expect(await introspect.objects("main")).toEqual([
      { schema: "main", name: "authors", kind: "table" },
      { schema: "main", name: "books", kind: "table" },
      { schema: "main", name: "titles", kind: "view" },
    ])

    const books = await introspect.describe("main", "books")
    expect(books.columns).toEqual([
      { name: "id", type: "INTEGER", nullable: false, defaultValue: null, primaryKey: true },
      { name: "author_id", type: "INTEGER", nullable: true, defaultValue: null, primaryKey: false },
      { name: "title", type: "VARCHAR", nullable: false, defaultValue: "'Untitled'", primaryKey: false },
    ])
    expect(books.indexes).toEqual([
      { name: "books_title", columns: ["title", expect.stringContaining("lower(title)")], unique: false },
    ])
    expect(books.constraints.map(({ kind, columns }) => [kind, columns])).toEqual([
      ["primary-key", ["id"]],
      ["foreign-key", ["author_id"]],
      ["check", ["id"]],
    ])
    expect(books.constraints[1]).toMatchObject({ referencedTable: "authors", referencedColumns: ["id"] })
    expect((await introspect.describe("main", "titles")).columns.map(({ name }) => name)).toEqual(["title"])
    expect((await introspect.describe("sales", "books")).columns).toHaveLength(2)
  })

  test("checks a statement's syntax without running it", async () => {
    const session = await connect(await newDatabase())
    const check = (sql: string) => session.extras!.syntaxError!.run(sql)
    expect(await check("FROM missing SELECT * EXCLUDE (a) QUALIFY row_number() OVER () = 1")).toBeNull()
    expect(await check("SELECT a FROM t WHERE")).toMatchObject({ kind: "syntax", position: 17 })
  })
})
