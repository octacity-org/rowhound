import { createSignal, For, Show, type Accessor } from "solid-js"
import { Dialog, Select, Text, View } from "@solo/solid"
import type { BackupContents, BackupProgress } from "@rowhound/driver-api"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, Field, Notice } from "../ui/controls"
import type { BackupView } from "./workspace"

const CONTENTS: { value: BackupContents; label: string }[] = [
  { value: "all", label: "Structure and rows" },
  { value: "structure", label: "Structure only" },
  { value: "data", label: "Rows only" },
]

export interface BackupDialogProps {
  /** `null` while the dialog is closed. */
  backup: BackupView | null
  onStart: (contents: BackupContents) => void
  onCancel: () => void
  onClose: () => void
  theme: Accessor<ShellTheme>
}

function describeScope({ connectionName, scope }: BackupView): string {
  if (!scope) return `Everything in ${connectionName}`
  if (scope.table === undefined) return `The schema ${scope.schema} of ${connectionName}`
  return `${scope.schema}.${scope.table} of ${connectionName}`
}

function describeProgress(progress: BackupProgress | null): string {
  if (!progress) return "Starting…"
  const { object, rowsWritten } = progress
  return rowsWritten === undefined
    ? object
    : `${object}: ${rowsWritten.toLocaleString("en-US")} ${rowsWritten === 1 ? "row" : "rows"}`
}

function BackupForm(props: Omit<BackupDialogProps, "backup"> & { backup: BackupView }) {
  const [contents, setContents] = createSignal<BackupContents>("all")
  const status = () => props.backup.status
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
      {line(describeScope(props.backup))}
      <Show when={!running() && !done()}>
        <Field theme={props.theme} label="What to write">
          <Select
            testId="backup-contents"
            options={CONTENTS}
            value={contents()}
            onChange={(value) => setContents(value as BackupContents)}
            theme={soloTheme(props.theme())}
          />
        </Field>
      </Show>
      <Show when={running()}>{line(describeProgress(running()!.progress), true)}</Show>
      <Show when={failed()}>
        <Notice theme={props.theme} testId="backup-error" text={failed()!.message} />
      </Show>
      <Show when={done()}>
        {line(`Saved to ${done()!.path}`)}
        <Show when={done()!.warnings.length > 0}>
          <View
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              maxHeight: 220,
              overflowY: "scroll",
            }}
          >
            <For each={done()!.warnings}>
              {(warning) => <Notice theme={props.theme} text={warning} />}
            </For>
          </View>
        </Show>
      </Show>
      <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Show
          when={running()}
          fallback={
            <ActionButton
              theme={props.theme}
              testId="backup-close"
              label={done() ? "Close" : "Cancel"}
              onClick={() => props.onClose()}
            />
          }
        >
          <ActionButton
            theme={props.theme}
            testId="backup-cancel"
            label="Stop"
            onClick={() => props.onCancel()}
          />
        </Show>
        <Show when={!running() && !done()}>
          <ActionButton
            theme={props.theme}
            testId="backup-start"
            label="Choose file…"
            kind="primary"
            onClick={() => props.onStart(contents())}
          />
        </Show>
      </View>
    </View>
  )
}

export function BackupDialog(props: BackupDialogProps) {
  return (
    <Dialog
      testId="backup-dialog"
      open={props.backup !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title="Back up to SQL"
      theme={soloTheme(props.theme())}
      style={{ width: 440, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per opening, so the choice starts over. */}
      <Show when={props.backup !== null}>
        <BackupForm
          backup={props.backup!}
          onStart={props.onStart}
          onCancel={props.onCancel}
          onClose={props.onClose}
          theme={props.theme}
        />
      </Show>
    </Dialog>
  )
}
