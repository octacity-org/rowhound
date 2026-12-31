import { createSignal, For, Show, type Accessor } from "solid-js"
import { Dialog, Select, Text, View } from "@solo/solid"
import { MAX_GENERATED_ROWS, type GenerateOptions, type GenerateProgress } from "@rowhound/driver-api"
import { soloTheme, type ShellTheme } from "../shell/theme"
import { ActionButton, Field, Notice, ONE_LINE, TextField } from "../ui/controls"
import type { GenerateView } from "./workspace"

const DEFAULT_ROWS = "100"

export interface GenerateDialogProps {
  /** `null` while the dialog is closed. */
  generate: GenerateView | null
  onSchema: (schema: string) => void
  onStart: (tables: GenerateOptions["tables"]) => void
  onCancel: () => void
  onClose: () => void
  theme: Accessor<ShellTheme>
}

const count = (rows: number) => `${rows.toLocaleString("en-US")} ${rows === 1 ? "row" : "rows"}`

function describeProgress(progress: GenerateProgress | null): string {
  if (!progress?.table) return "Starting…"
  return `${progress.rows.toLocaleString("en-US")} of ${count(progress.totalRows)}, now ${progress.table}`
}

/** Reads the typed numbers of rows, or throws an error that says which one is wrong. */
export function readTableRows(tables: readonly string[], rowsOf: (table: string) => string): GenerateOptions["tables"] {
  const wanted = tables.map((name) => {
    const text = rowsOf(name).trim().replaceAll(",", "") || "0"
    const rows = Number(text)
    if (!/^\d+$/.test(text) || rows > MAX_GENERATED_ROWS) {
      throw new Error(`Rows for ${name} must be a whole number up to ${MAX_GENERATED_ROWS.toLocaleString("en-US")}`)
    }
    return { name, rows }
  })
  const filled = wanted.filter(({ rows }) => rows > 0)
  if (filled.length === 0) throw new Error("Give at least one table some rows")
  return filled
}

function GenerateForm(props: Omit<GenerateDialogProps, "generate"> & { generate: GenerateView }) {
  const [every, setEvery] = createSignal(props.generate.table ? "" : DEFAULT_ROWS)
  const [typed, setTyped] = createSignal<Record<string, string>>(
    props.generate.table ? { [props.generate.table]: DEFAULT_ROWS } : {},
  )
  const [error, setError] = createSignal<string | null>(null)
  const status = () => props.generate.status
  const running = () => {
    const now = status()
    return now.kind === "running" ? now : null
  }
  const done = () => {
    const now = status()
    return now.kind === "done" ? now.result : null
  }
  const failed = () => {
    const now = status()
    return now.kind === "failed" ? now.message : null
  }
  const rowsOf = (table: string) => typed()[table] ?? every()
  const line = (text: string, muted = false) => (
    <Text
      style={{ fontSize: 13, lineHeight: 19, color: muted ? props.theme().textMuted : props.theme().text }}
    >
      {text}
    </Text>
  )
  function start() {
    try {
      const tables = readTableRows(props.generate.tables, rowsOf)
      setError(null)
      props.onStart(tables)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }

  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Show when={!done()}>
        {line(`Add made-up rows to ${props.generate.connectionName}. Rows that are there stay as they are.`)}
      </Show>
      <Show when={!running() && !done()}>
        <Show when={props.generate.schemas.length > 1}>
          <Field theme={props.theme} label="Schema">
            <Select
              testId="generate-schema"
              options={props.generate.schemas.map((name) => ({ value: name, label: name }))}
              value={props.generate.schema}
              onChange={(value) => {
                setTyped({})
                setEvery(DEFAULT_ROWS)
                props.onSchema(value as string)
              }}
              theme={soloTheme(props.theme())}
            />
          </Field>
        </Show>
        <Field theme={props.theme} label="Rows for every table">
          <TextField
            theme={props.theme}
            testId="generate-every"
            value={every()}
            onChange={(value) => {
              setEvery(value)
              setTyped({})
            }}
          />
        </Field>
        <Show when={status().kind === "loading"}>{line("Loading tables…", true)}</Show>
        <Show when={status().kind === "ready" && props.generate.tables.length === 0}>
          {line("This schema has no tables.", true)}
        </Show>
        <View style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280, overflowY: "scroll" }}>
          <For each={props.generate.tables}>
            {(table) => (
              <View style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <Text style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 13, color: props.theme().text }}>
                  {table}
                </Text>
                <View style={{ display: "flex", flexDirection: "row", width: 110, flexShrink: 0 }}>
                  <TextField
                    theme={props.theme}
                    testId={`generate-rows-${table}`}
                    value={rowsOf(table)}
                    placeholder="0"
                    onChange={(value) => setTyped((now) => ({ ...now, [table]: value }))}
                  />
                </View>
              </View>
            )}
          </For>
        </View>
      </Show>
      <Show when={running()}>{line(describeProgress(running()!.progress), true)}</Show>
      <Show when={error() ?? failed()}>
        <Notice theme={props.theme} testId="generate-error" text={(error() ?? failed())!} />
      </Show>
      <Show when={done()}>
        {line(`Added ${done()!.tables.map(({ name, rows }) => `${count(rows)} to ${name}`).join(", ")}`)}
        <For each={done()!.warnings}>{(warning) => <Notice theme={props.theme} text={warning} />}</For>
      </Show>
      <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Show
          when={running()}
          fallback={
            <ActionButton
              theme={props.theme}
              testId="generate-close"
              label={done() ? "Close" : "Cancel"}
              onClick={() => props.onClose()}
            />
          }
        >
          <ActionButton
            theme={props.theme}
            testId="generate-cancel"
            label="Stop"
            onClick={() => props.onCancel()}
          />
        </Show>
        <Show when={!running() && !done()}>
          <ActionButton
            theme={props.theme}
            testId="generate-start"
            label="Generate"
            kind="primary"
            disabled={props.generate.tables.length === 0}
            onClick={start}
          />
        </Show>
      </View>
    </View>
  )
}

export function GenerateDialog(props: GenerateDialogProps) {
  return (
    <Dialog
      testId="generate-dialog"
      open={props.generate !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title="Generate data"
      theme={soloTheme(props.theme())}
      style={{ width: 440, backgroundColor: props.theme().raisedBg }}
    >
      {/* Mounted per opening, so the numbers start over. */}
      <Show when={props.generate !== null}>
        <GenerateForm
          generate={props.generate!}
          onSchema={props.onSchema}
          onStart={props.onStart}
          onCancel={props.onCancel}
          onClose={props.onClose}
          theme={props.theme}
        />
      </Show>
    </Dialog>
  )
}
