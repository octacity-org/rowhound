import { describe, expect, test } from "vitest"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"
import { getShellTheme } from "../src/shell/theme"
import { SqlImportDialog } from "../src/workspace/SqlImportDialog"
import type { ImportView } from "../src/workspace/workspace"

// The mock renderer delivers no events. The workspace's tests cover what the buttons do.
describe("SqlImportDialog", () => {
  function shown(view: Partial<ImportView> | null) {
    const sqlImport = view && {
      connectionName: "Shop",
      path: "/x/dump.sql",
      status: { kind: "ready" as const },
      ...view,
    }
    const root = mountApp(() => (
      <SqlImportDialog
        sqlImport={sqlImport}
        onStart={() => {}}
        onCancel={() => {}}
        onClose={() => {}}
        theme={() => getShellTheme("dark")}
      />
    ))
    const { renderer } = root
    try {
      const shownIds = ["on-error", "start", "cancel", "close"]
        .map((name) => `sql-import-${name}`)
        .filter((testId) => findByTestId(renderer, testId))
      return {
        text: subtreeText(renderer, renderer.elements.get(renderer.rootId!)!),
        has: (testId: string) => shownIds.includes(testId),
      }
    } finally {
      root.unmount()
    }
  }

  test("says what it runs, and shows progress, the result and an error", () => {
    const ready = shown({})
    expect(ready.text).toContain("Run dump.sql in Shop")
    expect(ready.has("sql-import-on-error")).toBe(true)
    expect(ready.has("sql-import-start")).toBe(true)

    const progress = { statements: 1500, bytesRead: 50, totalBytes: 200 }
    const running = shown({ status: { kind: "running", progress } })
    expect(running.text).toContain("1,500 statements, 25% of the file read")
    expect(running.has("sql-import-cancel")).toBe(true)
    expect(running.has("sql-import-start")).toBe(false)

    const done = shown({ status: { kind: "done", statements: 1, warnings: ["Undone"] } })
    expect(done.text).toContain("Finished: 1 statement")
    expect(done.text).toContain("Undone")
    expect(done.has("sql-import-start")).toBe(false)

    const failed = shown({ status: { kind: "failed", message: "Line 3: bad" } })
    expect(failed.text).toContain("Line 3: bad")
    expect(failed.has("sql-import-start")).toBe(true)
    expect(shown(null).has("sql-import-start")).toBe(false)
  })
})
