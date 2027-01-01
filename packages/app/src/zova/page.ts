import type { DiagramModel } from "../diagram/diagram"

/** Gets a page again each time it is shown. */
export type PageLoader = () => Promise<ToolPage>

export interface ToolField {
  readonly name: string
  readonly label: string
  /** "text" by default. The kinds of file and "folder" have a button that asks for a path. */
  readonly kind?: "text" | "choice" | "openFile" | "saveFile" | "folder"
  readonly choices?: readonly { value: string; label: string }[]
  /** What it starts with. */
  readonly value?: string
  readonly placeholder?: string
  /** It may stay empty. */
  readonly optional?: boolean
}

export type FieldValues = Readonly<Record<string, string>>

export interface ActionControl {
  readonly signal: AbortSignal
  progress(text: string): void
}

export interface ToolAction {
  /** For locators. */
  readonly id: string
  readonly label: string
  readonly kind?: "primary" | "danger"
  /** Asked for in a dialog before it runs. */
  readonly fields?: readonly ToolField[]
  /** Shown above the fields. */
  readonly note?: string
  /** Whether it can be stopped while it runs. */
  readonly canStop?: boolean
  /** Left out of a page that cannot change the database. */
  readonly writes?: boolean
  confirm?(values: FieldValues): { message: string; detail: string; button: string }
  /**
   * Gives the page to open next, or a message about what it did. `back` also leaves the page, for
   * an action that deleted what it shows.
   */
  run(values: FieldValues, control: ActionControl): Promise<PageLoader | string | { back: string } | void>
}

export interface ToolRow {
  readonly id: string
  readonly cells: readonly string[]
  readonly open?: PageLoader
  readonly actions?: readonly ToolAction[]
}

export interface ToolList {
  readonly title?: string
  readonly columns: readonly string[]
  /** How much room each column gets, compared to the others. */
  readonly widths?: readonly number[]
  readonly rows: readonly ToolRow[]
  /** Shown when there are no rows. */
  readonly empty: string
  readonly next?: PageLoader
}

/** What the Zova pane shows at a time. */
export interface ToolPage {
  readonly title: string
  readonly notes?: readonly string[]
  /** Something that needs attention. */
  readonly warnings?: readonly string[]
  readonly facts?: readonly (readonly [label: string, value: string])[]
  readonly actions?: readonly ToolAction[]
  readonly lists?: readonly ToolList[]
  readonly text?: string
  /** The path of an image. */
  readonly image?: string
  /** Called once the page is no longer shown. */
  dispose?(): void
  /** Takes the room that the rest of the page leaves. */
  readonly graph?: { readonly model: DiagramModel; readonly summary: string }
}

/** Reads a whole number that is at least 1. */
export function readCount(text: string, label: string): number {
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`"${label}" must be a whole number from 1.`)
  return value
}
