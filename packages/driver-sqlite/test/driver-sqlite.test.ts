import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DriverConnection } from "@rowhound/driver-api"
import { sqliteDriver } from "../src/index.ts"

const tempDirs: string[] = []

function makeTempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-sqlite-"))
  tempDirs.push(dir)
  return join(dir, name)
}

/** An empty file, which SQLite opens as an empty database. */
function makeTempDbPath(): string {
  const dbPath = makeTempPath("test.sqlite")
  writeFileSync(dbPath, "")
  return dbPath
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((r) => setTimeout(r, 30))
      }
    }
  }
})

describe("sqliteDriver", () => {
  test("exposes dialect with SQLite base and bracket/backtick/double-quote identifier quotes", () => {
    expect(sqliteDriver.id).toBe("sqlite")
    expect(sqliteDriver.dialect.base).toBe("sqlite")
    expect(sqliteDriver.dialect.identifierQuotes).toBe('`"[')
    expect(sqliteDriver.dialect.quoteIdentifier('my "col"')).toBe('"my ""col"""')
  })

  test("creates a database file that can be written to, and never replaces a file", async () => {
    const dbPath = makeTempPath("new.sqlite")
    await sqliteDriver.createDatabase!(dbPath)

    const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })
    await session.execute("CREATE TABLE t (id INTEGER)").rowsAffected()
    await session.close()

    const before = readFileSync(dbPath)
    expect(await sqliteDriver.createDatabase!(dbPath).catch((error) => error)).toMatchObject({
      kind: "other",
      message: `A file already exists at ${dbPath}`,
    })
    expect(readFileSync(dbPath).equals(before)).toBe(true)
  })

  test("reports a missing file instead of creating it", async () => {
    const dbPath = makeTempPath("typo.sqlite")
    for (const readOnly of [false, true]) {
      expect(await sqliteDriver.connect({ path: dbPath }, {}, { readOnly }).catch((error) => error)).toMatchObject({
        kind: "other",
        message: `Database file not found: ${dbPath}`,
      })
    }
    expect(existsSync(dbPath)).toBe(false)
  })

  test("streams rows in batches, encodes types, and reports rowsAffected for writes", async () => {
    const dbPath = makeTempDbPath()
    const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })

    const create = session.execute(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB, note TEXT)",
    )
    expect(await create.columns()).toEqual([])
    expect(await create.fetch(10)).toBeNull()

    const insert = session.execute(
      "INSERT INTO items (name, score, raw, note) VALUES (?, ?, ?, ?), (?, ?, ?, ?)",
      ["alpha", 1.5, new Uint8Array([9, 8]), null, "beta", 2.5, new Uint8Array([7]), "ok"],
    )
    expect(await insert.rowsAffected()).toBe(2)

    const select = session.execute("SELECT id, name, score, raw, note FROM items ORDER BY id")
    const cols = await select.columns()
    expect(cols.map((c) => c.name)).toEqual(["id", "name", "score", "raw", "note"])

    const batch1 = await select.fetch(1)
    expect(batch1).toEqual([
      [
        { kind: "integer", value: 1 },
        { kind: "text", value: "alpha" },
        { kind: "float", value: 1.5 },
        { kind: "bytes", value: new Uint8Array([9, 8]) },
        { kind: "null" },
      ],
    ])
    const batch2 = await select.fetch(10)
    expect(batch2).toHaveLength(1)
    expect(batch2?.[0]?.[1]).toEqual({ kind: "text", value: "beta" })
    expect(await select.fetch(10)).toBeNull()

    await session.close()
  })

  test("introspects schemas, tables, views, columns, indexes, and foreign keys", async () => {
    const dbPath = makeTempDbPath()
    const seed = new Database(dbPath)
    seed.run(`
      CREATE TABLE authors (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE
      );
      CREATE TABLE books (
        id INTEGER PRIMARY KEY,
        author_id INTEGER NOT NULL REFERENCES authors(id),
        title TEXT NOT NULL DEFAULT 'Untitled'
      );
      CREATE INDEX idx_books_title ON books(title);
      CREATE VIEW book_titles AS SELECT id, title FROM books;
    `)
    seed.close()

    const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: true })

    expect(await session.introspect.schemas()).toEqual(["main"])

    const objects = await session.introspect.objects("main")
    expect(objects).toEqual([
      { schema: "main", name: "authors", kind: "table" },
      { schema: "main", name: "book_titles", kind: "view" },
      { schema: "main", name: "books", kind: "table" },
    ])

    const books = await session.introspect.describe("main", "books")
    expect(books.columns).toEqual([
      { name: "id", type: "INTEGER", nullable: true, defaultValue: null, primaryKey: true },
      { name: "author_id", type: "INTEGER", nullable: false, defaultValue: null, primaryKey: false },
      { name: "title", type: "TEXT", nullable: false, defaultValue: "'Untitled'", primaryKey: false },
    ])
    expect(books.indexes).toContainEqual({
      name: "idx_books_title",
      columns: ["title"],
      unique: false,
    })
    expect(books.constraints).toContainEqual({
      name: "pk_books",
      kind: "primary-key",
      columns: ["id"],
    })
    expect(books.constraints).toContainEqual({
      name: "fk_books_0",
      kind: "foreign-key",
      columns: ["author_id"],
      referencedTable: "authors",
      referencedColumns: ["id"],
    })

    await session.close()
  })

  test("respects read-only mode, sets busy timeout, preserves journal mode, and reports transaction state", async () => {
    const dbPath = makeTempDbPath()
    const seed = new Database(dbPath)
    seed.run("PRAGMA journal_mode = DELETE")
    seed.run("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    const beforeJournal = seed.query("PRAGMA journal_mode").get() as { journal_mode: string }
    seed.close()

    // Read-only session rejects writes
    const ro = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: true })
    await expect(ro.execute("INSERT INTO t VALUES (1)").rowsAffected()).rejects.toMatchObject({
      kind: "other",
    })
    await ro.close()

    // Read-write session keeps journal mode unchanged, sets busy_timeout, tracks transactions
    const rw = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })
    const jmQuery = rw.execute("PRAGMA journal_mode")
    const jmRows = await jmQuery.fetch(1)
    expect(jmRows?.[0]?.[0]).toEqual({ kind: "text", value: beforeJournal.journal_mode })

    const btQuery = rw.execute("PRAGMA busy_timeout")
    const btRows = await btQuery.fetch(1)
    const timeoutVal = btRows?.[0]?.[0]
    expect(timeoutVal?.kind).toBe("integer")
    expect(Number((timeoutVal as { kind: "integer"; value: number }).value)).toBeGreaterThan(0)

    expect(await rw.transaction?.()).toBe("idle")
    await rw.execute("BEGIN").rowsAffected()
    expect(await rw.transaction?.()).toBe("open")
    await rw.execute("ROLLBACK").rowsAffected()
    expect(await rw.transaction?.()).toBe("idle")

    await rw.close()
  })

  test("reports busy error when another session holds a write lock past busy timeout", async () => {
    const dbPath = makeTempDbPath()
    const seed = new Database(dbPath)
    seed.run("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    seed.close()

    const s1 = await sqliteDriver.connect(
      { path: dbPath, busyTimeout: "50" },
      {},
      { readOnly: false },
    )
    const s2 = await sqliteDriver.connect(
      { path: dbPath, busyTimeout: "50" },
      {},
      { readOnly: false },
    )

    await s1.execute("BEGIN IMMEDIATE").rowsAffected()
    await s1.execute("INSERT INTO t VALUES (1)").rowsAffected()

    await expect(s2.execute("INSERT INTO t VALUES (2)").rowsAffected()).rejects.toMatchObject({
      kind: "busy",
    })

    await s1.execute("ROLLBACK").rowsAffected()
    await s1.close()
    await s2.close()
  })

  test("starting a query closes the session's unfinished result, which releases its lock", async () => {
    const dbPath = makeTempDbPath()
    const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })
    await session.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)").rowsAffected()
    await session.execute("INSERT INTO t VALUES (1), (2), (3)").rowsAffected()

    const unfinished = session.execute("SELECT id FROM t")
    expect((await unfinished.fetch(1))?.length).toBe(1)
    await session.execute("DROP TABLE t").rowsAffected()

    await expect(unfinished.fetch(1)).rejects.toMatchObject({ kind: "cancelled" })
    expect(await unfinished.columns()).toEqual([{ name: "id", type: "INTEGER" }])

    // A result read to its end stays ended.
    const finished = session.execute("SELECT 1 AS one")
    expect((await finished.fetch(10))?.length).toBe(1)
    await session.execute("SELECT 2 AS two").fetch(10)
    expect(await finished.fetch(10)).toBeNull()

    await session.close()
  })

  describe("a resumable result", () => {
    const sql = "SELECT id FROM t ORDER BY id DESC"
    const ids = (rows: unknown) => (rows as { value: number }[][] | null)?.map(([id]) => id!.value)

    async function open() {
      const dbPath = makeTempDbPath()
      const other = new Database(dbPath)
      other.run("PRAGMA busy_timeout = 2000")
      other.run("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)")
      other.run("INSERT INTO t (id) VALUES (10), (20), (30), (40), (50)")
      const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })
      const close = async () => {
        await session.close()
        other.close()
      }
      return { session, other, close }
    }

    test("does not keep others from writing, and goes on after its last row", async () => {
      const { session, other, close } = await open()
      const result = session.execute(sql, undefined, { resumable: true })
      expect(ids(await result.fetch(2))).toEqual([50, 40])
      await Bun.sleep(700)
      // New rows above and a deleted one below the last row read.
      other.run("PRAGMA busy_timeout = 0")
      other.run("INSERT INTO t (id) VALUES (60), (70)")
      other.run("DELETE FROM t WHERE id = 20")
      expect(ids(await result.fetch(1))).toEqual([30])
      expect(ids(await result.fetch(5))).toEqual([10])
      expect(await result.fetch(5)).toBeNull()
      await close()
    })

    test("says so when its last row is gone", async () => {
      const { session, other, close } = await open()
      const result = session.execute(sql, undefined, { resumable: true })
      await result.fetch(2)
      await Bun.sleep(700)
      other.run("DELETE FROM t WHERE id = 40")
      const error = await result.fetch(2).catch((error) => error)
      expect(error.message).toBe("These rows have changed. Run the query again to see the rest.")
      await close()
    })

    test("goes on where it was among equal rows", async () => {
      const { session, close } = await open()
      const result = session.execute("SELECT 1 AS one FROM t", undefined, { resumable: true })
      expect((await result.fetch(3))?.length).toBe(3)
      await Bun.sleep(700)
      expect((await result.fetch(9))?.length).toBe(2)
      await close()
    })
  })

  test("runs end-to-end through DriverConnection in a real Bun Worker", async () => {
    const dbPath = makeTempDbPath()
    const workerUrl = new URL("../src/worker.ts", import.meta.url).href

    const connection = new DriverConnection({
      createWorker: () => new Worker(workerUrl),
      config: { path: dbPath },
      secrets: {},
    })

    const session = await connection.openSession()
    await (await session.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)")).rowsAffected()
    const ins = await session.execute("INSERT INTO notes (body) VALUES (?), (?)", ["one", "two"])
    expect(await ins.rowsAffected()).toBe(2)

    // Starting the same SQL again gives a new cursor and closes the unfinished one
    const selA = await session.execute("SELECT id, body FROM notes ORDER BY id")
    const selB = await session.execute("SELECT id, body FROM notes ORDER BY id")
    expect(await selA.fetch(1)).toEqual([[{ kind: "integer", value: 1 }, { kind: "text", value: "one" }]])
    expect(await selB.fetch(1)).toEqual([[{ kind: "integer", value: 1 }, { kind: "text", value: "one" }]])
    // Not `expect().rejects`, which hangs in Bun 1.4.5 while waiting for a real Worker
    const closed = await selA.fetch(10).catch((error) => error)
    expect(closed).toMatchObject({ kind: "cancelled" })
    expect(await selB.fetch(10)).toEqual([[{ kind: "integer", value: 2 }, { kind: "text", value: "two" }]])

    const meta = await connection.metadata()
    const objs = await meta.introspect.objects("main")
    expect(objs).toEqual([{ schema: "main", name: "notes", kind: "table" }])

    await connection.close()
  })

  test("preserves 64-bit unsafe integers as strings, handles duplicate column names, and cleans up abandoned queries on close", async () => {
    const dbPath = makeTempDbPath()
    const session = await sqliteDriver.connect({ path: dbPath }, {}, { readOnly: false })

    // 64-bit integer outside JS safe range
    const big = session.execute("SELECT 9223372036854775807 AS big, -9223372036854775808 AS small")
    expect(await big.fetch(1)).toEqual([
      [
        { kind: "integer", value: "9223372036854775807" },
        { kind: "integer", value: "-9223372036854775808" },
      ],
    ])

    // Duplicate column names (e.g. from JOINs) preserve distinct values
    const dup = session.execute("SELECT 1 AS id, 2 AS id")
    expect(await dup.columns()).toEqual([
      { name: "id", type: "" },
      { name: "id", type: "" },
    ])
    expect(await dup.fetch(1)).toEqual([
      [
        { kind: "integer", value: 1 },
        { kind: "integer", value: 2 },
      ],
    ])

    // Unexhausted query handle does not prevent clean session.close()
    await session.execute("CREATE TABLE nums (n INTEGER)").rowsAffected()
    await session.execute("INSERT INTO nums VALUES (1), (2), (3)").rowsAffected()
    const partial = session.execute("SELECT n FROM nums")
    expect(await partial.fetch(1)).toHaveLength(1)
    await session.close()
  })
})
