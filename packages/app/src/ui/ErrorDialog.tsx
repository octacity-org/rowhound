import { Show, type Accessor } from "solid-js"
import { Dialog, Text, View, writeClipboardText } from "@solo/solid"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton } from "./controls"

export interface ShownError {
  /** What failed, such as "Could not connect to Shop". */
  title: string
  message: string
}

export function ErrorDialog(props: {
  error: ShownError | null
  onClose: () => void
  theme: Accessor<ShellTheme>
}) {
  return (
    <Dialog
      testId="error-dialog"
      open={props.error !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title={props.error?.title ?? ""}
      theme={soloTheme(props.theme())}
      style={{ width: 460, backgroundColor: props.theme().raisedBg }}
    >
      <Show when={props.error}>
        <View style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <View style={{ display: "flex", flexDirection: "column", maxHeight: 320, overflowY: "scroll" }}>
            <Text
              testId="error-message"
              style={{ fontSize: 13, lineHeight: 19, color: props.theme().text }}
            >
              {props.error?.message ?? ""}
            </Text>
          </View>
          <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <ActionButton
              theme={props.theme}
              testId="error-copy"
              label="Copy"
              onClick={() => writeClipboardText(props.error?.message ?? "")}
            />
            <ActionButton
              theme={props.theme}
              testId="error-close"
              kind="primary"
              label="OK"
              onClick={() => props.onClose()}
            />
          </View>
        </View>
      </Show>
    </Dialog>
  )
}
