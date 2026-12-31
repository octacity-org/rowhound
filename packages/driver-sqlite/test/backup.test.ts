import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DriverConnection,
  type BackupOptions,
  type BackupProgress,
  type WorkerLike,
} from "@rowhound/driver-api"

const workerUrl = new URL("../src/worker.ts", import.meta.url).href

let dir: string
let source: string
let destination: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-backup-sqlite-"))
  source = join(dir, "source.sqlite")
  destination = join(dir, "backup.sql")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function setup(...statements: string[]) {
  const db = new Database(source)
  for (const sql of statements) db.run(sql)
  db.close()
}

async function backup(
  options: Partial<BackupOptions> = {},
  control: { signal?: AbortSignal; onProgress?: (progress: BackupProgress) => void } = {},
) {
  const connection = new DriverConnection({
    createWorker: () => new Worker(workerUrl) as unknown as WorkerLike,
    config: { path: source },
    secrets: {},
  })
  try {
    return await connection.backup({ destinationPath: destination, contents: "all", ...options }, control)
  } finally {
    await connection.close()
  }
}

/** Runs the backup in a new database. */
function restore(into = join(dir, "restored.sqlite")) {
  const db = new Database(into)
  db.exec(readFileSync(destination, "utf8"))
  db.close()
  return new Database(into, { safeIntegers: true })
}

