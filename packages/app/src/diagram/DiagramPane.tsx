import { createMemo, createSignal, Show, type Accessor } from "solid-js"
import { Select, Text, View, writeClipboardText, type EventPayload } from "@solo/solid"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { showMenu, type MenuAction } from "../ui/context-menu"
import { ActionButton, IconButton, Notice, ONE_LINE } from "../ui/controls"
import type { DiagramView } from "../workspace/workspace"
import {
  drawDiagram,
  fitViewport,
  layOut,
  tableAt,
  toDiagram,
  zoomAt,
  type DiagramModel,
  type Point,
  type Positions,
  type Viewport,
} from "./diagram"

const ZOOM_STEP = 1.25
/** How far a line of a mouse wheel moves the diagram. */
const WHEEL_LINE = 40

export function DiagramCanvas(props: {
  model: DiagramModel
  /** What is in it, in a few words. */
  summary: string
  /** What a table's menu offers besides copying its name. */
  tableActions?: (table: string) => MenuAction[]
  theme: Accessor<ShellTheme>
}) {
  const start = layOut(props.model)
  const [positions, setPositions] = createSignal<Positions>(start)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [size, setSize] = createSignal({ width: 0, height: 0 })
  /** `null` until the person moves the diagram, which fits the pane until then. */
  const [moved, setMoved] = createSignal<Viewport | null>(null)
  const view = createMemo(() => moved() ?? fitViewport(props.model, positions(), size()))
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
    setPositions(start)
    fit()
  }
  const menu = (table: string | null): MenuAction[][] =>
    table === null
      ? [
          [
            { id: "diagram.fit", label: "Fit", run: fit },
            { id: "diagram.arrange", label: "Arrange again", run: arrange },
          ],
        ]
      : [
          props.tableActions?.(table) ?? [],
          [{ id: "diagram.copyName", label: "Copy name", run: () => writeClipboardText(table) }],
        ]

  return (
    <View style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}>
      <View
        testId="diagram-canvas"
        pointerCapture
        onMouseDown={(event) => {
          const from = inPane(event)
          const table = tableAt(props.model, positions(), toDiagram(view(), from))
          if (event.button === 2) showMenu(event, menu(table))
          if (event.button !== 0) return
          setSelected(table)
          drag = { table, from, start: table ? positions()[table]! : from, view: view() }
          // The view stays while a table moves, even where the diagram would fit otherwise.
          setMoved(drag.view)
        }}
        onMouseUp={() => {
          drag = null
        }}
        {...({
          onMouseMove: (event: EventPayload) => {
            // A move without the left button down ends a drag released elsewhere.
            if (event.pressedButton !== 0) drag = null
            if (!drag) return
            const now = inPane(event)
            const by = {
              x: (now.x - drag.from.x) / drag.view.zoom,
              y: (now.y - drag.from.y) / drag.view.zoom,
            }
            const { table, start, view } = drag
            if (table) {
              setPositions((all) => ({ ...all, [table]: { x: start.x + by.x, y: start.y + by.y } }))
            } else setMoved({ ...view, x: view.x - by.x, y: view.y - by.y })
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
        style={{ display: "flex", flexGrow: 1, height: 0, minHeight: 0, overflow: "hidden" }}
      >
        <canvas
          commands={
            size().width === 0
              ? []
              : drawDiagram(props.model, positions(), view(), size(), selected(), props.theme())
          }
          style={{ width: "100%", height: "100%" }}
        />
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
        <Text style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 12, color: props.theme().textMuted }}>
          {props.summary}
        </Text>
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
  onSelectTop100: (table: string) => void
  onClose: () => void
  theme: Accessor<ShellTheme>
}

/** A schema's tables and the links between them. It takes the place of the editor. */
export function DiagramPane(props: DiagramPaneProps) {
  const model = () => (props.diagram.status.kind === "ready" ? props.diagram.status.model : null)
  const message = (text: string) => (
    <Text style={{ padding: 14, fontSize: 13, color: props.theme().textMuted }}>{text}</Text>
  )
  return (
    // Takes the focus, so that typing does not change the hidden editor's text.
    <View
      testId="diagram"
      trapFocus
      onKeyDown={(event) => {
        if (event.key === "escape") props.onClose()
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
            tableActions={(table) => [
              { id: "diagram.top100", label: "Select top 100", run: () => props.onSelectTop100(table) },
            ]}
            theme={props.theme}
          />
        )}
      </Show>
    </View>
  )
}
