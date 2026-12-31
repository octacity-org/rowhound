import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DriverConnection,
  type ImportOptions,
  type ImportProgress,
  type WorkerLike,
} from "@rowhound/driver-api"

const workerUrl = new URL("../src/worker.ts", import.meta.url).href

let dir: string
let database: string
let sourcePath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-import-sqlite-"))
  database = join(dir, "db.sqlite")
  sourcePath = join(dir, "script.sql")
  new Database(database).close()
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function connect(path = database, readOnly = false) {
  return new DriverConnection({
    createWorker: () => new Worker(workerUrl) as unknown as WorkerLike,
    config: { path },
    secrets: {},
    readOnly,
  })
}

async function runImport(
  script: string | Uint8Array,
  options: Partial<ImportOptions> = {},
  control: { signal?: AbortSignal; onProgress?: (progress: ImportProgress) => void } = {},
  readOnly = false,
) {
  writeFileSync(sourcePath, script)
  const connection = connect(database, readOnly)
  try {
    return await connection.import({ sourcePath, onError: "undo", ...options }, control)
  } finally {
    await connection.close()
  }
}

function all(sql: string) {
  const db = new Database(database)
  try {
    return db.query(sql).values().flat()
  } finally {
    db.close()
  }
}

const tables = () => all("SELECT name FROM sqlite_schema WHERE type = 'table'")

describe("SQL import", () => {
  test("restores a backup", async () => {
    const source = new Database(join(dir, "source.sqlite"))
    source.run("CREATE TABLE child (id INTEGER PRIMARY KEY, parent REFERENCES parent (id), note)")
    source.run("CREATE TABLE parent (id INTEGER PRIMARY KEY)")
    source.run("CREATE TRIGGER tr AFTER INSERT ON parent BEGIN INSERT INTO child (parent) VALUES (new.id); END")
    source.run("INSERT INTO parent VALUES (1), (2)")
    source.run("UPDATE child SET note = 'it''s; \n--' WHERE id = 1")
    source.close()
    const from = connect(join(dir, "source.sqlite"))
    await from.backup({ destinationPath: sourcePath, contents: "all" })
    await from.close()

    const script = await Bun.file(sourcePath).text()
    const { warnings } = await runImport(script)
    expect(warnings).toEqual([])
    expect(all("SELECT * FROM child")).toEqual([1, 1, "it's; \n--", 2, 2, null])
    expect(all("SELECT name FROM sqlite_schema ORDER BY name")).toEqual(["child", "parent", "tr"])
  })

  test("undoes everything when a statement fails, also after the file's own COMMIT", async () => {
    expect(
      runImport("BEGIN;\nCREATE TABLE a (x UNIQUE);\nINSERT INTO a VALUES (1);\nCOMMIT;\n\nINSERT INTO a\n VALUES (1);"),
    ).rejects.toEqual({
      kind: "other",
      message: "Line 6: UNIQUE constraint failed: a.x. Nothing was imported.",
    })
    expect(tables()).toEqual([])
  })

  test("keeps what ran before the error when asked to", async () => {
    await expect(
      runImport("CREATE TABLE a (x);\nINSERT INTO a VALUES (1);\nnonsense;\nCREATE TABLE b (x);", { onError: "keep" }),
    ).rejects.toEqual({
      kind: "syntax",
      message: 'Line 3: near "nonsense": syntax error. The 2 statements before it were kept.',
    })
    expect(all("SELECT x FROM a")).toEqual([1])
    await expect(
      runImport("INSERT INTO a VALUES (2);\nBEGIN;\nINSERT INTO a VALUES (3);\nnonsense;", { onError: "keep" }),
    ).rejects.toMatchObject({
      message:
        'Line 4: near "nonsense": syntax error. The transaction that the file had open was undone. What ran before that was kept.',
    })
    expect(all("SELECT x FROM a")).toEqual([1, 2])
    expect(tables()).toEqual(["a"])
  })

  test("runs statements that cannot be undone only when nothing has to be", async () => {
    await expect(runImport("CREATE TABLE a (x);VACUUM;")).rejects.toMatchObject({
      message: expect.stringContaining("Nothing was imported."),
    })
    await expect(runImport("CREATE TABLE a (x);ROLLBACK;")).rejects.toMatchObject({
      message: expect.stringContaining("The file has a ROLLBACK of its own"),
    })
    expect(tables()).toEqual([])
    expect(await runImport("CREATE TABLE a (x);VACUUM;", { onError: "keep" })).toEqual({ statements: 2, warnings: [] })
    expect(await runImport("BEGIN; CREATE TABLE b (x);", { onError: "keep" })).toEqual({
      statements: 2,
      warnings: ["The file ends inside a transaction, so the changes of that transaction were undone."],
    })
    expect(tables()).toEqual(["a"])
  })

  test("refuses files that are not UTF-8 text, and read-only connections", async () => {
    await expect(runImport(new Uint8Array([0xff, 0xfe, 0x41, 0]))).rejects.toMatchObject({
      message: "The file is not UTF-8 text, so Rowhound cannot read it as SQL. Nothing was imported.",
    })
    await expect(runImport("CREATE TABLE a (x)", {}, {}, true)).rejects.toMatchObject({
      message: "This connection is read-only.",
    })
    expect(tables()).toEqual([])
  })

  test("reports progress and stops when cancelled", async () => {
    const script = `CREATE TABLE a (x);\n${"INSERT INTO a VALUES ('é');\n".repeat(400_000)}`
    const controller = new AbortController()
    const seen: ImportProgress[] = []
    await expect(
      runImport(script, {}, {
        signal: controller.signal,
        onProgress(progress) {
          seen.push(progress)
          if (progress.statements > 0) controller.abort()
        },
      }),
    ).rejects.toEqual({ kind: "cancelled", message: "Import stopped. Nothing was imported." })
    const last = seen.at(-1)!
    expect(last.totalBytes).toBe(Buffer.byteLength(script))
    expect(last.bytesRead).toBeGreaterThan(0)
    expect(last.statements).toBeLessThan(400_001)
    expect(tables()).toEqual([])
  })
})
