import { describe, expect, test, vi } from "vitest"
import { flush } from "solid-js"
import { flushMutations, render, type RenderOptions } from "@solo/solid"
import type { Introspector } from "@rowhound/driver-api"
import {
  buildSelectTop100Sql,
  createSchemaTreeController,
  getSchemaContextMenuItems,
  objectKey,
  type MetadataSessionSource,
} from "../src/schema/schema-tree"
import { SchemaBrowser } from "../src/schema/SchemaBrowser"
import { DARK_THEME } from "../src/shell/theme"

function createMockIntrospector() {
  const schemas = vi.fn(async () => ["main", "analytics", "a.b"])
  const objects = vi.fn(async (schema: string) => {
    if (schema === "main") {
      return [
        { schema: "main", name: "users", kind: "table" as const },
        { schema: "main", name: "active_users", kind: "view" as const },
      ]
    }
    if (schema === "a.b") {
      return [{ schema: "a.b", name: "c", kind: "table" as const }]
    }
    return [{ schema: "analytics", name: "events", kind: "table" as const }]
  })
  const describe = vi.fn(async (_schema: string, name: string) => ({
    columns: [
      { name: "id", type: "INTEGER", nullable: false, primaryKey: true },
      { name: "email", type: "TEXT", nullable: true },
    ],
    indexes: [{ name: `idx_${name}_email`, columns: ["email"], unique: true }],
    constraints: [{ name: `pk_${name}`, kind: "primary-key" as const, columns: ["id"] }],
  }))
  const introspect: Introspector = { schemas, objects, describe }
  return { introspect, schemas, objects, describe }
}

function createMinimalRenderer() {
  const texts: string[] = []
  const testIds = new Set<string>()
  const renderer = {
    createElement() {},
    destroyElement() {
      return []
    },
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    setStyle() {},
    setText(_id: number, content: string) {
      texts.push(content)
    },
    setEventListener() {},
    setRoot() {},
    setCustomProp(_id: number, key: string, val: unknown) {
      if (key === "testId" && typeof val === "string") testIds.add(val)
    },
    commitMutations() {},
    applyBatch(json: string) {
      for (const op of JSON.parse(json) as Array<[string, ...unknown[]]>) {
        if (op[0] === "setText") texts.push(op[2] as string)
        if (op[0] === "setCustomPropValue" && op[2] === "testId") {
          testIds.add(op[3] as string)
        }
      }
      return []
    },
  }
  return { renderer, texts, testIds }
}

