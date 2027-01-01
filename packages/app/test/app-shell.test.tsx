import { describe, expect, test, vi } from "vitest"
import { createSignal } from "solid-js"
import { Text, type ApplicationCommand, type SystemAppearance } from "@solo/solid"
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

/** The commands registered last: the mock renderer cannot run them itself. */
const commands = vi.hoisted(() => new Map<string, ApplicationCommand>())

vi.mock("@solo/solid", async (original) => {
  const solo = await original<typeof import("@solo/solid")>()
  return {
    ...solo,
    registerApplicationCommand: (command: ApplicationCommand) => {
      commands.set(command.id, command)
      return solo.registerApplicationCommand(command)
    },
  }
})

const toggleSidebar = () => commands.get("view.toggleSidebar")!.run()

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
    expect(formatShortcut("cmd-s", "darwin")).toBe("⌘S")
    expect(formatShortcut("cmd-shift-s", "darwin")).toBe("⌘⇧S")
    expect(formatShortcut("cmd-enter", "linux")).toBe("Ctrl+Enter")
    expect(formatShortcut("cmd-shift-enter", "win32")).toBe("Ctrl+Shift+Enter")
    expect(formatShortcut("cmd-s", "win32")).toBe("Ctrl+S")
    expect(formatShortcut("cmd-shift-s", "win32")).toBe("Ctrl+Shift+S")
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

  test("keeps the logo and the connections when the sidebar is closed", () => {
    const [appearance] = createSignal<SystemAppearance>("dark")
    const root = mountApp(() => (
      <AppShell
        appearance={appearance}
        platform="darwin"
        connections={(compact) => <Text>{compact() ? "logos" : "names"}</Text>}
      />
    ))
    const connections = () =>
      subtreeText(root.renderer, findByTestId(root.renderer, "connections-section")!)
    try {
      expect(connections()).toBe("names")
      const width = findByTestId(root.renderer, "sidebar-pane")?.style.width as number

      toggleSidebar()
      expect(findByTestId(root.renderer, "sidebar-toggle")).toBeDefined()
      expect(connections()).toBe("logos")
      expect(findByTestId(root.renderer, "schema-section")).toBeUndefined()
      expect(findByTestId(root.renderer, "sidebar-pane")?.style.width).toBeLessThan(width)

      toggleSidebar()
      expect(connections()).toBe("names")
    } finally {
      root.unmount()
    }
  })

  test("leaves room for the macOS window buttons, except in full screen", () => {
    const [appearance] = createSignal<SystemAppearance>("dark")
    const [fullscreen, setFullscreen] = createSignal(false)
    const root = mountApp(() => (
      <AppShell appearance={appearance} platform="darwin" fullscreen={fullscreen} />
    ))
    const strip = () => findByTestId(root.renderer, "window-buttons")
    const width = () => findByTestId(root.renderer, "sidebar-pane")?.style.width as number
    try {
      toggleSidebar()
      expect(strip()).toBeDefined()
      const windowed = width()

      setFullscreen(true)
      expect(strip()).toBeUndefined()
      expect(width()).toBeLessThan(windowed)

      setFullscreen(false)
      expect(strip()).toBeDefined()
      expect(width()).toBe(windowed)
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
      expect(labels).toContain("Save Query")
      expect(labels).toContain("Save Query As…")
      expect(labels).toContain("Run Statement")
      expect(labels).toContain("Run All Statements")
      expect(labels).toContain("Cancel Query")
      expect(labels).toContain("Toggle Sidebar")
    } finally {
      root.unmount()
    }
  })

  test("invokes command handlers and groups commands cleanly by menu", () => {
    const onSaveQuery = vi.fn()
    const onSaveQueryAs = vi.fn()
    const onRunStatement = vi.fn()
    const onToggleSidebar = vi.fn()
    const handlers: ShellCommandHandlers = {
      onSaveQuery,
      onSaveQueryAs,
      onRunStatement,
      onToggleSidebar,
    }
    const commands = createAppCommands(handlers, { canSaveQuery: () => true })
    const groups = groupCommandsByMenu(commands)

    expect(groups.map((g) => g.menu)).toEqual(["File", "Query", "View"])

    const saveCmd = commands.find((c) => c.id === "file.saveQuery")
    expect(saveCmd?.shortcut).toBe("cmd-s")
    expect(saveCmd?.menu).toBe("File")
    saveCmd?.run()
    expect(onSaveQuery).toHaveBeenCalledTimes(1)

    const saveAsCmd = commands.find((c) => c.id === "file.saveQueryAs")
    expect(saveAsCmd?.shortcut).toBe("cmd-shift-s")
    expect(saveAsCmd?.menu).toBe("File")
    saveAsCmd?.run()
    expect(onSaveQueryAs).toHaveBeenCalledTimes(1)

    commands.find((c) => c.id === "query.runStatement")?.run()
    expect(onRunStatement).toHaveBeenCalledTimes(1)

    commands.find((c) => c.id === "view.toggleSidebar")?.run()
    expect(onToggleSidebar).toHaveBeenCalledTimes(1)
  })
})
