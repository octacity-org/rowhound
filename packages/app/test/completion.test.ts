import { describe, expect, test } from "bun:test"
import { createSqlDocument, type SqlDialect } from "@rowhound/sql-syntax"
import type { Introspector } from "@rowhound/driver-api"
import { completionItems, loadNames } from "../src/editor/completion"
import { createSchemaTreeController } from "../src/schema/schema-tree"

const sqlite: SqlDialect = { base: "sqlite" }
const postgres: SqlDialect = { base: "postgres" }

const TABLES: Record<string, Record<string, string[]>> = {
  main: { users: ["id", "user_name", "order"], orders: ["id", "total"] },
  public: { users: ["id", "Email", "name"] },
  sales: { invoices: ["id", "due"] },
}

function fixture(schemas: string[]) {
  const calls: string[] = []
  const introspect: Introspector = {
    schemas: async () => schemas,
    async objects(schema) {
      calls.push(schema)
      return Object.keys(TABLES[schema]!).map((name) => ({ schema, name, kind: "table" as const }))
    },
    async describe(schema, name) {
      calls.push(`${schema}.${name}`)
      const columns = TABLES[schema]![name]!.map((each) => ({
        name: each,
        type: "TEXT",
        nullable: true,
      }))
      return { columns, indexes: [], constraints: [] }
    },
  }
  return { calls, schema: createSchemaTreeController({ metadata: async () => ({ introspect }) }) }
}

/** The list at the `|`, once the names it needs are loaded. */
async function listAt(dialect: SqlDialect, sql: string, { schema }: ReturnType<typeof fixture>) {
  const offset = sql.indexOf("|")
  const context = createSqlDocument(dialect, sql.replace("|", "")).completionContext(offset)!
  if (schema.state().schemas.length === 0) await schema.loadSchemas()
  await loadNames(context, dialect, schema)
  return completionItems(context, dialect, schema.state())
}
const labels = (items: { label: string }[]) => items.map(({ label }) => label)

describe("completion list (#23)", () => {
  test("lists the columns of an alias after a dot, and only those", async () => {
    const names = fixture(["main"])
    const items = await listAt(sqlite, "SELECT u.| FROM users u JOIN orders o ON 1 = 1", names)
    expect(labels(items)).toEqual(["id", "user_name", "order"])
    expect(names.calls).toEqual(["main", "main.users"])
  })

  test("loads every name once", async () => {
    const names = fixture(["main"])
    await Promise.all([
      listAt(sqlite, "SELECT | FROM users", names),
      listAt(sqlite, "SELECT | FROM users", names),
    ])
    await listAt(sqlite, "SELECT i| FROM users", names)
    expect(names.calls).toEqual(["main", "main.users"])
  })

  test("puts the best match first, and finds a later part of a name", async () => {
    const items = await listAt(sqlite, "SELECT na| FROM users", fixture(["main"]))
    expect(items[0]).toMatchObject({ kind: "column", label: "user_name" })
    expect(labels(items)).not.toContain("id")
  })

  test("lists the default schema's tables, CTEs and schemas after FROM", async () => {
    const names = fixture(["main", "sales"])
    const items = await listAt(sqlite, "WITH r AS (SELECT 1) SELECT * FROM |", names)
    expect(labels(items)).toEqual(["r", "users", "orders", "main", "sales"])
    expect(labels(await listAt(sqlite, "SELECT * FROM sales.|", names))).toEqual(["invoices"])
    expect(labels(await listAt(sqlite, "SELECT i.| FROM sales.invoices i", names))).toEqual([
      "id",
      "due",
    ])
  })

  test("quotes only the names that need it", async () => {
    const items = await listAt(sqlite, "SELECT u.| FROM users u", fixture(["main"]))
    expect(items.map(({ text }) => text)).toEqual(["id", "user_name", '"order"'])
    const pg = await listAt(postgres, "SELECT u.| FROM users u", fixture(["sales", "public"]))
    expect(pg.map(({ text }) => text)).toEqual(["id", '"Email"', "name"])
  })

  test("writes keywords in the case being typed", async () => {
    const names = fixture(["main"])
    expect((await listAt(sqlite, "sel|", names))[0]!.text).toBe("select")
    expect((await listAt(sqlite, "SEL|", names))[0]!.text).toBe("SELECT")
  })
})
