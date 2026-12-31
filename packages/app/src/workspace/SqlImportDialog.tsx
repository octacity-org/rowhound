import { basename } from "node:path"
import { createSignal, For, Show, type Accessor } from "solid-js"
import { Dialog, Select, Text, View } from "@solo/solid"
import type { ImportOptions, ImportProgress } from "@rowhound/driver-api"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, Field, Notice } from "../ui/controls"
import type { ImportView } from "./workspace"

type OnError = ImportOptions["onError"]

const ON_ERROR: { value: OnError; label: string }[] = [
  { value: "undo", label: "Undo the whole import" },
  { value: "keep", label: "Keep what ran before it" },
]

export interface SqlImportDialogProps {
  /** `null` while the dialog is closed. */
  sqlImport: ImportView | null
  onStart: (onError: OnError) => void
  onCancel: () => void
  onClose: () => void
  theme: Accessor<ShellTheme>
}

function countStatements(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "statement" : "statements"}`
}

function describeProgress(progress: ImportProgress | null): string {
  if (!progress) return "Starting…"
  const { statements, bytesRead, totalBytes } = progress
  const percent = totalBytes > 0 ? Math.floor((bytesRead / totalBytes) * 100) : 100
  return `${countStatements(statements)}, ${percent}% of the file read`
}

function ImportForm(props: Omit<SqlImportDialogProps, "sqlImport"> & { sqlImport: ImportView }) {
  const [onError, setOnError] = createSignal<OnError>("undo")
  const status = () => props.sqlImport.status
  const running = () => {
    const now = status()
    return now.kind === "running" ? now : null
  }
  const done = () => {
    const now = status()
    return now.kind === "done" ? now : null
  }
  const failed = () => {
    const now = status()
    return now.kind === "failed" ? now : null
  }
  const line = (text: string, muted = false) => (
    <Text
      style={{
        fontSize: 13,
        lineHeight: 19,
        color: muted ? props.theme().textMuted : props.theme().text,
      }}
    >
      {text}
    </Text>
  )

  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {line(`Run ${basename(props.sqlImport.path)} in ${props.sqlImport.connectionName}`)}
      <Show when={!running() && !done()}>
        <Field theme={props.theme} label="If a statement fails">
          <Select
            testId="sql-import-on-error"
            options={ON_ERROR}
            value={onError()}
            onChange={(value) => setOnError(value as OnError)}
            theme={soloTheme(props.theme())}
          />
        </Field>
      </Show>
      <Show when={running()}>{line(describeProgress(running()!.progress), true)}</Show>
      <Show when={failed()}>
        <Notice theme={props.theme} testId="sql-import-error" text={failed()!.message} />
      </Show>
      <Show when={done()}>
        {line(`Finished: ${countStatements(done()!.statements)}`)}
        <For each={done()!.warnings}>
          {(warning) => <Notice theme={props.theme} text={warning} />}
        </For>
      </Show>
      <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Show
          when={running()}
          fallback={
            <ActionButton
              theme={props.theme}
              testId="sql-import-close"
              label={done() ? "Close" : "Cancel"}
              onClick={() => props.onClose()}
            />
          }
        >
          <ActionButton
            theme={props.theme}
            testId="sql-import-cancel"
            label="Stop"
            onClick={() => props.onCancel()}
          />
        </Show>
        <Show when={!running() && !done()}>
          <ActionButton
            theme={props.theme}
            testId="sql-import-start"
            label="Import"
            kind="primary"
            onClick={() => props.onStart(onError())}
          />
        </Show>
      </View>
    </View>
  )
}

export function SqlImportDialog(props: SqlImportDialogProps) {
  return (
    <Dialog
      testId="sql-import-dialog"
      open={props.sqlImport !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title="Import from SQL"
      theme={soloTheme(props.theme())}
      style={{ width: 440, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per opening, so the choice starts over. */}
      <Show when={props.sqlImport !== null}>
        <ImportForm
          sqlImport={props.sqlImport!}
          onStart={props.onStart}
          onCancel={props.onCancel}
          onClose={props.onClose}
          theme={props.theme}
        />
      </Show>
    </Dialog>
  )
}
