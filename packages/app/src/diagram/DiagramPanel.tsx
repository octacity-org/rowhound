import { createSignal, For, onCleanup, Show, type Accessor } from "solid-js"
import { Button, DataGrid, measureText, Text, View } from "@solo/solid"
import { columnWidths, displayCell } from "../results/cells"
import { MemberRow } from "../schema/SchemaBrowser"
import type { TableRef } from "../schema/table-query"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, IconButton, Notice, ONE_LINE, SectionHeading } from "../ui/controls"
import type { TableFacts } from "../workspace/workspace"
import type { DiagramLink, DiagramModel, DiagramTable } from "./diagram"

type Theme = Accessor<ShellTheme>

export const PANEL_WIDTH = 300
const PREVIEW_FONT_SIZE = 11
const PREVIEW_ROW_HEIGHT = 22

export type InspectTable = (
  table: TableRef,
  show: (facts: TableFacts) => void,
  signal: AbortSignal,
) => Promise<void>

const plural = (count: number, one: string) =>
  `${count.toLocaleString("en-US")} ${one}${count === 1 ? "" : "s"}`

/** A name to click, with a detail at the right. */
function LinkRow(props: { theme: Theme; testId: string; label: string; detail: string; onClick: () => void }) {
  return (
    <Button
      testId={props.testId}
      tabIndex={0}
      onClick={() => props.onClick()}
      style={{
        height: 24,
        flexShrink: 0,
        justifyContent: "flex-start",
        gap: 6,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: 0,
        paddingBottom: 0,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: "transparent",
        backgroundColor: "transparent",
        hover: { backgroundColor: props.theme().hoverBg },
        focusVisible: { borderColor: props.theme().accentText },
      }}
    >
      <Text style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 12, color: props.theme().accentText }}>
        {props.label}
      </Text>
      <Text style={{ ...ONE_LINE, maxWidth: 150, fontSize: 11, color: props.theme().textFaint }}>
        {props.detail}
      </Text>
    </Button>
  )
}

function Preview(props: { theme: Theme; preview: NonNullable<TableFacts["preview"]> }) {
  const { columns, rows } = props.preview
  const text = rows.map((row) => row.map(displayCell))
  const titles = columns.map(({ name }) => name)
  const widths = columnWidths(titles, text, (texts) => measureText(texts, { fontSize: PREVIEW_FONT_SIZE }))
  return (
    <DataGrid
      testId="diagram-preview"
      ref={(grid) => grid.setRows(0, text)}
      columns={titles.map((title, at) => ({ key: String(at), title, width: Math.min(widths[at]!, 180) }))}
      rowCount={rows.length}
      rowHeight={PREVIEW_ROW_HEIGHT}
      theme={{ ...soloTheme(props.theme()), bg: props.theme().bg }}
      style={{
        height: (rows.length + 1) * PREVIEW_ROW_HEIGHT + 2,
        flexShrink: 0,
        fontSize: PREVIEW_FONT_SIZE,
      }}
    />
  )
}

