import type { ApplicationCommand } from "@solo/solid"

export interface ShellCommandHandlers {
  onNewConnection?: () => void
  onNewQueryTab?: () => void
  onSaveQuery?: () => void
  onSaveQueryAs?: () => void
  onNewDatabaseFile?: () => void
  onOpenDatabaseFile?: () => void
  onImportConnections?: () => void
  onBackUp?: () => void
  onImportSql?: () => void
  onGenerateData?: () => void
  onShowDiagram?: () => void
  onShowZova?: () => void
  onOpenSettings?: () => void
  onRunStatement?: () => void
  onRunAllStatements?: () => void
  onExplainStatement?: () => void
  onCancelQuery?: () => void
  onCommitTransaction?: () => void
  onRollbackTransaction?: () => void
  onOpenHistory?: () => void
  onToggleSidebar?: () => void
  onToggleResults?: () => void
}

export interface ShellCommandAvailability {
  canSaveQuery?: () => boolean
  canBackUp?: () => boolean
  canImportSql?: () => boolean
  canGenerateData?: () => boolean
  canShowDiagram?: () => boolean
  canShowZova?: () => boolean
  canRunQuery?: () => boolean
  canExplainQuery?: () => boolean
  canCancelQuery?: () => boolean
  canManageTransaction?: () => boolean
}

export interface MenuCommandGroup {
  menu: string
  commands: ApplicationCommand[]
}

export function currentPlatform(): string {
  const proc = (globalThis as { process?: { platform?: string } }).process
  return proc?.platform ?? "linux"
}

/**
 * macOS provides a native global menu bar; Linux and Windows draw menus
 * inside the window (#18).
 */
export function shouldDrawInWindowMenuBar(platform: string = currentPlatform()): boolean {
  return platform !== "darwin"
}

export function formatShortcut(shortcut: string, platform: string = currentPlatform()): string {
  const parts = shortcut.split("-")
  const isMac = platform === "darwin"

  const formatted = parts.map((part) => {
    const lower = part.toLowerCase()
    if (lower === "cmd") return isMac ? "⌘" : "Ctrl"
    if (lower === "shift") return isMac ? "⇧" : "Shift"
    if (lower === "alt" || lower === "option") return isMac ? "⌥" : "Alt"
    if (lower === "enter") return "Enter"
    if (lower.length === 1) return lower.toUpperCase()
    return part
  })

  return isMac ? formatted.join("") : formatted.join("+")
}

