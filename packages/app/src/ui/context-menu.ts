import { createContextMenu, type ContextMenuItem, type EventPayload } from "@solo/solid"

export interface MenuAction {
  id: string
  label: string
  disabled?: boolean
  run: () => void
}

/** Shows a menu at the event. A line separates the sections; an empty section is left out. */
export function showMenu(event: EventPayload, sections: readonly (readonly MenuAction[])[]): void {
  const filled = sections.filter((section) => section.length > 0)
  const actions = filled.flat()
  if (actions.length === 0) return
  const items = filled.flatMap((section, index): ContextMenuItem[] => [
    ...(index > 0 ? [{ type: "separator" as const }] : []),
    ...section.map(({ id, label, disabled }) => ({ id, label, ...(disabled ? { disabled } : {}) })),
  ])
  const menu = createContextMenu(items, (id) => actions.find((action) => action.id === id)?.run())
  void menu
    .show(event)
    .catch((error) => console.error("Failed to open a context menu:", error))
    .finally(() => menu.dispose())
}

/** A mouse-down handler that opens a menu on a right-click. */
export function onRightClick(sections: () => readonly (readonly MenuAction[])[]) {
  return (event: EventPayload) => {
    if (event.button === 2) showMenu(event, sections())
  }
}
