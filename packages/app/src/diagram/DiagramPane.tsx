import { createMemo, createSignal, Show, type Accessor } from "solid-js"
import {
  registerApplicationCommand,
  Select,
  Text,
  View,
  writeClipboardText,
  type EventPayload,
} from "@solo/solid"
import type { TableRef } from "../schema/table-query"
import { formatShortcut } from "../shell/commands"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { showMenu, type MenuAction } from "../ui/context-menu"
import { ActionButton, IconButton, Notice, ONE_LINE, TextField } from "../ui/controls"
import type { DiagramView } from "../workspace/workspace"
import {
  anchorY,
  centreOn,
  drawDiagram,
  findIn,
  fitViewport,
  keysOnly,
  layOut,
  linkAt,
  linkedTo,
  linkText,
  NO_FOCUS,
  tableAt,
  toDiagram,
  zoomAt,
  type DiagramFocus,
  type DiagramModel,
  type DiagramPlace,
  type Point,
  type Positions,
  type Viewport,
} from "./diagram"
import { DiagramPanel, type InspectTable } from "./DiagramPanel"

const ZOOM_STEP = 1.25
/** How far a line of a mouse wheel moves the diagram. */
const WHEEL_LINE = 40
/** How close to a link the pointer has to be, in pixels. */
const LINK_REACH = 6

/** What a diagram of tables offers, which one of a graph does not. */
export interface TableTools {
  /** Whether the field to find something is open. */
  finding: Accessor<boolean>
  setFinding: (open: boolean) => void
  inspect: InspectTable
  onOpen: (table: TableRef) => void
}