describe("Schema browser (#21)", () => {
  test("lazily loads schemas -> tables/views -> columns, indexes, and constraints using metadata()", async () => {
    const mock = createMockIntrospector()
    const metadata = vi.fn(async () => ({ introspect: mock.introspect }))
    const source: MetadataSessionSource = { metadata }

    const tree = createSchemaTreeController(source)
    await tree.loadSchemas()

    // Only schemas are fetched initially; objects and describe are lazy
    expect(metadata).toHaveBeenCalledTimes(1)
    expect(mock.schemas).toHaveBeenCalledTimes(1)
    expect(mock.objects).not.toHaveBeenCalled()
    expect(mock.describe).not.toHaveBeenCalled()
    expect(tree.state().schemas).toEqual(["main", "analytics", "a.b"])

    // Expanding a schema fetches its tables and views once
    await tree.toggleSchema("main")
    expect(mock.objects).toHaveBeenCalledTimes(1)
    expect(mock.objects).toHaveBeenCalledWith("main")
    expect(tree.state().objectsBySchema.main?.map((o) => `${o.name}:${o.kind}`)).toEqual([
      "users:table",
      "active_users:view",
    ])

    // Collapsing and re-expanding uses cached objects
    await tree.toggleSchema("main")
    await tree.toggleSchema("main")
    expect(mock.objects).toHaveBeenCalledTimes(1)

    // Expanding a table fetches columns, indexes, and constraints lazily
    await tree.toggleObject("main", "users")
    expect(mock.describe).toHaveBeenCalledTimes(1)
    expect(mock.describe).toHaveBeenCalledWith("main", "users")
    const detail = tree.state().detailsByObject[objectKey("main", "users")]
    expect(detail?.columns.map((c) => c.name)).toEqual(["id", "email"])
    expect(detail?.indexes.map((i) => i.name)).toEqual(["idx_users_email"])
    expect(detail?.constraints.map((c) => c.kind)).toEqual(["primary-key"])
  })

  test("refresh invalidates cache and reloads expanded schemas and objects including dotted schema names", async () => {
    const mock = createMockIntrospector()
    const tree = createSchemaTreeController({
      metadata: async () => ({ introspect: mock.introspect }),
    })

    await tree.loadSchemas()
    await tree.toggleSchema("a.b")
    await tree.toggleObject("a.b", "c")
    expect(mock.describe).toHaveBeenCalledWith("a.b", "c")
    expect(objectKey("a", "b.c")).not.toBe(objectKey("a.b", "c"))

    await tree.refresh()
    expect(mock.schemas).toHaveBeenCalledTimes(2)
    expect(mock.objects).toHaveBeenCalledTimes(2)
    expect(mock.describe).toHaveBeenCalledTimes(2)
    expect(mock.describe).toHaveBeenLastCalledWith("a.b", "c")
  })

  test("builds quoted select top 100 SQL and provides context menu actions", () => {
    expect(buildSelectTop100Sql("public", 'user"data')).toBe(
      'SELECT * FROM "public"."user""data" LIMIT 100;',
    )
    expect(buildSelectTop100Sql("main", "orders", (n) => `\`${n}\``)).toBe(
      "SELECT * FROM `main`.`orders` LIMIT 100;",
    )

    const onSelectTop100 = vi.fn()
    const onCopyName = vi.fn()
    const onBackUp = vi.fn()
    const items = getSchemaContextMenuItems(
      { kind: "object", schema: "main", name: "users", objectKind: "table" },
      { onSelectTop100, onCopyName, onBackUp },
    )
    expect(items.map((i) => i.label)).toEqual(["Select top 100", "Copy name", "Back up to SQL…"])

    items[0]?.run()
    expect(onSelectTop100).toHaveBeenCalledWith('SELECT * FROM "main"."users" LIMIT 100;')

    items[1]?.run()
    expect(onCopyName).toHaveBeenCalledWith("main.users")

    items[2]?.run()
    expect(onBackUp).toHaveBeenCalledWith({ schema: "main", table: "users" })

    getSchemaContextMenuItems({ kind: "schema", schema: "main" }, { onBackUp })
      .find((item) => item.id === "schema.backUp")!
      .run()
    expect(onBackUp).toHaveBeenLastCalledWith({ schema: "main" })

    const onDiagram = vi.fn()
    getSchemaContextMenuItems({ kind: "schema", schema: "main" }, { onDiagram })
      .find((item) => item.id === "schema.diagram")!
      .run()
    expect(onDiagram).toHaveBeenCalledWith("main")

    const onGenerate = vi.fn()
    const table = { kind: "object", schema: "main", name: "users", objectKind: "table" } as const
    const generateItem = (target: Parameters<typeof getSchemaContextMenuItems>[0], callbacks = {}) =>
      getSchemaContextMenuItems(target, callbacks).find((item) => item.id === "schema.generate")
    generateItem(table, { onGenerate })!.run()
    expect(onGenerate).toHaveBeenCalledWith({ schema: "main", table: "users" })
    expect(generateItem({ ...table, objectKind: "view" }, { onGenerate })).toBeUndefined()
    expect(generateItem(table)).toBeUndefined()
  })

  test("renders SchemaBrowser tree nodes and refresh button in Solo", async () => {
    const mock = createMockIntrospector()
    const tree = createSchemaTreeController({
      metadata: async () => ({ introspect: mock.introspect }),
    })
    await tree.loadSchemas()
    await tree.toggleSchema("main")
    await tree.toggleObject("main", "users")

    const { renderer, texts, testIds } = createMinimalRenderer()
    const root = render(() => <SchemaBrowser theme={() => DARK_THEME} controller={tree} />, {
      renderer,
    } as unknown as RenderOptions)
    try {
      flush()
      flushMutations()
      expect(testIds.has("schema-browser")).toBe(true)
      expect(testIds.has("schema-refresh-button")).toBe(true)
      expect(testIds.has("schema-node-main")).toBe(true)
      expect(testIds.has("object-node-main.users")).toBe(true)
      expect(texts.join(" ")).toContain("users")
      expect(texts.join(" ")).toContain("email")
      expect(texts.join(" ")).toContain("idx_users_email")
    } finally {
      root.unmount()
      flush()
      flushMutations()
    }
  })
})
