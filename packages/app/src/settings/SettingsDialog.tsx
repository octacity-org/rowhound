import { createSignal, Show, type Accessor } from "solid-js"
import { Dialog, Text, View } from "@solo/solid"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, Field, Notice, TextField } from "../ui/controls"
import { parseLimit, type Settings } from "./settings"

export interface SettingsDialogProps {
  open: boolean
  settings: Settings
  /** Throws when the settings cannot be saved; the dialog then shows why and stays open. */
  onSave: (settings: Settings) => void
  onClose: () => void
  theme: Accessor<ShellTheme>
}

function SettingsForm(props: Omit<SettingsDialogProps, "open">) {
  const [page, setPage] = createSignal(String(props.settings.rowsPerPage))
  const [rows, setRows] = createSignal(String(props.settings.maxResultRows))
  const [megabytes, setMegabytes] = createSignal(String(props.settings.maxResultMegabytes))
  const [error, setError] = createSignal<string | null>(null)

  function save() {
    const rowsPerPage = parseLimit(page())
    const maxResultRows = parseLimit(rows())
    const maxResultMegabytes = parseLimit(megabytes())
    if (rowsPerPage === null || maxResultRows === null || maxResultMegabytes === null) {
      setError("Each value must be a whole number of at least 1")
      return
    }
    try {
      props.onSave({ rowsPerPage, maxResultRows, maxResultMegabytes })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    props.onClose()
  }

  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Field theme={props.theme} label="Rows to load at a time">
        <TextField
          theme={props.theme}
          testId="settings-rows-per-page"
          value={page()}
          onChange={setPage}
        />
      </Field>
      <Field theme={props.theme} label="Most rows to load per result">
        <TextField
          theme={props.theme}
          testId="settings-max-rows"
          value={rows()}
          onChange={setRows}
        />
      </Field>
      <Field theme={props.theme} label="Most data to load per result (MB)">
        <TextField
          theme={props.theme}
          testId="settings-max-megabytes"
          value={megabytes()}
          onChange={setMegabytes}
        />
      </Field>
      <Text style={{ fontSize: 12, lineHeight: 17, color: props.theme().textMuted }}>
        More rows load when you scroll to the end, until the first limit is reached. Higher limits
        use more memory. Changes apply to the next query.
      </Text>
      <Show when={error()}>
        <Notice theme={props.theme} testId="settings-error" text={error()!} />
      </Show>
      <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <ActionButton
          theme={props.theme}
          testId="settings-cancel"
          label="Cancel"
          onClick={() => props.onClose()}
        />
        <ActionButton
          theme={props.theme}
          testId="settings-save"
          label="Save"
          kind="primary"
          onClick={save}
        />
      </View>
    </View>
  )
}

export function SettingsDialog(props: SettingsDialogProps) {
  return (
    <Dialog
      testId="settings-dialog"
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title="Settings"
      theme={soloTheme(props.theme())}
      style={{ width: 400, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per opening, so the fields start from the current settings. */}
      <Show when={props.open}>
        <SettingsForm
          settings={props.settings}
          onSave={props.onSave}
          onClose={props.onClose}
          theme={props.theme}
        />
      </Show>
    </Dialog>
  )
}
