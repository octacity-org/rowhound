import { createMemo, createSignal, For, Show, type Accessor } from "solid-js"
import { Button, Dialog, Text, View, writeClipboardText } from "@solo/solid"
import type { QueryHistoryEntry } from "../history"
import { MONO_FONT, soloTheme, type ShellTheme } from "../shell/theme"
import { onRightClick } from "../ui/context-menu"
import { Notice, ONE_LINE, TextField } from "../ui/controls"

export interface HistoryDialogProps {
  open: boolean
  /** The newest entries whose SQL contains `query`. Throws when the history cannot be read. */
  search: (query: string) => QueryHistoryEntry[]
  connectionName: (connectionId: string) => string | undefined
  onOpen: (entry: QueryHistoryEntry) => void
  onClose: () => void
  theme: Accessor<ShellTheme>
}

function describeOutcome(entry: QueryHistoryEntry): string {
  const duration = `${entry.durationMs} ms`
  if (entry.status === "error") return `Failed · ${duration}`
  if (entry.status === "cancelled") return `Cancelled · ${duration}`
  if (entry.rowCount === null) return duration
  return `${entry.rowCount.toLocaleString("en-US")} ${entry.rowCount === 1 ? "row" : "rows"} · ${duration}`
}

function HistoryList(props: Omit<HistoryDialogProps, "open">) {
  const [query, setQuery] = createSignal("")
  const found = createMemo((): { entries: QueryHistoryEntry[]; error: string | null } => {
    try {
      return { entries: props.search(query()), error: null }
    } catch (cause) {
      return { entries: [], error: cause instanceof Error ? cause.message : String(cause) }
    }
  })

  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <View style={{ display: "flex", flexDirection: "row" }}>
        <TextField
          theme={props.theme}
          testId="history-search"
          value={query()}
          placeholder="Search the SQL"
          onChange={setQuery}
        />
      </View>
      <Show when={found().error}>
        <Notice theme={props.theme} testId="history-error" text={found().error!} />
      </Show>
      <View
        testId="history-list"
        style={{ display: "flex", flexDirection: "column", height: 400, overflowY: "scroll" }}
      >
        <Show when={found().entries.length === 0 && !found().error}>
          <Text
            testId="history-empty"
            style={{ fontSize: 12, padding: 8, color: props.theme().textMuted }}
          >
            {query() ? "No statement contains this text" : "Statements you run appear here"}
          </Text>
        </Show>
        <For each={found().entries}>
          {(entry) => (
            <Button
              testId={`history-entry-${entry.id}`}
              tabIndex={0}
              onClick={() => props.onOpen(entry)}
              onMouseDown={onRightClick(() => [
                [
                  { id: "history.open", label: "Open in the editor", run: () => props.onOpen(entry) },
                  { id: "history.copySql", label: "Copy SQL", run: () => writeClipboardText(entry.sql) },
                ],
              ])}
              style={{
                flexDirection: "column",
                alignItems: "stretch",
                flexShrink: 0,
                gap: 3,
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 6,
                paddingBottom: 6,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: "transparent",
                backgroundColor: "transparent",
                hover: { backgroundColor: props.theme().hoverBg },
                focusVisible: { borderColor: props.theme().accentText },
              }}
            >
              <Text
                style={{
                  ...ONE_LINE,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                  color: props.theme().text,
                }}
              >
                {entry.sql.trim().replace(/\s+/g, " ").slice(0, 200)}
              </Text>
              <Text
                style={{
                  ...ONE_LINE,
                  fontSize: 11,
                  color: entry.status === "error" ? props.theme().danger : props.theme().textMuted,
                }}
              >
                {[
                  props.connectionName(entry.connectionId) ?? "Deleted connection",
                  new Date(entry.startedAt).toLocaleString(),
                  describeOutcome(entry),
                ].join(" · ")}
              </Text>
            </Button>
          )}
        </For>
      </View>
    </View>
  )
}

export function HistoryDialog(props: HistoryDialogProps) {
  return (
    <Dialog
      testId="history-dialog"
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title="Query history"
      theme={soloTheme(props.theme())}
      style={{ width: 640, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per opening, so it reads the statements that ran since. */}
      <Show when={props.open}>
        <HistoryList
          search={props.search}
          connectionName={props.connectionName}
          onOpen={props.onOpen}
          onClose={props.onClose}
          theme={props.theme}
        />
      </Show>
    </Dialog>
  )
}
