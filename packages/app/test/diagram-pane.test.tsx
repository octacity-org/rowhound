import { expect, test } from "vitest"
import { DiagramPane } from "../src/diagram/DiagramPane"
import { DiagramPanel } from "../src/diagram/DiagramPanel"
import { buildDiagram } from "../src/diagram/diagram"
import { getShellTheme } from "../src/shell/theme"
import type { DiagramView } from "../src/workspace/workspace"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"

// The mock renderer has no layout and delivers no events. diagram.test.ts covers the drawing.
function shown(status: DiagramView["status"], schemas = ["main"]) {
  const root = mountApp(() => (
    <DiagramPane
      diagram={{ connectionName: "Shop", schemas, schema: "main", status }}
      onSchema={() => {}}
      onOpen={() => {}}
      inspect={async () => {}}
      onClose={() => {}}
      theme={() => getShellTheme("dark")}
    />
  ))
  try {
    return {
      text: subtreeText(root.renderer, findByTestId(root.renderer, "diagram")!),
      canvas: Boolean(findByTestId(root.renderer, "diagram-canvas")),
      select: Boolean(findByTestId(root.renderer, "diagram-schema")),
    }
  } finally {
    root.unmount()
  }
}

test("shows the diagram, or why there is none", () => {
  const detail = { columns: [{ name: "id", type: "int", nullable: false }], indexes: [], constraints: [] }
  const ready = shown({ kind: "ready", model: buildDiagram("main", new Map([["a", detail]])) }, ["main", "b"])
  expect(ready.text).toContain("Diagram of main")
  expect(ready).toMatchObject({ canvas: true, select: true })
  // Until a table is chosen, the panel lists them.
  expect(ready.text).toContain("a 0 links")
  expect(ready.text).toContain("Keys only")
  const empty = shown({ kind: "ready", model: { tables: [], links: [] } })
  expect(empty.text).toContain("This schema has no tables.")
  expect(empty).toMatchObject({ canvas: false, select: false })
  expect(shown({ kind: "loading" }).text).toContain("Loading tables…")
  expect(shown({ kind: "failed", message: "no access" }).text).toContain("no access")
})

test("the panel tells about the chosen table", async () => {
  const column = (name: string) => ({ name, type: "int", nullable: false })
  const detail = {
    columns: [column("id"), column("customer")],
    indexes: [{ name: "by_customer", columns: ["customer"], unique: false }],
    constraints: [
      { name: "fk", kind: "foreign-key" as const, columns: ["customer"], referencedTable: "customers", referencedColumns: ["id"] },
      { name: "positive", kind: "check" as const, columns: [], definition: "id > 0" },
    ],
  }
  const model = buildDiagram("main", new Map([["orders", detail]]))
  const facts = { detail, preview: null, rowCount: 1234, error: null }
  const asked: unknown[] = []
  const root = mountApp(() => (
    <DiagramPanel
      theme={() => getShellTheme("dark")}
      model={model}
      table="orders"
      inspect={async (table, show) => {
        asked.push(table)
        await Promise.resolve()
        show(facts)
      }}
      onGo={() => {}}
      onOpen={() => {}}
      onOnlyLinked={() => {}}
      onClose={() => {}}
    />
  ))
  try {
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(asked).toEqual([{ schema: "main", name: "orders", kind: "table" }])
    const text = subtreeText(root.renderer, findByTestId(root.renderer, "diagram-panel")!)
    for (const part of ["orders", "1,234 rows", "→ customers", "by_customer", "id > 0"]) expect(text).toContain(part)
  } finally {
    root.unmount()
  }
})
