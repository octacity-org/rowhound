import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DriverConnection, type GenerateProgress, type WorkerLike } from "@rowhound/driver-api"
import { sqliteDriver } from "../src/index.ts"

let dir: string
let path: string
let db: Database
let connection: DriverConnection

const connect = (readOnly = false) =>
  new DriverConnection({
    createWorker: () => new Worker(new URL("../src/worker.ts", import.meta.url).href) as unknown as WorkerLike,
    config: { path },
    secrets: {},
    readOnly,
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-generate-"))
  path = join(dir, "test.sqlite")
  db = new Database(path, { create: true })
  db.run("PRAGMA foreign_keys = ON")
  connection = connect()
})

afterEach(async () => {
  await connection.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const generate = (tables: Record<string, number>, control = {}) =>
  connection.generate(
    { schema: "main", tables: Object.entries(tables).map(([name, rows]) => ({ name, rows })) },
    control,
  )
const all = (sql: string) => db.query(sql).values()
const one = (sql: string) => all(sql)[0]![0]

test("fills linked tables in order, with values that fit their names, keys and checks", async () => {
  db.run(`CREATE TABLE orders (
    id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers, note TEXT,
    status TEXT NOT NULL CHECK (status IN ('open', 'it''s paid')), total DECIMAL(6,2) NOT NULL CHECK (total > 5 AND total <= 20),
    is_gift INTEGER NOT NULL, created_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'web')`)
  db.run(`CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email VARCHAR(40) NOT NULL UNIQUE, code CHAR(3) UNIQUE,
    age INT NOT NULL CHECK (age BETWEEN 30 AND 40), birth_date DATE NOT NULL, doubled INT AS (age * 2))`)
  const progress: GenerateProgress[] = []
  const result = await generate({ orders: 1200, customers: 700 }, { onProgress: (p: GenerateProgress) => progress.push(p) })
  expect(result).toEqual({ tables: [{ name: "customers", rows: 700 }, { name: "orders", rows: 1200 }], warnings: [] })
  expect(progress.at(-1)).toEqual({ table: "orders", rows: 1900, totalRows: 1900 })
  // Again, beside rows that are there, after some were deleted.
  db.run("DELETE FROM orders")
  db.run("DELETE FROM customers WHERE id % 2 = 0")
  await generate({ customers: 700, orders: 1200 })

  expect(all("PRAGMA foreign_key_check")).toEqual([])
  expect(one("SELECT count(*) FROM customers")).toBe(1050)
  expect(one("SELECT count(DISTINCT customer_id) > 100 FROM orders")).toBe(1)
  expect(all("SELECT DISTINCT status FROM orders ORDER BY 1")).toEqual([["it's paid"], ["open"]])
  expect(all("SELECT DISTINCT kind FROM orders")).toEqual([["web"]])
  expect(all("SELECT DISTINCT is_gift FROM orders ORDER BY 1")).toEqual([[0], [1]])
  const share = one("SELECT avg(note IS NULL) FROM orders") as number
  expect(share).toBeGreaterThan(0.02)
  expect(share).toBeLessThan(0.3)
  const [email, name, born, code] = all("SELECT email, name, birth_date, code FROM customers LIMIT 1")[0]! as string[]
  expect(email).toMatch(/^[a-z]+\.[a-z]+\w*@example\.com$/)
  expect(email).toStartWith(name!.toLowerCase().replace(" ", "."))
  expect(born).toMatch(/^\d{4}-\d\d-\d\d$/)
  expect(code).toMatch(/^\w{3}$/)
  expect(one("SELECT created_at FROM orders LIMIT 1") as string).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
})

test("gives a table fewer rows when its links allow no more", async () => {
  db.run("CREATE TABLE students (id INTEGER PRIMARY KEY, name TEXT)")
  db.run("CREATE TABLE courses (id INTEGER PRIMARY KEY, title TEXT)")
  db.run(`CREATE TABLE enrolled (student INTEGER REFERENCES students, course INTEGER REFERENCES courses,
    PRIMARY KEY (student, course)) WITHOUT ROWID`)
  db.run("CREATE TABLE profiles (student INTEGER NOT NULL UNIQUE REFERENCES students, bio TEXT)")
  const first = await generate({ students: 10, courses: 5, enrolled: 20, profiles: 10 })
  expect(first.warnings).toEqual([])
  const { tables, warnings } = await generate({ enrolled: 100 })
  expect(tables).toEqual([{ name: "enrolled", rows: 30 }])
  expect(warnings).toEqual([
    "enrolled got 30 rows instead of 100, because its keys and links allow no more different ones.",
  ])
})

test("fills tables that refer to themselves and to each other", async () => {
  db.run("CREATE TABLE staff (id INTEGER PRIMARY KEY, boss INTEGER REFERENCES staff (id), team INTEGER NOT NULL REFERENCES teams)")
  db.run("CREATE TABLE teams (id INTEGER PRIMARY KEY, lead INTEGER REFERENCES staff)")
  db.run("CREATE TABLE only_ids (id INTEGER PRIMARY KEY DEFAULT 1, parent INTEGER NOT NULL REFERENCES only_ids)")
  await generate({ staff: 300, teams: 5 })
  expect(all("PRAGMA foreign_key_check")).toEqual([])
  expect(one("SELECT count(*) > 100 FROM staff WHERE boss IS NOT NULL")).toBe(1)
  await expect(generate({ only_ids: 5 })).rejects.toMatchObject({
    message: "only_ids.parent needs rows in only_ids, which is empty. No rows were added.",
  })
})

test("adds nothing when a table fails, needs an empty one, or is stopped", async () => {
  db.run("CREATE TABLE a (id INTEGER PRIMARY KEY, x INT CHECK (x % 2 = 3))")
  db.run("CREATE TABLE b (id INTEGER PRIMARY KEY, title TEXT)")
  db.run("CREATE TABLE c (b INTEGER NOT NULL REFERENCES b)")
  db.run("CREATE TABLE d (title TEXT)")
  db.run("CREATE TABLE e (b INTEGER PRIMARY KEY REFERENCES b)")
  await expect(generate({ b: 10, a: 1000 })).rejects.toMatchObject({
    message: expect.stringMatching(/^a: CHECK constraint failed: .* No rows were added\.$/),
  })
  expect(one("SELECT count(*) FROM b")).toBe(0)
  await expect(generate({ c: 10 })).rejects.toMatchObject({
    message: "c.b needs rows in b, which is empty. Give b some rows too. No rows were added.",
  })
  await expect(generate({ e: 10 })).rejects.toMatchObject({
    message: "e.b needs rows in b, which is empty. Give b some rows too. No rows were added.",
  })
  const stop = new AbortController()
  await expect(
    generate({ d: 1_000_000 }, { signal: stop.signal, onProgress: ({ rows }: GenerateProgress) => rows > 0 && stop.abort() }),
  ).rejects.toEqual({ kind: "cancelled", message: "Stopped. No rows were added." })
  expect(one("SELECT count(*) FROM d")).toBe(0)
  await connection.close()
  connection = connect(true)
  await expect(generate({ d: 1 })).rejects.toMatchObject({ message: "This connection is read-only." })
})

test("describes check constraints", async () => {
  db.run(`CREATE TABLE t ("a b" TEXT DEFAULT 'check (x)', x INT, -- check (no)
    CONSTRAINT ok CHECK ("a b" <> ')' OR (x > 1)))`)
  const session = await sqliteDriver.connect({ path }, {}, { readOnly: true })
  const { constraints } = await session.introspect.describe("main", "t")
  await session.close()
  expect(constraints).toEqual([
    { name: "check_t_0", kind: "check", columns: ["a b", "x"], definition: `CHECK ("a b" <> ')' OR (x > 1))` },
  ])
})
