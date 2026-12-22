import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HISTORY_SCHEMA_VERSION, openQueryHistory } from "../src/history.ts"

const tempDirs: string[] = []

function makeHistoryPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-history-"))
  tempDirs.push(dir)
  return join(dir, "history.sqlite")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("openQueryHistory (#25)", () => {
  test("runs migrations on start and stores schema version in PRAGMA user_version", () => {
    const dbPath = makeHistoryPath()
    const history = openQueryHistory(dbPath)
    expect(history.schemaVersion()).toBe(HISTORY_SCHEMA_VERSION)
    history.close()

    // Reopening is idempotent and preserves PRAGMA user_version
    const raw = new Database(dbPath, { readonly: true })
    const row = raw.query("PRAGMA user_version").get() as { user_version: number }
    expect(row.user_version).toBe(HISTORY_SCHEMA_VERSION)
    raw.close()
  })

  test("records entries and searches newest-first by SQL substring and connectionId", () => {
    const dbPath = makeHistoryPath()
    const history = openQueryHistory(dbPath)

    history.record({
      connectionId: "conn-1",
      sql: "SELECT * FROM users WHERE active = true",
      startedAt: "2026-12-05T10:00:00.000Z",
      durationMs: 12,
      rowCount: 25,
      status: "ok",
    })
    history.record({
      connectionId: "conn-2",
      sql: "DELETE FROM sessions WHERE expired = 1",
      startedAt: "2026-12-05T10:05:00.000Z",
      durationMs: 4,
      rowCount: 3,
      status: "ok",
    })
    history.record({
      connectionId: "conn-1",
      sql: "SELECT pg_sleep(10)",
      startedAt: "2026-12-05T10:10:00.000Z",
      durationMs: 320,
      rowCount: null,
      status: "cancelled",
    })

    const all = history.search()
    expect(all).toHaveLength(3)
    expect(all[0]?.sql).toBe("SELECT pg_sleep(10)")
    expect(all[0]?.status).toBe("cancelled")
    expect(all[0]?.rowCount).toBeNull()
    expect(all[2]?.sql).toBe("SELECT * FROM users WHERE active = true")

    const byText = history.search({ query: "USERS" })
    expect(byText).toHaveLength(1)
    expect(byText[0]?.connectionId).toBe("conn-1")

    const byConn = history.search({ connectionId: "conn-2" })
    expect(byConn).toHaveLength(1)
    expect(byConn[0]?.sql).toBe("DELETE FROM sessions WHERE expired = 1")

    const paged = history.search({ limit: 1, offset: 1 })
    expect(paged).toHaveLength(1)
    expect(paged[0]?.connectionId).toBe("conn-2")

    // Non-ASCII uppercase characters remain searchable
    history.record({
      connectionId: "conn-1",
      sql: "SELECT * FROM ÇALIŞAN WHERE ad = 'É'",
      startedAt: "2026-12-05T10:15:00.000Z",
      durationMs: 5,
      rowCount: 1,
      status: "ok",
    })
    expect(history.search({ query: "ÇALIŞAN" })).toHaveLength(1)
    expect(history.search({ query: "É" })).toHaveLength(1)

    history.close()
  })

  test("rejects history databases with a schema version newer than supported", () => {
    const dbPath = makeHistoryPath()
    const raw = new Database(dbPath, { create: true })
    raw.run(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION + 1}`)
    raw.close()

    expect(() => openQueryHistory(dbPath)).toThrow(/newer than supported/)
  })
})

describe("secrets in history (#25)", () => {
  test.each([
    ["ALTER ROLE bob PASSWORD 'it''s secret'", "ALTER ROLE bob PASSWORD '***'"],
    ["CREATE USER bob WITH ENCRYPTED PASSWORD E'a\\'secret'", "CREATE USER bob WITH ENCRYPTED PASSWORD '***'"],
    ["CREATE USER bob PASSWORD $x$secret$x$", "CREATE USER bob PASSWORD '***'"],
    ["CREATE USER MAPPING FOR u SERVER s OPTIONS (user 'u', password 'secret')", "CREATE USER MAPPING FOR u SERVER s OPTIONS (user 'u', password '***')"],
    ["CREATE SUBSCRIPTION s CONNECTION 'host=h password=secret dbname=d' PUBLICATION p", "CREATE SUBSCRIPTION s CONNECTION 'host=h password=*** dbname=d' PUBLICATION p"],
    ["SELECT dblink('postgresql://bob:secret@h/d', 'SELECT 1')", "SELECT dblink('postgresql://bob:***@h/d', 'SELECT 1')"],
    ["SELECT password FROM users WHERE name = 'x'", "SELECT password FROM users WHERE name = 'x'"],
  ])("%s", (sql, stored) => {
    const store = openQueryHistory(":memory:")
    try {
      store.record({
        connectionId: "c1",
        sql,
        startedAt: "2026-01-02T03:04:05.000Z",
        durationMs: 1,
        rowCount: null,
        status: "ok",
      })
      expect(store.search()[0]!.sql).toBe(stored)
    } finally {
      store.close()
    }
  })
})
