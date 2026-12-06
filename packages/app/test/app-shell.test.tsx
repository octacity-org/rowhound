import { describe, expect, test, vi } from "vitest"
import { createSignal } from "solid-js"
import type { SystemAppearance } from "@solo/solid"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"
import { AppShell } from "../src/shell/AppShell"
import {
  createAppCommands,
  formatShortcut,
  groupCommandsByMenu,
  shouldDrawInWindowMenuBar,
  type ShellCommandHandlers,
} from "../src/shell/commands"
import { DARK_THEME, getShellTheme, LIGHT_THEME } from "../src/shell/theme"

describe("App shell (#18)", () => {
  test("selects distinct light and dark themes from appearance", () => {
    expect(getShellTheme("light")).toEqual(LIGHT_THEME)
    expect(getShellTheme("dark")).toEqual(DARK_THEME)
    expect(LIGHT_THEME.bg).not.toBe(DARK_THEME.bg)
    expect(LIGHT_THEME.text).not.toBe(DARK_THEME.text)
  })

  test("draws in-window menu bar on Linux and Windows, not macOS", () => {
    expect(shouldDrawInWindowMenuBar("linux")).toBe(true)
    expect(shouldDrawInWindowMenuBar("win32")).toBe(true)
    expect(shouldDrawInWindowMenuBar("darwin")).toBe(false)
  })

  test("formats shortcuts for macOS vs Linux/Windows", () => {
    expect(formatShortcut("cmd-enter", "darwin")).toBe("⌘Enter")
    expect(formatShortcut("cmd-shift-enter", "darwin")).toBe("⌘⇧Enter")
    expect(formatShortcut("cmd-enter", "linux")).toBe("Ctrl+Enter")
    expect(formatShortcut("cmd-shift-enter", "win32")).toBe("Ctrl+Shift+Enter")
    expect(formatShortcut("cmd-.", "win32")).toBe("Ctrl+.")
  })

  test("renders connections & schema sidebar, editor, and results panes on macOS without in-window menu bar", () => {
    const [appearance] = createSignal<SystemAppearance>("light")
    const root = mountApp(() => <AppShell appearance={appearance} platform="darwin" />)
    try {
      expect(findByTestId(root.renderer, "app-shell")).toBeDefined()
      expect(findByTestId(root.renderer, "sidebar-pane")).toBeDefined()
      expect(findByTestId(root.renderer, "connections-section")).toBeDefined()
      expect(findByTestId(root.renderer, "schema-section")).toBeDefined()
      expect(findByTestId(root.renderer, "editor-pane")).toBeDefined()
      expect(findByTestId(root.renderer, "results-pane")).toBeDefined()
      expect(findByTestId(root.renderer, "in-window-menu-bar")).toBeUndefined()
    } finally {
      root.unmount()
    }
  })

  test("reacts to light and dark appearance changes", () => {
    const [appearance, setAppearance] = createSignal<SystemAppearance>("light")
    const root = mountApp(() => <AppShell appearance={appearance} platform="linux" />)
    try {
      const shellLight = findByTestId(root.renderer, "app-shell")
      expect(shellLight?.style.backgroundColor).toBe(LIGHT_THEME.bg)

      setAppearance("dark")
      const shellDark = findByTestId(root.renderer, "app-shell")
      expect(shellDark?.style.backgroundColor).toBe(DARK_THEME.bg)
    } finally {
      root.unmount()
    }
  })

  test("renders in-window menu bar on Linux and Windows and registers Solo application commands", () => {
    const [appearance] = createSignal<SystemAppearance>("dark")
    const root = mountApp(() => <AppShell appearance={appearance} platform="win32" />)
    try {
      const menuBar = findByTestId(root.renderer, "in-window-menu-bar")
      expect(menuBar).toBeDefined()
      const menuText = subtreeText(root.renderer, menuBar!)
      expect(menuText).toContain("File")
      expect(menuText).toContain("Query")
      expect(menuText).toContain("View")

      const labels = root.renderer.registeredCommands.map((c) => c.label)
      expect(labels).toContain("Run Statement")
      expect(labels).toContain("Run All Statements")
      expect(labels).toContain("Cancel Query")
      expect(labels).toContain("Toggle Sidebar")
    } finally {
      root.unmount()
    }
  })

  test("invokes command handlers and groups commands cleanly by menu", () => {
    const onRunStatement = vi.fn()
    const onToggleSidebar = vi.fn()
    const handlers: ShellCommandHandlers = { onRunStatement, onToggleSidebar }
    const commands = createAppCommands(handlers)
    const groups = groupCommandsByMenu(commands)

    expect(groups.map((g) => g.menu)).toEqual(["File", "Query", "View"])

    commands.find((c) => c.id === "query.runStatement")?.run()
    expect(onRunStatement).toHaveBeenCalledTimes(1)

    commands.find((c) => c.id === "view.toggleSidebar")?.run()
    expect(onToggleSidebar).toHaveBeenCalledTimes(1)
  })
})
