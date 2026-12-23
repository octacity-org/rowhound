import { describe, expect, it } from "vitest"
import { createSqlDocument, type SqlDialect } from "../src/index.ts"

const postgres: SqlDialect = { base: "postgres", dollarQuotedStrings: true }
const sqlite: SqlDialect = { base: "sqlite", identifierQuotes: '`"[' }

/** Completion at the `|` in `sql`. */
function at(dialect: SqlDialect, sql: string) {
  const offset = sql.indexOf("|")
  return createSqlDocument(dialect, sql.replace("|", "")).completionContext(offset)
}
const names = (context: ReturnType<typeof at>) => context?.scope.map(({ name }) => name)
const table = (name: string, alias = name) => ({ name: alias, columns: [], tables: [{ name }] })

describe.each([
  ["PostgreSQL", postgres],
  ["SQLite", sqlite],
])("completion in half-typed %s statements", (_name, dialect) => {
  it("offers statement keywords in an empty statement", () => {
    for (const sql of ["|", "SEL|", "SELECT 1; |"]) {
      const context = at(dialect, sql)
      expect(context?.keywords, sql).toContain("SELECT")
      expect(context, sql).toMatchObject({ tables: false, columns: false })
    }
  })

  it("replaces only the typed part of a name whose quote is not closed", () => {
    const context = at(dialect, 'SELECT "na|\nFROM users')
    expect(context === null || context.to - context.from).toBe(3)
    expect(at(dialect, 'SELECT "na|me" FROM users')).toMatchObject({ from: 7, to: 13 })
  })

  it("offers columns and functions after SELECT", () => {
    expect(at(dialect, "SELECT |")).toMatchObject({ columns: true, functions: true, tables: false })
    const context = at(dialect, "SELECT | FROM users u")
    expect(context).toMatchObject({ columns: true, functions: true, scope: [table("users", "u")] })
    expect(context?.keywords).toContain("DISTINCT")
    expect(at(dialect, "SELECT id, na| FROM users")).toMatchObject({
      prefix: "na",
      from: 11,
      to: 13,
      columns: true,
      scope: [table("users")],
    })
  })

  it("offers tables after FROM and JOIN", () => {
    for (const sql of ["SELECT * FROM |", "SELECT * FROM us|", "SELECT * FROM users u JOIN |"]) {
      expect(at(dialect, sql), sql).toMatchObject({ tables: true, columns: false })
    }
  })

  it("offers clause keywords after a table", () => {
    const context = at(dialect, "SELECT * FROM users |")
    expect(context?.keywords).toEqual(expect.arrayContaining(["WHERE", "JOIN"]))
    expect(context).toMatchObject({ tables: false, columns: false })
    expect(at(dialect, "SELECT * |")?.keywords).toContain("FROM")
  })

  it("offers the columns of an alias or a table after a dot", () => {
    for (const sql of [
      "SELECT u.| FROM users u",
      "SELECT * FROM users u WHERE u.|",
      "SELECT * FROM users u WHERE u.na| AND 1 = 1",
      'SELECT * FROM users AS "u" WHERE "u".|',
    ]) {
      expect(at(dialect, sql), sql).toMatchObject({
        qualifier: "u",
        columns: true,
        tables: false,
        functions: false,
        keywords: [],
        scope: [table("users", "u")],
      })
    }
    expect(at(dialect, "SELECT users.| FROM users")).toMatchObject({ columns: true })
  })

  it("offers tables after a schema", () => {
    expect(at(dialect, "SELECT * FROM main.|")).toMatchObject({
      qualifier: "main",
      tables: true,
      columns: false,
    })
    expect(at(dialect, "SELECT u.| FROM main.users u")?.scope).toEqual([
      { name: "u", columns: [], tables: [{ schema: "main", name: "users" }] },
    ])
  })

  it("offers columns inside WHERE and after JOIN … ON", () => {
    expect(at(dialect, "SELECT * FROM users WHERE |")).toMatchObject({
      columns: true,
      functions: true,
      scope: [table("users")],
    })
    for (const sql of [
      "SELECT * FROM users u JOIN orders o ON |",
      "SELECT * FROM users u JOIN orders o ON u.id = o.|",
      "SELECT | FROM users u, orders o",
      "SELECT * FROM users u JOIN orders o ON o.user_id = u.id ORDER BY |",
    ]) {
      const context = at(dialect, sql)
      expect(context?.columns, sql).toBe(true)
      expect(names(context), sql).toEqual(["u", "o"])
    }
  })

  it("sees the tables of a CTE inside it, and the CTE's columns outside it", () => {
    expect(at(dialect, "WITH r AS (SELECT | FROM orders o) SELECT * FROM r")).toMatchObject({
      columns: true,
      scope: [table("orders", "o")],
    })
    const outside = at(
      dialect,
      "WITH r AS (SELECT id, o.total AS amount, count(*) FROM orders o) SELECT r.| FROM r",
    )
    expect(outside?.scope).toEqual([{ name: "r", columns: ["id", "amount"], tables: [] }])
    expect(at(dialect, "WITH r AS (SELECT * FROM orders) SELECT * FROM |")).toMatchObject({
      tables: true,
      ctes: ["r"],
    })
    expect(at(dialect, "WITH r AS (SELECT * FROM orders) SELECT | FROM r x")?.scope).toEqual([
      table("orders", "x"),
    ])
    expect(at(dialect, "WITH r(a, b) AS (SELECT 1, 2) SELECT | FROM r")?.scope).toEqual([
      { name: "r", columns: ["a", "b"], tables: [] },
    ])
  })

  it("sees subquery columns, and outer tables from a WHERE subquery but not a FROM one", () => {
    expect(at(dialect, "SELECT s.| FROM (SELECT id FROM users) s")?.scope).toEqual([
      { name: "s", columns: ["id"], tables: [] },
    ])
    expect(
      names(at(dialect, "SELECT * FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE |)")),
    ).toEqual(["o", "u"])
    expect(
      names(at(dialect, "SELECT * FROM users u JOIN (SELECT | FROM orders o) s ON 1 = 1")),
    ).toEqual(["o"])
  })

  it("offers columns in INSERT, UPDATE and DELETE", () => {
    for (const sql of [
      "INSERT INTO users (|) VALUES (1)",
      "INSERT INTO users (id, |",
      "UPDATE users SET |",
      "UPDATE users SET name = |",
      "UPDATE users SET name = 1 WHERE |",
      "DELETE FROM users WHERE |",
    ]) {
      expect(at(dialect, sql), sql).toMatchObject({
        columns: true,
        tables: false,
        scope: [table("users")],
      })
    }
    for (const sql of ["INSERT INTO |", "UPDATE |", "DELETE FROM |", "DROP TABLE |"]) {
      expect(at(dialect, sql), sql).toMatchObject({ tables: true, columns: false })
    }
  })

  it("falls back to the tokens after an earlier syntax error", () => {
    expect(at(dialect, "SELECT id, FROM users u WHERE u.|")).toMatchObject({
      qualifier: "u",
      columns: true,
      scope: [table("users", "u")],
    })
    const context = at(dialect, "SELECT id,, FROM users u JOIN orders AS o ON |")
    expect(context?.columns).toBe(true)
    expect(names(context)).toEqual(["u", "o"])
  })

  it("uses only the caret's statement", () => {
    expect(names(at(dialect, "SELECT * FROM a; SELECT | FROM b; SELECT * FROM c"))).toEqual(["b"])
  })

  it("offers nothing in strings, comments, numbers and new names", () => {
    for (const sql of ["SELECT 'a|'", "SELECT 1 -- no|", "SELECT 12|"]) {
      expect(at(dialect, sql), sql).toBeNull()
    }
    for (const sql of ["CREATE TABLE |", "SELECT id AS |"]) {
      expect(at(dialect, sql), sql).toMatchObject({ tables: false, columns: false })
    }
  })

  it("reports syntax errors of the caret's statement with their position", () => {
    const sql = "SELECT 1; SELECT id FROM WHERE id = 1"
    const doc = createSqlDocument(dialect, sql)
    expect(doc.errors(0)).toEqual([])
    const [error] = doc.errors(sql.length)
    expect(sql.slice(error!.from, error!.to)).toBe("WHERE")
    expect(error!.message).toContain("Unexpected WHERE")
    expect(createSqlDocument(dialect, "SELECT * FROM  ").errors(15)[0]?.message).toContain(
      "The statement is not finished",
    )
  })
})

it("sees tables on the left of a PostgreSQL LATERAL subquery", () => {
  expect(
    names(at(postgres, "SELECT * FROM users u, LATERAL (SELECT | FROM orders o) s")),
  ).toEqual(expect.arrayContaining(["o", "u"]))
})
