import { describe, expect, test } from "bun:test"
import type { ObjectDetail } from "@rowhound/driver-api"
import { tableQuery } from "../src/schema/table-query"

/** Columns as "name type" or "name type?" for one that can be empty. */
function detail(columns: string[], primary: string[] = []): ObjectDetail {
  return {
    columns: columns.map((text) => {
      const [name, ...type] = text.replace("?", "").split(" ")
      return { name: name!, type: type.join(" "), nullable: text.endsWith("?") }
    }),
    indexes: [],
    constraints: primary.length ? [{ name: "pk", kind: "primary-key", columns: primary }] : [],
  }
}
const quoteIdentifier = (name: string) => `"${name.replace(/"/g, '""')}"`
const order = (columns: string[], primary?: string[], kind: "table" | "view" = "table", driverId = "sqlite") =>
  tableQuery({ schema: "main", name: "t", kind }, detail(columns, primary), { driverId, quoteIdentifier })
    .match(/ORDER BY (.*);/)?.[1]

describe("the query that opens a table", () => {
  test("is one statement with quoted names", () => {
    const sql = tableQuery(
      { schema: "my schema", name: 'user"data', kind: "table" },
      detail(["id integer", "created_at timestamp"], ["id"]),
      { driverId: "postgres", quoteIdentifier },
    )
    expect(sql).toBe('SELECT *\nFROM "my schema"."user""data"\nORDER BY "created_at" DESC, "id" DESC;')
  })

  test("starts with when a row was created, also where that is text or a number", () => {
    expect(order(["id INTEGER", "updated_at TEXT", "created_at TEXT?"], ["id"])).toBe('"created_at" DESC NULLS LAST, "id" DESC')
    expect(order(["id INTEGER", "created TEXT"], ["id"])).toBe('"created" DESC, "id" DESC')
    expect(order(["id INTEGER", "createdAt INTEGER"], ["id"])).toBe('"createdAt" DESC, "id" DESC')
    expect(order(["id uuid", "due date", "inserted timestamp with time zone"], ["id"])).toBe('"inserted" DESC, "id" DESC')
  })

  test("otherwise uses a time that every row has", () => {
    expect(order(["id INTEGER", "delivered_at TEXT?", "shipped_at TEXT"], ["id"])).toBe('"shipped_at" DESC, "id" DESC')
    expect(order(["a INTEGER", "b INTEGER", "happened_at TEXT"], ["b", "a"])).toBe('"happened_at" DESC, "b" DESC, "a" DESC')
  })

  test("is not misled by other dates, or by numbers and words that only look like a time", () => {
    for (const column of [
      "reorder_at INTEGER", "created_by TEXT", "updated_at TEXT", "birth_date DATE", "expires_at timestamp",
      "format TEXT", "opening time", "region TEXT", "duration interval",
    ]) {
      expect(order(["id INTEGER", column], ["id"])).toBe('"id" DESC')
    }
  })

  test("without a key falls back to any time, then to the order of insertion", () => {
    expect(order(["day date?", "n INTEGER?"], [], "view")).toBe('"day" DESC NULLS LAST')
    expect(order(["n INTEGER?"])).toBe("rowid DESC")
    expect(order(["n INTEGER?"], [], "table", "duckdb")).toBe("rowid DESC")
    expect(order(["n INTEGER?"], [], "view")).toBeUndefined()
    expect(order(["n integer?"], [], "table", "postgres")).toBeUndefined()
  })
})
