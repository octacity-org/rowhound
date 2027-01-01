import { createSignal, Show, type Accessor } from "solid-js"
import type { CellValue, ExportFormat } from "@rowhound/driver-api"
import {
  Button,
  DataGrid,
  Dialog,
  measureText,
  Text,
  View,
  writeClipboardText,
  type DataGridCellEvent,
  type DataGridColumn,
  type DataGridController,
  type EventPayload,
  type StyleDesc,
} from "@solo/solid"
import { MONO_FONT, soloTheme, type ShellTheme } from "../shell/theme"
import { showMenu } from "../ui/context-menu"
import { ONE_LINE } from "../ui/controls"
import { Icon } from "../ui/Icon"
import { columnWidths, displayCell, rowsAsCsv, viewCell } from "./cells"
import type { ResultLimits, ResultSet, ResultView } from "./result-set"

const FONT_SIZE = 12

const EXPORT_FORMATS: { id: ExportFormat; label: string }[] = [
  { id: "csv", label: "Export as CSV…" },
  { id: "json", label: "Export as JSON…" },
  { id: "jsonl", label: "Export as JSON Lines…" },
]

export interface ResultGridProps {
  rows: ResultSet
  durationMs: number
  onExport: (format: ExportFormat) => void
  theme: Accessor<ShellTheme>
}

function gridColumns(rows: ResultSet): DataGridColumn[] {
  const titles = rows.columns.map((column) => column.name)
  const widths = columnWidths(titles, rows.firstPage(), (texts) =>
    measureText(texts, { fontSize: FONT_SIZE }),
  )
  return titles.map((title, index) => {
    const kind = rows.rows.find((row) => row[index]?.kind !== "null")?.[index]?.kind
    return {
      // Two columns of a result can share a name, so the key is the position.
      key: String(index),
      title,
      width: widths[index],
      align: kind === "integer" || kind === "float" ? "end" : "start",
    }
  })
}

function describeRows({ rowCount, state, error }: ResultView, limits: ResultLimits): string {
  const count = `${rowCount.toLocaleString("en-US")} ${rowCount === 1 ? "row" : "rows"}`
  switch (state) {
    case "partial":
      return `${count} fetched, scroll down for more`
    case "complete":
      return count
    case "row-limit":
      return `First ${count}, the limit in Settings`
    case "size-limit":
      return `First ${count}, stopped at the ${limits.bytes / 1024 / 1024} MB limit in Settings`
    case "closed":
      return `${count} fetched, the result was closed before the rest`
    case "error":
      return `${count} fetched, then failed: ${error?.message}`
  }
}

export function ResultGrid(props: ResultGridProps) {
  const rows = props.rows
  const columns = gridColumns(rows)
  let grid: DataGridController | undefined
  const [frozen, setFrozen] = createSignal(false)
  const [viewed, setViewed] = createSignal<{ title: string; cell: CellValue } | null>(null)

  function openMenu(event: DataGridCellEvent) {
    const row = rows.rows[event.row]
    const cell = row?.[event.column]
    if (!cell) return
    const copy = (id: string, label: string, text: () => string | null) => ({
      id,
      label,
      run() {
        const copied = text()
        if (copied != null) writeClipboardText(copied)
      },
    })
    showMenu(event, [
      [
        copy("value", "Copy value", () => displayCell(cell) ?? ""),
        copy("json", "Copy row as JSON", () => rows.rowAsJson(event.row)),
        copy("csv", "Copy selection as CSV", () =>
          rowsAsCsv(rows.columns, rows.rows, grid?.getSelection() ?? []),
        ),
      ],
    ])
  }

  function openExportMenu(event: EventPayload) {
    showMenu(event, [
      EXPORT_FORMATS.map(({ id, label }) => ({ id, label, run: () => props.onExport(id) })),
    ])
  }

  const barButton = (): StyleDesc => ({
    height: 22,
    gap: 5,
    paddingLeft: 8,
    paddingRight: 8,
    paddingTop: 0,
    paddingBottom: 0,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: "transparent",
    backgroundColor: "transparent",
    hover: { backgroundColor: props.theme().hoverBg },
    focusVisible: { borderColor: props.theme().accentText },
  })

  return (
    <View
      style={{
        display: "flex",
        flexDirection: "column",
        flexGrow: 1,
        height: 0,
        minHeight: 0,
      }}
    >
      <DataGrid
        testId="result-grid"
        ref={(controller) => {
          grid = controller
          rows.attachGrid(controller)
        }}
        columns={columns}
        // While more rows may come, one empty row below the loaded ones makes
        // the grid ask for the next page when the view gets near it.
        rowCount={rows.view().rowCount + (rows.view().state === "partial" ? 1 : 0)}
        frozenColumns={frozen() ? 1 : 0}
        onNeedRows={() => void rows.fetchPage()}
        onCellContextMenu={openMenu}
        onCellDoubleClick={(event) => {
          const cell = rows.rows[event.row]?.[event.column]
          if (cell) setViewed({ title: rows.columns[event.column]!.name, cell })
        }}
        theme={{ ...soloTheme(props.theme()), bg: props.theme().bg }}
        style={{ flexGrow: 1, height: 0, minHeight: 0, fontSize: FONT_SIZE }}
      />
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          height: 30,
          flexShrink: 0,
          gap: 8,
          paddingLeft: 14,
          paddingRight: 8,
          borderTopWidth: 1,
          borderColor: props.theme().border,
        }}
      >
        <Text
          testId="result-summary"
          style={{
            ...ONE_LINE,
            flexGrow: 1,
            width: 0,
            fontSize: 12,
            color: rows.view().state === "error" ? props.theme().danger : props.theme().textMuted,
          }}
        >
          {`${describeRows(rows.view(), rows.limits)} · ${Math.round(props.durationMs)} ms`}
        </Text>
        <Button
          testId="export-button"
          onClick={openExportMenu}
          tabIndex={0}
          style={barButton()}
        >
          <Icon name="export" colour={props.theme().textMuted} size={13} />
          <Text style={{ fontSize: 12, color: props.theme().textMuted }}>Export</Text>
        </Button>
        <Button
          testId="freeze-first-column"
          onClick={() => setFrozen((value) => !value)}
          tabIndex={0}
          style={{
            ...barButton(),
            backgroundColor: frozen() ? props.theme().selectedBg : "transparent",
          }}
        >
          <Text style={{ fontSize: 12, color: props.theme().textMuted }}>
            {frozen() ? "Unfreeze first column" : "Freeze first column"}
          </Text>
        </Button>
      </View>
      <Dialog
        testId="cell-viewer"
        open={viewed() !== null}
        onOpenChange={(open) => {
          if (!open) setViewed(null)
        }}
        title={viewed()?.title}
        theme={soloTheme(props.theme())}
        style={{ width: 640, backgroundColor: props.theme().raisedBg }}
      >
        <Show when={viewed()}>
          <textarea
            testId="cell-viewer-text"
            readOnly
            value={viewCell(viewed()!.cell)}
            theme={soloTheme(props.theme())}
            style={{
              height: 360,
              padding: 10,
              borderRadius: 6,
              backgroundColor: props.theme().bg,
              fontFamily: MONO_FONT,
              fontSize: 12,
              color: props.theme().text,
            }}
          />
        </Show>
      </Dialog>
    </View>
  )
}