function TableDetails(props: {
  theme: Theme
  table: DiagramTable
  source: NonNullable<DiagramTable["source"]>
  links: readonly DiagramLink[]
  inspect: InspectTable
  onGo: (table: string) => void
  onOpen: () => void
  onOnlyLinked: () => void
  onClose: () => void
}) {
  const [facts, setFacts] = createSignal<TableFacts | null>(null)
  const stop = new AbortController()
  onCleanup(() => stop.abort())
  void props.inspect({ ...props.source, kind: "table" }, setFacts, stop.signal)

  const { name } = props.table
  const columns = () => facts()?.detail?.columns ?? []
  const indexes = () => facts()?.detail?.indexes ?? []
  const rules = () => facts()?.detail?.constraints ?? []
  const counted = () => {
    const { rowCount, error } = facts() ?? {}
    if (rowCount != null) return plural(rowCount, "row")
    return error ? "" : "Counting rows…"
  }
  return (
    <>
      <View style={{ display: "flex", flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 6, paddingLeft: 8 }}>
        <View style={{ display: "flex", flexDirection: "column", flexGrow: 1, width: 0, gap: 2 }}>
          <Text
            testId="diagram-panel-title"
            style={{ ...ONE_LINE, fontSize: 14, fontWeight: 600, color: props.theme().text }}
          >
            {name}
          </Text>
          <Text testId="diagram-panel-count" style={{ fontSize: 12, color: props.theme().textMuted }}>
            {counted()}
          </Text>
        </View>
        <IconButton
          theme={props.theme}
          testId="diagram-panel-close"
          icon="close"
          label="Show all tables"
          onClick={() => props.onClose()}
        />
      </View>
      <View style={{ display: "flex", flexDirection: "row", flexShrink: 0, gap: 6, paddingLeft: 8, paddingTop: 6, paddingBottom: 4 }}>
        <ActionButton
          theme={props.theme}
          testId="diagram-panel-open"
          label="Open table"
          kind="primary"
          onClick={() => props.onOpen()}
        />
        <ActionButton
          theme={props.theme}
          testId="diagram-panel-linked"
          label="Only linked tables"
          onClick={() => props.onOnlyLinked()}
        />
      </View>
      <Show when={facts()?.error}>
        <Notice theme={props.theme} testId="diagram-panel-error" text={facts()!.error!} />
      </Show>
      <Show when={facts()?.preview?.rows.length}>
        <SectionHeading theme={props.theme} title="Newest rows" />
        <Preview theme={props.theme} preview={facts()!.preview!} />
      </Show>
      <Show when={props.links.length > 0}>
        <SectionHeading theme={props.theme} title="Linked tables" />
        <For each={props.links}>
          {(link, at) => {
            const outward = link.from === name
            return (
              <LinkRow
                theme={props.theme}
                testId={`diagram-panel-link-${at()}`}
                label={outward ? `→ ${link.to}` : `← ${link.from}`}
                detail={link.fromColumns.join(", ")}
                onClick={() => props.onGo(outward ? link.to : link.from)}
              />
            )
          }}
        </For>
      </Show>
      <Show when={columns().length > 0}>
        <SectionHeading theme={props.theme} title="Columns" />
        <For each={columns()}>
          {(column) => (
            <MemberRow
              theme={props.theme}
              indent={8}
              icon={column.primaryKey ? "key" : "column"}
              accent={column.primaryKey}
              label={column.name}
              detail={`${column.type}${column.nullable ? "" : " not null"}`}
            />
          )}
        </For>
      </Show>
      <Show when={indexes().length > 0}>
        <SectionHeading theme={props.theme} title="Indexes" />
        <For each={indexes()}>
          {(index) => (
            <MemberRow
              theme={props.theme}
              indent={8}
              icon="index"
              label={index.name}
              detail={`${index.unique ? "unique " : ""}(${index.columns.join(", ")})`}
            />
          )}
        </For>
      </Show>
      <Show when={rules().length > 0}>
        <SectionHeading theme={props.theme} title="Rules" />
        <For each={rules()}>
          {(rule) => (
            <MemberRow
              theme={props.theme}
              indent={8}
              icon="constraint"
              label={rule.name}
              detail={
                rule.kind === "check" && rule.definition
                  ? rule.definition
                  : `${rule.kind} (${rule.columns.join(", ")})`
              }
            />
          )}
        </For>
      </Show>
    </>
  )
}

/** Tells about the chosen table, or lists the tables while none is chosen. */
export function DiagramPanel(props: {
  theme: Theme
  model: DiagramModel
  table: string | null
  inspect: InspectTable
  onGo: (table: string) => void
  onOpen: (table: string) => void
  onOnlyLinked: (table: string) => void
  onClose: () => void
}) {
  const linksOf = (name: string) => props.model.links.filter(({ from, to }) => from === name || to === name)
  const names = () => props.model.tables.map(({ name }) => name).sort((a, b) => a.localeCompare(b))
  return (
    <View
      testId="diagram-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        width: PANEL_WIDTH,
        flexShrink: 0,
        minHeight: 0,
        paddingLeft: 6,
        paddingRight: 6,
        paddingTop: 10,
        paddingBottom: 10,
        overflowY: "scroll",
        backgroundColor: props.theme().sidebarBg,
        borderLeftWidth: 1,
        borderColor: props.theme().border,
      }}
    >
      <Show when={props.table === null}>
        <Text style={{ fontSize: 12, lineHeight: 17, paddingLeft: 8, paddingBottom: 6, flexShrink: 0, color: props.theme().textMuted }}>
          Click a table to see what is in it. Double-click it to open its rows.
        </Text>
        <SectionHeading theme={props.theme} title="Tables" />
        <For each={names()}>
          {(name) => (
            <LinkRow
              theme={props.theme}
              testId={`diagram-list-${name}`}
              label={name}
              detail={plural(linksOf(name).length, "link")}
              onClick={() => props.onGo(name)}
            />
          )}
        </For>
      </Show>
      {/* Keyed, so that another table starts reading anew. */}
      <Show when={props.model.tables.find(({ name }) => name === props.table)} keyed>
        {(table: DiagramTable) => (
          <TableDetails
            theme={props.theme}
            table={table}
            source={table.source!}
            links={linksOf(table.name)}
            inspect={props.inspect}
            onGo={props.onGo}
            onOpen={() => props.onOpen(table.name)}
            onOnlyLinked={() => props.onOnlyLinked(table.name)}
            onClose={props.onClose}
          />
        )}
      </Show>
    </View>
  )
}