function schemaOf(db: Database) {
  return db.query("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all()
}

describe("SQLite backup", () => {
  test("restores every kind of object, and rows without firing triggers", async () => {
    setup(
      "PRAGMA user_version = 7",
      "PRAGMA application_id = 99",
      // The child comes first, so its rows refer to a table that does not exist yet.
      "CREATE TABLE child (id INTEGER PRIMARY KEY AUTOINCREMENT, parent REFERENCES parent(id))",
      "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
      `CREATE TABLE "odd ""name""" ("a b" TEXT, "select" INTEGER) STRICT`,
      "CREATE TABLE pairs (a, b, PRIMARY KEY (a, b)) WITHOUT ROWID",
      "CREATE TABLE made (a INTEGER, twice AS (a * 2) STORED, b TEXT, thrice AS (a * 3))",
      "CREATE TABLE log (message TEXT)",
      "CREATE UNIQUE INDEX parent_name ON parent (lower(name)) WHERE id > 0",
      "CREATE VIEW names AS SELECT name FROM parent -- a comment",
      "CREATE TRIGGER added AFTER INSERT ON parent BEGIN INSERT INTO log VALUES ('added; ' || new.name); END",
      "CREATE TRIGGER into_view INSTEAD OF INSERT ON names BEGIN INSERT INTO parent (name) VALUES (new.name); END",
      "INSERT INTO parent VALUES (1, 'one'), (2, 'it''s two')",
      "INSERT INTO child VALUES (10, 1), (20, 2)",
      "DELETE FROM child WHERE id = 20",
      `INSERT INTO "odd ""name""" VALUES ('x', 1)`,
      "INSERT INTO pairs VALUES (1, 2)",
      "INSERT INTO made (a, b) VALUES (4, 'b')",
    )
    expect(await backup()).toEqual({ warnings: [] })

    const before = new Database(source, { safeIntegers: true })
    const after = restore()
    expect(schemaOf(after)).toEqual(schemaOf(before))
    for (const table of ["child", "parent", '"odd ""name"""', "pairs", "made", "log", "sqlite_sequence"]) {
      expect(after.query(`SELECT * FROM ${table}`).values()).toEqual(
        before.query(`SELECT * FROM ${table}`).values(),
      )
    }
    expect(after.query("PRAGMA user_version").values()).toEqual([[7n]])
    expect(after.query("PRAGMA application_id").values()).toEqual([[99n]])
    before.close()
    after.close()
  })

  test("keeps every value and its type exactly", async () => {
    setup(
      "CREATE TABLE v (id INTEGER PRIMARY KEY, x)",
      `INSERT INTO v (x) VALUES (NULL), (9223372036854775807), (-9223372036854775808), (1), (1.0),
         (0.1 + 0.2), (9e999), (-9e999), (''), ('it''s'),
         ('two' || char(10) || 'lines'), ('nul' || char(0) || 'after'), ('Ünï 🐕'), (x''), (x'00ff27'),
         (CAST(x'61ff62' AS TEXT))`,
    )
    const random = new Database(source)
    const insert = random.prepare("INSERT INTO v (x) VALUES (?)")
    // SQLite 3.43, which macOS has, rounds the last digit of numbers with a large exponent.
    for (let i = 0; i < 500; i++) insert.run((Math.random() - 0.5) * 10 ** ((i % 30) - 15))
    insert.finalize()
    random.close()
    await backup()

    // As bytes, since text that is not valid UTF-8 does not survive a JavaScript string.
    const target = join(dir, "restored.sqlite")
    const shell = Bun.spawnSync(["sqlite3", target], { stdin: Bun.file(destination) })
    expect(shell.stderr.toString()).toBe("")
    const read = (path: string) => {
      const db = new Database(path)
      const rows = db.query("SELECT id, typeof(x), CASE typeof(x) WHEN 'real' THEN x ELSE hex(x) END FROM v").values()
      db.close()
      return rows
    }
    expect(read(target)).toEqual(read(source))
  })

  test("restores a UTF-16 database with its encoding", async () => {
    setup(
      "PRAGMA encoding = 'UTF-16le'",
      "CREATE TABLE t (x)",
      "INSERT INTO t VALUES ('Ünï 🐕'), ('a' || char(0) || 'b')",
    )
    await backup()
    const db = restore()
    expect(db.query("PRAGMA encoding").values()).toEqual([["UTF-16le"]])
    expect(db.query("SELECT hex(CAST(x AS BLOB)) FROM t").values()).toEqual(
      new Database(source).query("SELECT hex(CAST(x AS BLOB)) FROM t").values(),
    )
    db.close()
  })

  test("restores virtual tables with their content", async () => {
    setup(
      "CREATE TABLE posts (id INTEGER PRIMARY KEY, body TEXT)",
      "INSERT INTO posts VALUES (5, 'a cat sleeps')",
      "CREATE VIRTUAL TABLE docs USING fts5(title, body)",
      "INSERT INTO docs (rowid, title, body) VALUES (3, 'Dogs', 'a hound runs')",
      "CREATE VIRTUAL TABLE posts_index USING fts5(body, content='posts', content_rowid='id')",
      "INSERT INTO posts_index (posts_index) VALUES ('rebuild')",
      "CREATE VIRTUAL TABLE boxes USING rtree(id, x1, x2)",
      "INSERT INTO boxes VALUES (1, 0.1, 2.5)",
    )
    expect(await backup()).toEqual({ warnings: [] })
    const db = restore()
    expect(db.query("SELECT rowid, title FROM docs WHERE docs MATCH 'hound'").values()).toEqual([[3n, "Dogs"]])
    expect(db.query("SELECT rowid FROM posts_index WHERE posts_index MATCH 'cat'").values()).toEqual([[5n]])
    expect(db.query("SELECT * FROM boxes").values()).toEqual(new Database(source, { safeIntegers: true }).query("SELECT * FROM boxes").values())
    expect(schemaOf(db).length).toBe(schemaOf(new Database(source)).length)
    db.close()
  })

  test("says so when a virtual table's content cannot be read", async () => {
    setup(
      "CREATE VIRTUAL TABLE bare USING fts5(body, content='')",
      "INSERT INTO bare (rowid, body) VALUES (1, 'lost')",
    )
    expect((await backup()).warnings).toEqual([expect.stringContaining("The content of bare is not in the backup")])
    restore().close()
  })

  test("writes a table with more columns than one SQL expression can join", async () => {
    const names = Array.from({ length: 1500 }, (_, i) => `c${i}`)
    setup(`CREATE TABLE wide (${names.join(", ")})`, `INSERT INTO wide VALUES (${names.map((_, i) => i).join(", ")})`)
    await backup()
    const db = restore()
    expect(db.query("SELECT * FROM wide").values()[0]!.map(Number)).toEqual(names.map((_, i) => i))
    db.close()
  })

  test("writes only the structure, only the rows, or only one table", async () => {
    setup(
      "CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT)",
      "CREATE TABLE b (id INTEGER)",
      "CREATE INDEX a_id ON a (id)",
      "CREATE INDEX b_id ON b (id)",
      "INSERT INTO a VALUES (1)",
      "INSERT INTO b VALUES (2)",
    )
    await backup({ contents: "structure" })
    const target = join(dir, "restored.sqlite")
    let db = restore(target)
    expect(schemaOf(db)).toEqual(schemaOf(new Database(source)))
    expect(db.query("SELECT * FROM a UNION ALL SELECT * FROM b").values()).toEqual([])
    db.close()

    await backup({ contents: "data" })
    db = restore(target)
    expect(db.query("SELECT * FROM a UNION ALL SELECT * FROM b").values()).toEqual([[1n], [2n]])
    db.close()

    await backup({ scope: { schema: "main", table: "a" } })
    db = restore(join(dir, "one.sqlite"))
    expect(db.query("SELECT name FROM sqlite_schema ORDER BY name").values()).toEqual([
      ["a"],
      ["a_id"],
      ["sqlite_sequence"],
    ])
    expect(db.query("SELECT * FROM a").values()).toEqual([[1n]])
    db.close()
  })

  test("reports progress, and cancelling leaves the old file as it was", async () => {
    setup(
      "CREATE TABLE big (x)",
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300000) INSERT INTO big SELECT i FROM n",
    )
    writeFileSync(destination, "old")
    const controller = new AbortController()
    const seen: BackupProgress[] = []
    const result = await backup(
      {},
      {
        signal: controller.signal,
        onProgress(progress) {
          seen.push(progress)
          controller.abort()
        },
      },
    ).catch((error) => error)
    expect(result).toEqual({ kind: "cancelled", message: "Backup cancelled" })
    expect(seen[0]!.object).toBe("big")
    expect(seen.at(-1)!.rowsWritten ?? 0).toBeLessThan(300000)
    expect(readFileSync(destination, "utf8")).toBe("old")
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("reports a folder that does not exist", async () => {
    setup("CREATE TABLE t (x)")
    const result = await backup({ destinationPath: join(dir, "missing", "b.sql") }).catch((error) => error)
    expect(result.kind).toBe("other")
    expect(result.message).toContain("ENOENT")
    expect(existsSync(join(dir, "missing"))).toBe(false)
  })
})