export function createAppCommands(
  handlers: ShellCommandHandlers = {},
  availability: ShellCommandAvailability = {},
): ApplicationCommand[] {
  const noop = () => {}

  return [
    {
      id: "file.newConnection",
      label: "New Connection",
      shortcut: "cmd-n",
      menu: "File",
      run: () => (handlers.onNewConnection ?? noop)(),
    },
    {
      id: "file.newQueryTab",
      label: "New Query Tab",
      shortcut: "cmd-t",
      menu: "File",
      run: () => (handlers.onNewQueryTab ?? noop)(),
    },
    {
      id: "file.saveQuery",
      label: "Save Query",
      shortcut: "cmd-s",
      menu: "File",
      enabled: availability.canSaveQuery ?? false,
      run: () => (handlers.onSaveQuery ?? noop)(),
    },
    {
      id: "file.saveQueryAs",
      label: "Save Query As…",
      shortcut: "cmd-shift-s",
      menu: "File",
      enabled: availability.canSaveQuery ?? false,
      run: () => (handlers.onSaveQueryAs ?? noop)(),
    },
    {
      id: "file.newDatabase",
      label: "New Database File…",
      shortcut: "cmd-shift-n",
      menu: "File",
      run: () => (handlers.onNewDatabaseFile ?? noop)(),
    },
    {
      id: "file.openDatabase",
      label: "Open Database File…",
      shortcut: "cmd-o",
      menu: "File",
      run: () => (handlers.onOpenDatabaseFile ?? noop)(),
    },
    {
      id: "file.importConnections",
      label: "Import PostgreSQL Connections…",
      menu: "File",
      run: () => (handlers.onImportConnections ?? noop)(),
    },
    {
      id: "file.backUp",
      label: "Back Up to SQL…",
      menu: "File",
      enabled: availability.canBackUp ?? false,
      run: () => (handlers.onBackUp ?? noop)(),
    },
    {
      id: "file.importSql",
      label: "Import from SQL…",
      menu: "File",
      enabled: availability.canImportSql ?? false,
      run: () => (handlers.onImportSql ?? noop)(),
    },
    {
      id: "file.generateData",
      label: "Generate Data…",
      menu: "File",
      enabled: availability.canGenerateData ?? false,
      run: () => (handlers.onGenerateData ?? noop)(),
    },
    {
      id: "file.settings",
      label: "Settings…",
      shortcut: "cmd-,",
      menu: "File",
      run: () => (handlers.onOpenSettings ?? noop)(),
    },
    {
      id: "query.runStatement",
      label: "Run Statement",
      shortcut: "cmd-enter",
      menu: "Query",
      enabled: availability.canRunQuery ?? true,
      run: () => (handlers.onRunStatement ?? noop)(),
    },
    {
      id: "query.runAll",
      label: "Run All Statements",
      shortcut: "cmd-shift-enter",
      menu: "Query",
      enabled: availability.canRunQuery ?? true,
      run: () => (handlers.onRunAllStatements ?? noop)(),
    },
    {
      id: "query.explain",
      label: "Explain Statement",
      shortcut: "cmd-shift-e",
      menu: "Query",
      enabled: availability.canExplainQuery ?? false,
      run: () => (handlers.onExplainStatement ?? noop)(),
    },
    {
      id: "query.cancel",
      label: "Cancel Query",
      shortcut: "cmd-.",
      menu: "Query",
      enabled: availability.canCancelQuery ?? false,
      run: () => (handlers.onCancelQuery ?? noop)(),
    },
    {
      id: "query.commit",
      label: "Commit Transaction",
      shortcut: "cmd-shift-c",
      menu: "Query",
      enabled: availability.canManageTransaction ?? false,
      run: () => (handlers.onCommitTransaction ?? noop)(),
    },
    {
      id: "query.rollback",
      label: "Rollback Transaction",
      shortcut: "cmd-shift-r",
      menu: "Query",
      enabled: availability.canManageTransaction ?? false,
      run: () => (handlers.onRollbackTransaction ?? noop)(),
    },
    {
      id: "view.history",
      label: "Query History…",
      shortcut: "cmd-shift-h",
      menu: "View",
      run: () => (handlers.onOpenHistory ?? noop)(),
    },
    {
      id: "view.diagram",
      label: "ER Diagram",
      menu: "View",
      enabled: availability.canShowDiagram ?? false,
      run: () => (handlers.onShowDiagram ?? noop)(),
    },
    {
      id: "view.zova",
      label: "Zova Features",
      menu: "View",
      enabled: availability.canShowZova ?? false,
      run: () => (handlers.onShowZova ?? noop)(),
    },
    {
      id: "view.toggleSidebar",
      label: "Toggle Sidebar",
      shortcut: "cmd-b",
      menu: "View",
      run: () => (handlers.onToggleSidebar ?? noop)(),
    },
    {
      id: "view.toggleResults",
      label: "Toggle Results",
      shortcut: "cmd-j",
      menu: "View",
      run: () => (handlers.onToggleResults ?? noop)(),
    },
  ]
}

export function groupCommandsByMenu(commands: readonly ApplicationCommand[]): MenuCommandGroup[] {
  const byMenu = new Map<string, ApplicationCommand[]>()
  for (const command of commands) {
    if (!command.menu) continue
    const list = byMenu.get(command.menu) ?? []
    list.push(command)
    byMenu.set(command.menu, list)
  }
  return [...byMenu.entries()].map(([menu, list]) => ({ menu, commands: list }))
}
