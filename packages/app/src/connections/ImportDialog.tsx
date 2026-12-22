import { createSignal, For, Show, type Accessor } from "solid-js"
import { Checkbox, Dialog, Text, View } from "@solo/solid"
import type { ImportableConnection } from "../import-connections"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, Notice, ONE_LINE } from "../ui/controls"

export interface ImportDialogProps {
  open: boolean
  /** Reads the files. Throws when one cannot be read. */
  find: () => ImportableConnection[]
  /** Saves the chosen entries and closes the dialog. Rejects when one could not be saved. */
  onImport: (entries: readonly ImportableConnection[]) => Promise<void>
  onClose: () => void
  theme: Accessor<ShellTheme>
}

function describeEntry({ connection, source, alreadySaved }: ImportableConnection): string {
  const { user, host, socketDir, port, database } = connection.config
  const address = `${user ? `${user}@` : ""}${socketDir ?? host ?? "localhost"}${port ? `:${port}` : ""}`
  return [
    `${address}${database ? `/${database}` : ""}`,
    source,
    ...(alreadySaved ? ["already saved"] : []),
  ].join(" · ")
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ImportForm(props: Omit<ImportDialogProps, "open">) {
  let entries: ImportableConnection[] = []
  let readError: string | null = null
  try {
    entries = props.find()
  } catch (cause) {
    readError = errorText(cause)
  }
  const [chosen, setChosen] = createSignal<ReadonlySet<ImportableConnection>>(
    new Set(entries.filter((entry) => !entry.alreadySaved)),
  )
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal(readError)

  function choose(entry: ImportableConnection, on: boolean) {
    setChosen((previous) => {
      const next = new Set(previous)
      if (on) next.add(entry)
      else next.delete(entry)
      return next
    })
  }

  async function submit() {
    setSaving(true)
    setError(null)
    try {
      await props.onImport(entries.filter((entry) => chosen().has(entry)))
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <View
      testId="import-dialog-content"
      style={{ display: "flex", flexDirection: "column", gap: 14 }}
    >
      <Text style={{ fontSize: 12, lineHeight: 17, color: props.theme().textMuted }}>
        Found in PostgreSQL's password file and service files, which stay as they are. Rowhound
        keeps the passwords in the system's credential store.
      </Text>
      <Show when={entries.length === 0 && !readError}>
        <Text testId="import-empty" style={{ fontSize: 13, color: props.theme().text }}>
          No connections found on this computer.
        </Text>
      </Show>
      <Show when={entries.length > 0}>
        <View
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            maxHeight: 320,
            overflowY: "scroll",
          }}
        >
          <For each={entries}>
            {(entry, index) => (
              <View
                testId={`import-entry-${index()}`}
                style={{ display: "flex", flexDirection: "column", flexShrink: 0, gap: 2 }}
              >
                <Checkbox
                  testId={`import-check-${index()}`}
                  checked={chosen().has(entry)}
                  onChange={(on) => choose(entry, on)}
                  label={entry.connection.name}
                  theme={soloTheme(props.theme())}
                />
                <Text
                  style={{
                    ...ONE_LINE,
                    fontSize: 11,
                    paddingLeft: 24,
                    color: props.theme().textMuted,
                  }}
                >
                  {describeEntry(entry)}
                </Text>
              </View>
            )}
          </For>
        </View>
      </Show>
      <Show when={error()}>
        <Notice theme={props.theme} testId="import-error" text={error()!} />
      </Show>
      <View style={{ display: "flex", flexDirection: "row", gap: 8 }}>
        <View style={{ flexGrow: 1 }} />
        <ActionButton theme={props.theme} label="Cancel" onClick={() => props.onClose()} />
        <ActionButton
          theme={props.theme}
          testId="import-button"
          kind="primary"
          label={`Import ${chosen().size} ${chosen().size === 1 ? "connection" : "connections"}`}
          disabled={saving() || chosen().size === 0}
          onClick={() => void submit()}
        />
      </View>
    </View>
  )
}

export function ImportDialog(props: ImportDialogProps) {
  return (
    <Dialog
      testId="import-dialog"
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title="Import PostgreSQL connections"
      theme={soloTheme(props.theme())}
      style={{ width: 520, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per opening: the files are read only when the user asks. */}
      <Show when={props.open}>
        <ImportForm
          find={props.find}
          onImport={props.onImport}
          onClose={props.onClose}
          theme={props.theme}
        />
      </Show>
    </Dialog>
  )
}
