import { Database as SqliteDatabase } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DriverError } from "@rowhound/driver-api"
import { loadZovaNative } from "../src/native.ts"
import { zovaDriver } from "../src/index.ts"

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-zova-unit-"))
  return fn(dir).finally(async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        return
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    }
  })
}

function createZovaFile(path: string, setupSql?: string[]): void {
  const native = loadZovaNative()
  const db = native.NativeDatabase.create(path)
  try {
    for (const sql of setupSql ?? []) {
      db.exec(sql)
    }
  } finally {
    db.close()
  }
}

describe("@rowhound/driver-zova (#15)", () => {
  test("loads the platform native binary directly", () => {
    const native = loadZovaNative()
    expect(typeof native.NativeDatabase.open).toBe("function")
    expect(typeof native.NativeDatabase.create).toBe("function")
  })

  test("opens read-only by default even when host passes readOnly: false", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "readonly.zova")
      createZovaFile(dbPath, ["CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)"])

      // DriverConnection always passes { readOnly: false } for normal sessions;
      // without config.readOnly === "false", Zova still opens read-only.
      const session = await zovaDriver.connect({ path: dbPath }, {}, { readOnly: false })
      try {
        const readHandle = session.execute("SELECT COUNT(*) FROM items")
        const rows = await readHandle.fetch(10)
        expect(rows).toEqual([[{ kind: "integer", value: 0 }]])

        const writeHandle = session.execute("INSERT INTO items (name) VALUES ('blocked')")
        let caught: DriverError | null = null
        try {
          await writeHandle.rowsAffected()
        } catch (err) {
          caught = err as DriverError
        }
        expect(caught).not.toBeNull()
        expect(caught?.message).toMatch(/read-?only|ZOVA_READ_ONLY/i)
      } finally {
        await session.close()
      }
    })
  })

  test("rejects plain SQLite files and surfaces Zova error message", async () => {
    await withTempDir(async (dir) => {
      const sqlitePath = join(dir, "plain.sqlite")
      const sqlite = new SqliteDatabase(sqlitePath, { create: true })
      sqlite.run("CREATE TABLE plain (id INTEGER PRIMARY KEY)")
      sqlite.close()

      let caught: DriverError | null = null
      try {
        await zovaDriver.connect({ path: sqlitePath }, {}, { readOnly: true })
      } catch (err) {
        caught = err as DriverError
      }
      expect(caught).not.toBeNull()
      expect(caught?.kind).toBe("other")
      expect(caught?.message.length).toBeGreaterThan(0)
    })
  })

  test("hides _zova_* internal tables by default and exposes them when showInternalTables is true", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "schema.zova")
      createZovaFile(dbPath, [
        "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL)",
        "CREATE VIEW active_users AS SELECT id, email FROM users",
      ])

      const defaultSession = await zovaDriver.connect({ path: dbPath }, {}, { readOnly: true })
      try {
        const objects = await defaultSession.introspect.objects("main")
        const names = objects.map((o) => o.name)
        expect(names).toEqual(["active_users", "users"])
        expect(names.some((n) => n.startsWith("_zova_"))).toBe(false)
      } finally {
        await defaultSession.close()
      }

      const internalSession = await zovaDriver.connect(
        { path: dbPath, showInternalTables: "true" },
        {},
        { readOnly: true },
      )
      try {
        const objects = await internalSession.introspect.objects("main")
        const names = objects.map((o) => o.name)
        expect(names).toContain("users")
        expect(names).toContain("active_users")
        expect(names.some((n) => n.startsWith("_zova_"))).toBe(true)
      } finally {
        await internalSession.close()
      }
    })
  })

  test("binds parameters, reports rowsAffected, and tracks transaction state", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "params.zova")
      createZovaFile(dbPath, [
        "CREATE TABLE records (id INTEGER PRIMARY KEY, label TEXT, score REAL, payload BLOB, note TEXT)",
      ])

      const session = await zovaDriver.connect(
        { path: dbPath, readOnly: "false" },
        {},
        { readOnly: false },
      )
      try {
        expect(await session.transaction?.()).toBe("idle")

        const beginHandle = session.execute("BEGIN")
        await beginHandle.rowsAffected()
        expect(await session.transaction?.()).toBe("open")

        const insertHandle = session.execute(
          "INSERT INTO records (id, label, score, payload, note) VALUES (?, ?, ?, ?, ?)",
          [9223372036854775807n, "alpha", 3.5, new Uint8Array([9, 8, 7]), null],
        )
        expect(await insertHandle.rowsAffected()).toBe(1)

        const commitHandle = session.execute("COMMIT")
        await commitHandle.rowsAffected()
        expect(await session.transaction?.()).toBe("idle")

        const selectHandle = session.execute(
          "SELECT id, label, score, payload, note FROM records",
        )
        const cols = await selectHandle.columns()
        expect(cols.map((c) => c.name)).toEqual(["id", "label", "score", "payload", "note"])
        const rows = await selectHandle.fetch(10)
        expect(rows).toEqual([
          [
            { kind: "integer", value: "9223372036854775807" },
            { kind: "text", value: "alpha" },
            { kind: "float", value: 3.5 },
            { kind: "bytes", value: new Uint8Array([9, 8, 7]) },
            { kind: "null" },
          ],
        ])
      } finally {
        await session.close()
      }
    })
  })

  test("maps ZOVA_BUSY to busy and syntax errors to syntax", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "errors.zova")
      createZovaFile(dbPath, ["CREATE TABLE t (id INTEGER PRIMARY KEY)"])

      const s1 = await zovaDriver.connect(
        { path: dbPath, busyTimeout: "50", readOnly: "false" },
        {},
        { readOnly: false },
      )
      const s2 = await zovaDriver.connect(
        { path: dbPath, busyTimeout: "50", readOnly: "false" },
        {},
        { readOnly: false },
      )
      try {
        // Syntax error
        const bad = s1.execute("SELEC FROM")
        let syntaxErr: DriverError | null = null
        try {
          await bad.columns()
        } catch (err) {
          syntaxErr = err as DriverError
        }
        expect(syntaxErr?.kind).toBe("syntax")

        // Busy lock
        await s1.execute("BEGIN IMMEDIATE").rowsAffected()
        await s1.execute("INSERT INTO t (id) VALUES (1)").rowsAffected()

        let busyErr: DriverError | null = null
        try {
          await s2.execute("INSERT INTO t (id) VALUES (2)").rowsAffected()
        } catch (err) {
          busyErr = err as DriverError
        }
        expect(busyErr?.kind).toBe("busy")
        await s1.execute("ROLLBACK").rowsAffected()
      } finally {
        await s2.close()
        await s1.close()
      }
    })
  })

  test("reports rowsAffected for INSERT ... RETURNING while keeping SELECT rowsAffected null", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "returning.zova")
      createZovaFile(dbPath, ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)"])

      const session = await zovaDriver.connect(
        { path: dbPath, readOnly: "false" },
        {},
        { readOnly: false },
      )
      try {
        const ins = session.execute("INSERT INTO notes (body) VALUES ('a'), ('b') RETURNING id, body")
        const returned = await ins.fetch(10)
        expect(returned?.length).toBe(2)
        expect(await ins.fetch(10)).toBeNull()
        expect(await ins.rowsAffected()).toBe(2)

        const sel = session.execute("SELECT id, body FROM notes")
        expect((await sel.fetch(10))?.length).toBe(2)
        expect(await sel.fetch(10)).toBeNull()
        expect(await sel.rowsAffected()).toBeNull()
      } finally {
        await session.close()
      }
    })
  })
})
