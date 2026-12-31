import { expect, test } from "vitest"
import { DiagramPane } from "../src/diagram/DiagramPane"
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
  const empty = shown({ kind: "ready", model: { tables: [], links: [] } })
  expect(empty.text).toContain("This schema has no tables.")
  expect(empty).toMatchObject({ canvas: false, select: false })
  expect(shown({ kind: "loading" }).text).toContain("Loading tables…")
  expect(shown({ kind: "failed", message: "no access" }).text).toContain("no access")
})
