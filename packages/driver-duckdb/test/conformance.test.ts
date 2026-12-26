import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runDriverConformance, shareWorker, type ConformanceFixture } from "@rowhound/driver-api"
import { duckdbDriver } from "../src/index.ts"

const workerUrl = new URL("../src/worker.ts", import.meta.url).href

const duckdbFixture: ConformanceFixture = {
  async setup() {
    const dir = mkdtempSync(join(tmpdir(), "rowhound-conformance-duckdb-"))
    const dbPath = join(dir, "conformance.duckdb")
    await duckdbDriver.createDatabase!(dbPath)
    return {
      config: { path: dbPath },
      secrets: {},
      createWorker: shareWorker(() => new Worker(workerUrl)),
      async cleanup() {
        for (let attempt = 0; attempt < 10; attempt++) {
          try {
            rmSync(dir, { recursive: true, force: true })
            return
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 30))
          }
        }
      },
    }
  },
  sql: {
    typeCases: [
      { name: "null", sql: "SELECT NULL", expected: { kind: "null" } },
      { name: "integer", sql: "SELECT 42", expected: { kind: "integer", value: 42 } },
      {
        name: "unsafe-int64",
        sql: "SELECT 9223372036854775807",
        expected: { kind: "integer", value: "9223372036854775807" },
      },
      { name: "float", sql: "SELECT 3.25::DOUBLE", expected: { kind: "float", value: 3.25 } },
      { name: "text", sql: "SELECT 'rowhound'", expected: { kind: "text", value: "rowhound" } },
      {
        name: "bytes",
        sql: "SELECT '\\x01\\x02\\x03'::BLOB",
        expected: { kind: "bytes", value: new Uint8Array([1, 2, 3]) },
      },
    ],
    stream100k: "SELECT * FROM range(100000)",
    slowQuery: "SELECT count(*) FROM range(10000000) a, range(100000) b",
    setupIntrospection: [
      "CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
      "CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id), title TEXT)",
      "CREATE INDEX idx_children_title ON children(title)",
      "CREATE VIEW child_titles AS SELECT id, title FROM children",
    ],
    expectedSchema: "main",
    expectedObjects: [
      { name: "parents", kind: "table" },
      { name: "children", kind: "table" },
      { name: "child_titles", kind: "view" },
    ],
    expectedTable: {
      name: "children",
      columns: ["id", "parent_id", "title"],
      indexName: "idx_children_title",
      foreignKeyColumn: "parent_id",
    },
    setupTransactionTable: "CREATE TABLE tx_test (id INTEGER PRIMARY KEY)",
    insertTxRow: (id) => `INSERT INTO tx_test (id) VALUES (${id})`,
    selectTxCount: "SELECT COUNT(*) FROM tx_test",
    beginTransaction: "BEGIN",
    commitTransaction: "COMMIT",
    rollbackTransaction: "ROLLBACK",
    failTransaction: "SELECT missing_column",
  },
}

describe("DuckDB driver conformance", () => {
  test(
    "passes all driver conformance checks",
    async () => {
      const results = await runDriverConformance(duckdbDriver, duckdbFixture)
      expect(results.every((r) => r.passed)).toBe(true)
      expect(results.map((r) => r.name)).toEqual([
        "types",
        "streaming",
        "cancel",
        "introspection",
        "sessions",
        "transaction",
        "connection-lost",
      ])
    },
    15000,
  )
})
