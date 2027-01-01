import { describe, expect, test } from "vitest"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"
import { SettingsDialog } from "../src/settings/SettingsDialog"
import { getShellTheme } from "../src/shell/theme"

// The mock renderer delivers no events, so typing and saving are not covered here.
describe("SettingsDialog", () => {
  const mount = (open: boolean) =>
    mountApp(() => (
      <SettingsDialog
        open={open}
        settings={{ rowsPerPage: 75, maxResultRows: 1234, maxResultMegabytes: 8 }}
        onSave={() => {}}
        onClose={() => {}}
        theme={() => getShellTheme("dark")}
      />
    ))

  test("shows the current limits when open", () => {
    const root = mount(true)
    const { renderer } = root
    try {
      expect(findByTestId(renderer, "settings-rows-per-page")!.customProps.value).toBe("75")
      expect(findByTestId(renderer, "settings-max-rows")!.customProps.value).toBe("1234")
      expect(findByTestId(renderer, "settings-max-megabytes")!.customProps.value).toBe("8")
      expect(subtreeText(renderer, renderer.elements.get(renderer.rootId!)!)).toContain("Save")
    } finally {
      root.unmount()
    }
  })

  test("shows nothing when closed", () => {
    const root = mount(false)
    const { renderer } = root
    try {
      expect(findByTestId(renderer, "settings-max-rows")).toBeFalsy()
    } finally {
      root.unmount()
    }
  })
})
