import { createMemo, createSignal, onCleanup, Show, type Accessor } from "solid-js"
import type { CompletionContext, SyntaxErrorSpan } from "@rowhound/sql-syntax"
import { Text, View, type EventPayload, type TextareaController } from "@solo/solid"
import { MONO_FONT, soloTheme, type ShellTheme } from "../shell/theme"
import type { QueryTab } from "../workspace/workspace"
import { showMenu, type MenuAction } from "../ui/context-menu"
import { completionItems, loadNames } from "./completion"
import { CompletionList } from "./CompletionList"
import { editMenu } from "./edit-menu"
import type { HighlightUpdate } from "./highlight"
import { driverChecksSyntax, findDriverSyntaxError, findSyntaxError } from "./syntax-error"

/** How long typing must pause before the statement at the caret is checked. */
const SYNTAX_CHECK_DELAY_MS = 400

const COMPLETION_SHORTCUT = "ctrl-space"

/** A place in the script to complete, and where its list opens. */
interface CompletionRequest {
  context: CompletionContext
  revision: number
  position: { x: number; y: number }
}

export interface SqlEditorProps {
  tab: QueryTab
  /** What the menu offers after the edit actions. */
  menuActions?: () => MenuAction[][]
  theme: Accessor<ShellTheme>
}

