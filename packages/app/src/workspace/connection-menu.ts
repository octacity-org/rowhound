import type { SavedConnection } from "../connections/store"
import type { MenuAction } from "../ui/context-menu"
import type { Workspace } from "./workspace"

/** What a saved connection's menu does with its database. Each item connects first if needed. */
export function connectionMenu(workspace: Workspace, saved: SavedConnection): MenuAction[][] {
  const open = workspace.tabs().some((tab) => tab.connection.saved.id === saved.id)
  const action = (id: string, label: string, run: () => unknown, disabled = false): MenuAction => ({
    id: `connection.${id}`,
    label,
    disabled,
    run: () => void workspace.withConnection(saved, run),
  })
  return [
    open
      ? [
          action("newTab", "New query tab", () => workspace.newTab()),
          {
            id: "connection.disconnect",
            label: "Disconnect",
            run: () => void workspace.disconnect(saved),
          },
        ]
      : [{ id: "connection.connect", label: "Connect", run: () => void workspace.connect(saved) }],
    [
      action("diagram", "Show diagram", () => workspace.openDiagram()),
      ...(saved.driverId === "zova"
        ? [action("zova", "Show Zova features", () => workspace.openZova())]
        : []),
      action("backUp", "Back up to SQL…", () => workspace.openBackup()),
      action("import", "Import SQL…", () => workspace.openImport(), saved.readOnly),
      action("generate", "Generate data…", () => workspace.openGenerate(), saved.readOnly),
    ],
  ]
}
