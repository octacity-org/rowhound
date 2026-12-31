import { describe, expect, test } from "vitest"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"
import { getShellTheme } from "../src/shell/theme"
import { BackupDialog } from "../src/workspace/BackupDialog"
import type { BackupView } from "../src/workspace/workspace"

// The mock renderer delivers no events. The workspace's tests cover what the buttons do.
describe("BackupDialog", () => {
  function shown(view: Partial<BackupView> | null) {
    const backup = view && {
      connectionName: "Shop",
      status: { kind: "ready" as const },
      ...view,
    }
    const root = mountApp(() => (
      <BackupDialog
        backup={backup}
        onStart={() => {}}
        onCancel={() => {}}
        onClose={() => {}}
        theme={() => getShellTheme("dark")}
      />
    ))
    const { renderer } = root
    try {
      const shownIds = ["contents", "start", "cancel", "close"]
        .map((name) => `backup-${name}`)
        .filter((testId) => findByTestId(renderer, testId))
      return {
        text: subtreeText(renderer, renderer.elements.get(renderer.rootId!)!),
        has: (testId: string) => shownIds.includes(testId),
      }
    } finally {
      root.unmount()
    }
  }

  test("says what it backs up and offers the contents", () => {
    const whole = shown({})
    expect(whole.text).toContain("Everything in Shop")
    expect(whole.has("backup-contents")).toBe(true)
    expect(whole.has("backup-start")).toBe(true)
    expect(shown({ scope: { schema: "s" } }).text).toContain("The schema s of Shop")
    expect(shown({ scope: { schema: "s", table: "t" } }).text).toContain("s.t of Shop")
  })

  test("shows progress, the result with its warnings, and an error", () => {
    const running = shown({ status: { kind: "running", progress: { object: "t", rowsWritten: 1500 } } })
    expect(running.text).toContain("t: 1,500 rows")
    expect(running.has("backup-cancel")).toBe(true)
    expect(running.has("backup-start")).toBe(false)

    const done = shown({ status: { kind: "done", path: "/x/b.sql", warnings: ["The view v is broken"] } })
    expect(done.text).toContain("/x/b.sql")
    expect(done.text).toContain("The view v is broken")
    expect(done.has("backup-close")).toBe(true)

    const failed = shown({ status: { kind: "failed", message: "No space left" } })
    expect(failed.text).toContain("No space left")
    expect(failed.has("backup-start")).toBe(true)
  })

  test("shows nothing when closed", () => {
    expect(shown(null).has("backup-contents")).toBe(false)
  })
})