export function SqlEditor(props: SqlEditorProps) {
  const tab = props.tab
  const [error, setError] = createSignal<SyntaxErrorSpan | null>(null)
  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const { schema, driver } = tab.connection
  const [request, setRequest] = createSignal<CompletionRequest | null>(null)
  const [selected, setSelected] = createSignal(0)
  const items = createMemo(() => {
    const asked = request()
    return asked ? completionItems(asked.context, driver.dialect, schema.state()) : []
  })
  /** The revision whose typing should show or update the list, once the caret is drawn. */
  let typedRevision: number | null = null
  let caret: EventPayload["caret"]

  function closeCompletion() {
    setRequest(null)
  }

  /** Lists what fits at the caret. Typing asks only for a word or after a dot. */
  function complete(offset: number, asked: boolean) {
    const context = tab.highlighter.document.completionContext(offset)
    if (!caret || !context || (!asked && !context.prefix && context.qualifier === null)) {
      closeCompletion()
      return
    }
    const previous = request()
    const sameWord = previous !== null && previous.context.from === context.from
    setRequest({
      context,
      revision,
      position: sameWord ? previous.position : { x: caret.x, y: caret.y + caret.height + 4 },
    })
    setSelected(0)
    void loadNames(context, driver.dialect, schema)
  }

  function handleSelectionChange(event: EventPayload) {
    caret = event.caret
    const selection = event.selections?.at(-1)
    const typed = typedRevision !== null && typedRevision === event.revision
    typedRevision = null
    if (typed && selection && selection.anchor === selection.head) complete(selection.head, false)
    else closeCompletion()
  }

  /** Inserts the item. Returns false if the script already has it, so that Enter still adds a line. */
  function accept(index: number): boolean {
    const asked = request()
    const item = items()[index]
    closeCompletion()
    if (!asked || !item || !tab.editor) return false
    const { from: start, to: end } = asked.context
    const script = tab.highlighter.document.text
    const text = script[end] === "(" ? item.text.replace(/\($/, "") : item.text
    if (script.slice(start, end) === text) return false
    const caretAfter = start + text.length
    // A rejected edit means the text there changed meanwhile, so the item no longer fits.
    tab.editor.applyEdits(asked.revision, [{ start, end, text }], {
      selections: [{ anchor: caretAfter, head: caretAfter }],
    })
    return true
  }

  /** Handles a key while the list is open. Returns whether the key is used up. */
  function handleCompletionKey(key: string | undefined): boolean {
    const count = items().length
    if (count === 0) return false
    if (key === "down") setSelected((index) => (index + 1) % count)
    else if (key === "up") setSelected((index) => (index + count - 1) % count)
    else if (key === "escape") closeCompletion()
    else if (key === "enter" || key === "tab") return accept(Math.min(selected(), count - 1))
    else return false
    return true
  }

  function paint(update: HighlightUpdate | null) {
    if (update) tab.editor?.setHighlights(revision, update.highlights, { range: update.range })
  }

  function checkSyntax() {
    const caret = tab.editor?.getSelections().at(-1)?.head ?? 0
    const { document } = tab.highlighter
    if (!driverChecksSyntax(tab.connection)) {
      showError(findSyntaxError(document, caret))
      return
    }
    if (tab.view().session.state !== "ready") return
    const checked = revision
    void findDriverSyntaxError(tab.connection, document, caret).then(
      (found) => {
        if (checked === revision && tab.editor) showError(found)
      },
      () => {}, // Running the statement shows what is wrong with the connection.
    )
  }

  function showError(found: SyntaxErrorSpan | null) {
    paint(tab.highlighter.setError(found))
    setError(found)
  }

  function handleChange(event: EventPayload) {
    revision = event.revision ?? revision
    paint(tab.highlighter.edit(event.edits ?? []))
    setError(null)
    const text = event.edits?.at(-1)?.text ?? ""
    // Deleting updates an open list but opens none.
    const continues = /[\p{L}\p{N}_$.]$/u.test(text) || (text === "" && request() !== null)
    typedRevision = event.origin === "user" && continues ? revision : null
    clearTimeout(timer)
    timer = setTimeout(checkSyntax, SYNTAX_CHECK_DELAY_MS)
  }

  /** Solo's textarea submits on Enter and moves the focus on Tab; a script needs both as text. */
  function handleKeyDown(event: EventPayload) {
    if (event.key === "space" && event.modifiers?.ctrl) {
      const selection = tab.editor?.getSelections().at(-1)
      if (selection) complete(selection.head, true)
      return
    }
    if (handleCompletionKey(event.key)) return
    const text = event.key === "enter" ? "\n" : event.key === "tab" ? "  " : null
    const editor = tab.editor
    const selection = editor?.getSelections().at(-1)
    if (text === null || !editor || !selection) return
    const start = Math.min(selection.anchor, selection.head)
    const end = Math.max(selection.anchor, selection.head)
    const caret = start + text.length
    editor.applyEdits(editor.revision(), [{ start, end, text }], {
      selections: [{ anchor: caret, head: caret }],
    })
    editor.setSelections([{ anchor: caret, head: caret }], { reveal: true })
  }

  onCleanup(() => {
    clearTimeout(timer)
    tab.editor = null
  })

  return (
    <View
      testId={`sql-editor-pane-${tab.id}`}
      onMouseDown={(event) => {
        if (event.button === 2 && tab.editor) {
          showMenu(event, [editMenu(tab.editor), ...(props.menuActions?.() ?? [])])
        }
      }}
      style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}
    >
      <textarea
        testId={`sql-editor-${tab.id}`}
        ref={(controller: TextareaController) => {
          tab.editor = controller
        }}
        placeholder="Write SQL here"
        captureKeys={
          items().length > 0
            ? ["enter", "tab", COMPLETION_SHORTCUT, "up", "down", "escape"]
            : ["enter", "tab", COMPLETION_SHORTCUT]
        }
        onChange={handleChange}
        onSelectionChange={handleSelectionChange}
        onBlur={closeCompletion}
        onKeyDown={handleKeyDown}
        theme={soloTheme(props.theme())}
        style={{
          flexGrow: 1,
          height: 0,
          minHeight: 0,
          fontFamily: MONO_FONT,
          fontSize: 13,
          lineHeight: 20,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 10,
          paddingBottom: 10,
          color: props.theme().text,
        }}
      />
      <Show when={items().length > 0}>
        <CompletionList
          theme={props.theme}
          items={items()}
          selected={Math.min(selected(), items().length - 1)}
          position={request()!.position}
          onAccept={accept}
          onClose={closeCompletion}
        />
      </Show>
      <Show when={error()}>
        <Text
          testId="syntax-error"
          style={{
            fontSize: 12,
            color: props.theme().danger,
            flexShrink: 0,
            paddingLeft: 14,
            paddingRight: 14,
            paddingBottom: 6,
            lineClamp: 2,
          }}
        >
          {error()?.message}
        </Text>
      </Show>
    </View>
  )
}
