import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ImportOptions, ImportProgress, Session } from "@rowhound/driver-api"
import { duckdbDriver } from "../src/index.ts"

let dir: string
let sourcePath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-import-duckdb-"))
  sourcePath = join(dir, "script.sql")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function use<T>(name: string, work: (session: Session) => Promise<T>) {
  const path = join(dir, name)
  if (!(await Bun.file(path).exists())) await duckdbDriver.createDatabase!(path)
  const session = await duckdbDriver.connect({ path }, {}, { readOnly: false })
  try {
    return await work(session)
  } finally {
    await session.close()
  }
}

const values = (name: string, sql: string) =>
  use(name, async (session) =>
    ((await session.execute(sql).fetch(1000)) ?? []).map((row) => row.map((cell) => (cell as { value?: unknown }).value)),
  )

const runImport = (
  script: string,
  options: Partial<ImportOptions> = {},
  onProgress: (progress: ImportProgress) => void = () => {},
  signal = new AbortController().signal,
) => {
  writeFileSync(sourcePath, script)
  return use("target.duckdb", (session) =>
    session.import!({ sourcePath, onError: "undo", ...options }, { onProgress, signal }),
  )
}

test("restores a backup, in one transaction or not", async () => {
  const { signal } = new AbortController()
  await use("source.duckdb", async (session) => {
    for (const sql of [
      "CREATE SCHEMA s; CREATE SEQUENCE s.ids; CREATE TYPE s.mood AS ENUM ('a;b', 'c')",
      "CREATE TABLE s.parent (id INTEGER PRIMARY KEY DEFAULT nextval('s.ids'), mood s.mood, list INTEGER[])",
      "CREATE TABLE child (parent INTEGER REFERENCES s.parent (id), note VARCHAR)".replace("child", "s.child"),
      "CREATE INDEX notes ON s.child (note)",
      "CREATE VIEW v AS SELECT * FROM s.parent -- a; comment\n",
      "CREATE MACRO twice(x) AS x * 2",
      "INSERT INTO s.parent (mood, list) SELECT 'a;b', [i, NULL] FROM range(2000) r(i)",
      "INSERT INTO s.child VALUES (1, $$it's; \n$$)",
    ]) await session.execute(sql).rowsAffected()
    await session.backup!({ destinationPath: sourcePath, contents: "all" }, { onProgress() {}, signal })
  })
  const script = await Bun.file(sourcePath).text()
  const check = "SELECT count(*), sum(hash(v)) , (SELECT note FROM s.child), twice(2) FROM v"
  const before = await values("source.duckdb", check)
  for (const onError of ["undo", "keep"] as const) {
    expect((await runImport(script, { onError })).warnings).toEqual([])
    expect(await values("target.duckdb", check)).toEqual(before)
    rmSync(join(dir, "target.duckdb"))
  }
})

test("undoes everything on an error, and names its line", async () => {
  await expect(runImport("CREATE TABLE a (x INTEGER);\nINSERT INTO a\n VALUES (1), ('é', y);")).rejects.toMatchObject({
    message: expect.stringMatching(/^Line [23]: .*Nothing was imported\.$/s),
  })
  expect(await values("target.duckdb", "SELECT 1 FROM duckdb_tables()")).toEqual([])
  await expect(
    runImport("CREATE TABLE a (x INTEGER);\nBEGIN;\nINSERT INTO a VALUES (1);\nSELECT nothing;", { onError: "keep" }),
  ).rejects.toMatchObject({
    message: expect.stringContaining("The transaction that the file had open was undone."),
  })
  expect(await values("target.duckdb", "SELECT * FROM a")).toEqual([])
  expect(await values("target.duckdb", "SELECT 1 FROM duckdb_tables()")).toEqual([[1]])
})

test("cancelling interrupts a running statement", async () => {
  const controller = new AbortController()
  const running = runImport(
    "CREATE TABLE a (x HUGEINT);\nINSERT INTO a SELECT sum(i * j) FROM range(10000000) x(i), range(100000) y(j);",
    {},
    () => setTimeout(() => controller.abort(), 50),
    controller.signal,
  )
  await expect(running).rejects.toEqual({ kind: "cancelled", message: "Import stopped. Nothing was imported." })
  expect(await values("target.duckdb", "SELECT 1 FROM duckdb_tables()")).toEqual([])
}, 20000)
