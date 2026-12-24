import { createSignal, type Accessor } from "solid-js"
import { Text, View } from "@solo/solid"
import { ActionButton } from "../ui/controls"
import { LogoMark } from "../ui/Icon"
import { formatShortcut } from "./commands"
import type { ShellTheme } from "./theme"

/** Fills the window's main area while no query tab is open. */
export function Welcome(props: {
  theme: Accessor<ShellTheme>
  hasConnections: boolean
  onNewConnection: () => void
  onNewDatabaseFile: () => void
  onOpenDatabaseFile: () => void
}) {
  const [width, setWidth] = createSignal(0)
  return (
    <View
      testId="welcome"
      onLayout={(event) => setWidth(event.width ?? 0)}
      style={{
        position: "relative",
        flexGrow: 1,
        height: "100%",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        paddingLeft: 56,
        paddingRight: 56,
        backgroundColor: props.theme().bg,
      }}
    >
      {/* Cropped by the window's edge, but never behind the text. */}
      <View style={{ position: "absolute", left: Math.max(400, width() - 530), bottom: -210 }}>
        <LogoMark size={760} colour={props.theme().watermark} />
      </View>
      <View style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 400 }}>
        <Text style={{ fontSize: 32, lineHeight: 38, fontWeight: 700, color: props.theme().text }}>
          {props.hasConnections ? "Pick a database to query" : "Connect your first database"}
        </Text>
        <Text style={{ fontSize: 14, lineHeight: 21, color: props.theme().textMuted }}>
          {props.hasConnections
            ? "Click a connection in the sidebar, or add another one."
            : "Open or create a SQLite, DuckDB or Zova file, or enter the details of a PostgreSQL server."}
        </Text>
        <View style={{ display: "flex", flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 10 }}>
          <ActionButton
            theme={props.theme}
            testId="welcome-new-connection"
            kind="primary"
            label="New connection"
            hint={formatShortcut("cmd-n")}
            onClick={props.onNewConnection}
          />
          <ActionButton
            theme={props.theme}
            testId="welcome-open-file"
            label="Open database file"
            hint={formatShortcut("cmd-o")}
            onClick={props.onOpenDatabaseFile}
          />
          <ActionButton
            theme={props.theme}
            testId="welcome-new-file"
            label="New database file"
            hint={formatShortcut("cmd-shift-n")}
            onClick={props.onNewDatabaseFile}
          />
        </View>
      </View>
    </View>
  )
}