export function DiagramCanvas(props: {
  model: DiagramModel
  /** What is in it, in a few words. */
  summary: string
  tools?: TableTools
  theme: Accessor<ShellTheme>
}) {
  /** Which part of the diagram shows: only the tables linked to one, and only the key columns. */
  const [part, setPart] = createSignal<{ linkedTo: string | null; keys: boolean }>({ linkedTo: null, keys: false })
  const modelOf = ({ linkedTo: table, keys }: ReturnType<typeof part>): DiagramModel => {
    const model = table === null ? props.model : linkedTo(props.model, table)
    return keys ? keysOnly(model) : model
  }
  const model = createMemo(() => modelOf(part()))
  const [positions, setPositions] = createSignal<Positions>(layOut(props.model))
  /** Where all tables were, while only some of them show. */
  let before: Positions | null = null
  const [focus, setFocus] = createSignal<DiagramFocus>(NO_FOCUS)
  const [wanted, setWanted] = createSignal("")
  const found = createMemo(() => findIn(props.model, wanted()))
  const [foundAt, setFoundAt] = createSignal(0)
  const [size, setSize] = createSignal({ width: 0, height: 0 })
  /** `null` until the person moves the diagram, which fits the pane until then. */
  const [moved, setMoved] = createSignal<Viewport | null>(null)
  const view = createMemo(() => moved() ?? fitViewport(model(), positions(), size()))
  let origin: Point = { x: 0, y: 0 }
  let drag: { table: string | null; from: Point; start: Point; view: Viewport } | null = null

  const inPane = (event: EventPayload): Point => ({
    x: (event.x ?? 0) - origin.x,
    y: (event.y ?? 0) - origin.y,
  })
  const centre = (): Point => ({ x: size().width / 2, y: size().height / 2 })
  const zoomBy = (factor: number, at = centre()) => setMoved(zoomAt(view(), at, factor))

  const fit = () => setMoved(null)
  const arrange = () => {
    setPositions(layOut(model()))
    fit()
  }

  function showPart(next: ReturnType<typeof part>) {
    const now = part()
    const shown = modelOf(next)
    if (next.keys !== now.keys) before = null
    else if (now.linkedTo === null) before = positions()
    setPositions(next.linkedTo === null && before ? before : layOut(shown))
    setPart(next)
    fit()
  }
  const showAll = () => showPart({ ...part(), linkedTo: null })
  function showLinked(table: string) {
    setFocus({ ...NO_FOCUS, table })
    showPart({ ...part(), linkedTo: table })
  }

  /** Moves the diagram to a table or column and chooses it. */
  function goTo({ table: name, column }: DiagramPlace) {
    let shown = model()
    let places = positions()
    if (!shown.tables.some((table) => table.name === name)) {
      showAll()
      const all = { ...part(), linkedTo: null }
      shown = modelOf(all)
      places = before ?? layOut(shown)
    }
    const table = shown.tables.find((table) => table.name === name)!
    const { x, y } = places[name]!
    const middle = column === null ? y + table.height / 2 : anchorY(table, y, column)
    setMoved(centreOn(view(), size(), { x: x + table.width / 2, y: middle }))
    setFocus({ ...NO_FOCUS, table: name, column })
  }

  function find(text: string) {
    setWanted(text)
    setFoundAt(0)
    const [first] = findIn(props.model, text)
    if (first) goTo(first)
  }
  function findNext() {
    if (found().length === 0) return
    const next = (foundAt() + 1) % found().length
    setFoundAt(next)
    goTo(found()[next]!)
  }
  const foundText = () => {
    if (wanted().trim() === "") return "Type a part of a table or column name"
    const place = found()[foundAt()]
    if (!place) return "Nothing found"
    const name = place.column === null ? place.table : `${place.table}.${place.column}`
    return `${foundAt() + 1} of ${found().length}: ${name}`
  }

  const open = (name: string) => {
    const source = props.model.tables.find((table) => table.name === name)?.source
    if (source) props.tools?.onOpen({ ...source, kind: "table" })
  }
  const summary = () => {
    const link = focus().hovered ?? focus().link
    if (link) return linkText(link)
    const near = part().linkedTo
    return near === null ? props.summary : `Only ${near} and the tables linked to it`
  }
  const menu = (table: string | null): MenuAction[][] =>
    table === null
      ? [
          [
            { id: "diagram.fit", label: "Fit", run: fit },
            { id: "diagram.arrange", label: "Arrange again", run: arrange },
            ...(part().linkedTo === null
              ? []
              : [{ id: "diagram.all", label: "Show all tables", run: showAll }]),
          ],
        ]
      : [
          props.tools
            ? [
                { id: "diagram.open", label: "Open", run: () => open(table) },
                {
                  id: "diagram.linked",
                  label: "Only linked tables",
                  run: () => showLinked(table),
                },
              ]
            : [],
          [{ id: "diagram.copyName", label: "Copy name", run: () => writeClipboardText(table) }],
        ]

  return (
    <View style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}>
      <Show when={props.tools?.finding()}>
        {/* Takes the focus when it opens, and gives it back when it closes. */}
        <View
          trapFocus
          style={{
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
            height: 42,
            flexShrink: 0,
            gap: 10,
            paddingLeft: 14,
            paddingRight: 10,
            borderBottomWidth: 1,
            borderColor: props.theme().border,
          }}
        >
          <View style={{ display: "flex", width: 260, flexShrink: 0 }}>
            <TextField
              theme={props.theme}
              testId="diagram-find"
              value={wanted()}
              placeholder="Find a table or column"
              onChange={find}
              onSubmit={findNext}
            />
          </View>
          <Text
            testId="diagram-found"
            style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 12, color: props.theme().textMuted }}
          >
            {foundText()}
          </Text>
          <ActionButton theme={props.theme} testId="diagram-find-next" label="Next" onClick={findNext} />
          <IconButton
            theme={props.theme}
            testId="diagram-find-close"
            icon="close"
            label="Stop finding"
            onClick={() => props.tools?.setFinding(false)}
          />
        </View>
      </Show>
      <View style={{ display: "flex", flexDirection: "row", flexGrow: 1, height: 0, minHeight: 0 }}>
        <View
          testId="diagram-canvas"
          pointerCapture
          onMouseDown={(event) => {
            const from = inPane(event)
            const at = toDiagram(view(), from)
            const table = tableAt(model(), positions(), at)
            if (event.button === 2) showMenu(event, menu(table))
            if (event.button !== 0) return
            const link = table === null ? linkAt(model(), positions(), at, LINK_REACH / view().zoom) : null
            // A double click must not start reading the table again.
            if (table === null || table !== focus().table) setFocus({ ...NO_FOCUS, table, link })
            drag = { table, from, start: table ? positions()[table]! : from, view: view() }
            // The view stays while a table moves, even where the diagram would fit otherwise.
            setMoved(drag.view)
          }}
          onMouseUp={(event) => {
            const table = drag?.table
            drag = null
            if (table && event.button === 0 && event.clickCount === 2) open(table)
          }}
          {...({
            onMouseMove: (event: EventPayload) => {
              // A move without the left button down ends a drag released elsewhere.
              if (event.pressedButton !== 0) drag = null
              const now = inPane(event)
              if (!drag) {
                const at = toDiagram(view(), now)
                const hovered =
                  tableAt(model(), positions(), at) === null
                    ? linkAt(model(), positions(), at, LINK_REACH / view().zoom)
                    : null
                if (hovered !== focus().hovered) setFocus((focus) => ({ ...focus, hovered }))
                return
              }
              const by = {
                x: (now.x - drag.from.x) / drag.view.zoom,
                y: (now.y - drag.from.y) / drag.view.zoom,
              }
              const { table, start, view: from } = drag
              if (table) {
                setPositions((all) => ({ ...all, [table]: { x: start.x + by.x, y: start.y + by.y } }))
              } else setMoved({ ...from, x: from.x - by.x, y: from.y - by.y })
            },
            onMouseLeave: () => {
              if (focus().hovered) setFocus((focus) => ({ ...focus, hovered: null }))
            },
            onScroll: (event: EventPayload) => {
              const unit = event.precise ? 1 : WHEEL_LINE
              const x = (event.deltaX ?? 0) * unit
              const y = (event.deltaY ?? 0) * unit
              if (event.modifiers?.cmd || event.modifiers?.ctrl) {
                zoomBy(Math.exp(y / 200), inPane(event))
              } else setMoved({ ...view(), x: view().x - x / view().zoom, y: view().y - y / view().zoom })
            },
            onLayout: (event: EventPayload) => {
              origin = { x: event.x ?? 0, y: event.y ?? 0 }
              setSize({ width: event.width ?? 0, height: event.height ?? 0 })
            },
          } as Record<string, unknown>)}
          style={{ display: "flex", flexGrow: 1, width: 0, minWidth: 0, overflow: "hidden" }}
        >
          <canvas
            commands={
              size().width === 0
                ? []
                : drawDiagram(model(), positions(), view(), size(), focus(), props.theme())
            }
            style={{ width: "100%", height: "100%" }}
          />
        </View>
        <Show when={props.tools}>
          <DiagramPanel
            theme={props.theme}
            model={props.model}
            table={focus().table}
            inspect={props.tools!.inspect}
            onGo={(table) => goTo({ table, column: null })}
            onOpen={open}
            onOnlyLinked={showLinked}
            onClose={() => setFocus(NO_FOCUS)}
          />
        </Show>
      </View>
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          height: 40,
          flexShrink: 0,
          gap: 6,
          paddingLeft: 14,
          paddingRight: 10,
          borderTopWidth: 1,
          borderColor: props.theme().border,
        }}
      >
        <Text
          testId="diagram-summary"
          style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 12, color: props.theme().textMuted }}
        >
          {summary()}
        </Text>
        <Show when={part().linkedTo !== null}>
          <ActionButton theme={props.theme} testId="diagram-show-all" label="Show all tables" onClick={showAll} />
        </Show>
        <Show when={props.tools}>
          <ActionButton
            theme={props.theme}
            testId="diagram-find-open"
            label="Find"
            hint={formatShortcut("cmd-f")}
            onClick={() => props.tools?.setFinding(true)}
          />
          <ActionButton
            theme={props.theme}
            testId="diagram-keys"
            label={part().keys ? "All columns" : "Keys only"}
            onClick={() => showPart({ ...part(), keys: !part().keys })}
          />
        </Show>
        <ActionButton
          theme={props.theme}
          testId="diagram-arrange"
          label="Arrange again"
          onClick={arrange}
        />
        <ActionButton theme={props.theme} testId="diagram-fit" label="Fit" onClick={fit} />
        <ActionButton theme={props.theme} testId="diagram-zoom-out" label="−" onClick={() => zoomBy(1 / ZOOM_STEP)} />
        <Text
          testId="diagram-zoom"
          style={{ width: 40, textAlign: "center", fontSize: 12, color: props.theme().text }}
        >
          {`${Math.round(view().zoom * 100)}%`}
        </Text>
        <ActionButton theme={props.theme} testId="diagram-zoom-in" label="+" onClick={() => zoomBy(ZOOM_STEP)} />
      </View>
    </View>
  )
}

export interface DiagramPaneProps {
  diagram: DiagramView
  onSchema: (schema: string) => void
  /** Shows the rows of a table. */
  onOpen: (table: TableRef) => void
  inspect: InspectTable
  onClose: () => void
  theme: Accessor<ShellTheme>
}

/** A schema's tables and the links between them. It takes the place of the editor. */
export function DiagramPane(props: DiagramPaneProps) {
  const model = () => (props.diagram.status.kind === "ready" ? props.diagram.status.model : null)
  const [finding, setFinding] = createSignal(false)
  registerApplicationCommand({
    id: "view.findInDiagram",
    label: "Find in Diagram",
    shortcut: "cmd-f",
    menu: "View",
    enabled: () => Boolean(model()?.tables.length),
    run: () => setFinding(true),
  })
  const message = (text: string) => (
    <Text style={{ padding: 14, fontSize: 13, color: props.theme().textMuted }}>{text}</Text>
  )
  return (
    // Takes the focus, so that typing does not change the hidden editor's text.
    <View
      testId="diagram"
      trapFocus
      onKeyDown={(event) => {
        if (event.key !== "escape") return
        if (finding()) setFinding(false)
        else props.onClose()
      }}
      style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}
    >
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          height: 40,
          flexShrink: 0,
          gap: 8,
          paddingLeft: 14,
          paddingRight: 10,
          backgroundColor: props.theme().sidebarBg,
          borderBottomWidth: 1,
          borderColor: props.theme().border,
        }}
      >
        <Text style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 13, fontWeight: 600, color: props.theme().text }}>
          {`Diagram of ${props.diagram.schema || props.diagram.connectionName}`}
        </Text>
        <Show when={props.diagram.schemas.length > 1}>
          <View style={{ width: 200, flexShrink: 0 }}>
            <Select
              testId="diagram-schema"
              options={props.diagram.schemas.map((name) => ({ value: name, label: name }))}
              value={props.diagram.schema}
              onChange={(value) => props.onSchema(value as string)}
              theme={soloTheme(props.theme())}
            />
          </View>
        </Show>
        <IconButton
          theme={props.theme}
          testId="diagram-close"
          icon="close"
          label="Close the diagram"
          onClick={() => props.onClose()}
        />
      </View>
      <Show when={props.diagram.status.kind === "loading"}>{message("Loading tables…")}</Show>
      <Show when={props.diagram.status.kind === "failed"}>
        <Notice
          theme={props.theme}
          testId="diagram-error"
          text={props.diagram.status.kind === "failed" ? props.diagram.status.message : ""}
        />
      </Show>
      <Show when={model()?.tables.length === 0}>{message("This schema has no tables.")}</Show>
      {/* Keyed, so another schema starts with its own layout. */}
      <Show when={model()?.tables.length ? model() : null} keyed>
        {(shown: DiagramModel) => (
          <DiagramCanvas
            model={shown}
            summary={`${shown.tables.length} tables, ${shown.links.length} links`}
            tools={{ finding, setFinding, inspect: props.inspect, onOpen: props.onOpen }}
            theme={props.theme}
          />
        )}
      </Show>
    </View>
  )
}
