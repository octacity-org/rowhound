import { createSignal, For, Show, type Accessor } from "solid-js"
import { Button, Dialog, Select, Text, View, writeClipboardText } from "@solo/solid"
import { MONO_FONT, soloTheme, type ShellTheme } from "../shell/theme"
import { DiagramCanvas } from "../diagram/DiagramPane"
import { onRightClick } from "../ui/context-menu"
import { ActionButton, Field, IconButton, Notice, ONE_LINE, TextField } from "../ui/controls"
import type { ToolAction, ToolField, ToolList, ToolPage, ToolRow } from "./page"
import { ZOVA_SECTIONS, type ZovaToolsController, type ZovaView } from "./tools"

type Theme = Accessor<ShellTheme>

interface FilePickers {
  /** Each resolves to `null` when the person cancels. */
  selectFile: () => Promise<string | null>
  selectFolder: () => Promise<string | null>
  selectSavePath: (suggestedName: string) => Promise<string | null>
}

export interface ZovaPaneProps extends FilePickers {
  view: ZovaView
  tools: () => ZovaToolsController | null
  onClose: () => void
  theme: Theme
}

const SHORT_TEXT = { fontSize: 13, lineHeight: 19 } as const

/** Asks for the values of an action. */
function ActionForm(
  props: FilePickers & {
    action: ToolAction
    error: string | null
    running: ZovaView["running"]
    onSubmit: (values: Record<string, string>) => void
    onStop: () => void
    onClose: () => void
    theme: Theme
  },
) {
  const start = Object.fromEntries((props.action.fields ?? []).map(({ name, kind, value }) => [
    // The suggested name of a file is for the dialog that asks where to save it.
    name,
    kind === "saveFile" ? "" : (value ?? ""),
  ]))
  // A signal shows a new value only after Solid's next flush.
  let values: Record<string, string> = start
  const [shown, setShown] = createSignal(start)
  const set = (name: string, value: string) => {
    values = { ...values, [name]: value }
    setShown(values)
  }
  const choose = async (field: ToolField) => {
    const path =
      field.kind === "saveFile"
        ? await props.selectSavePath(field.value ?? "")
        : await (field.kind === "folder" ? props.selectFolder() : props.selectFile())
    if (path !== null) set(field.name, path)
  }
  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Show when={props.action.note}>
        <Text style={{ ...SHORT_TEXT, color: props.theme().text }}>{props.action.note!}</Text>
      </Show>
      <For each={props.action.fields ?? []}>
        {(field) => (
          <Field theme={props.theme} label={field.label}>
            <Show
              when={field.kind === "choice"}
              fallback={
                <View style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <TextField
                    theme={props.theme}
                    testId={`zova-field-${field.name}`}
                    value={shown()[field.name] ?? ""}
                    placeholder={field.placeholder}
                    onChange={(value) => set(field.name, value)}
                    onSubmit={() => props.onSubmit(values)}
                  />
                  <Show when={field.kind && field.kind !== "text"}>
                    <ActionButton
                      theme={props.theme}
                      testId={`zova-choose-${field.name}`}
                      label="Choose…"
                      onClick={() => void choose(field)}
                    />
                  </Show>
                </View>
              }
            >
              <Select
                testId={`zova-field-${field.name}`}
                options={(field.choices ?? []).map((choice) => ({ ...choice }))}
                value={shown()[field.name]}
                onChange={(value) => set(field.name, value as string)}
                theme={soloTheme(props.theme())}
              />
            </Show>
          </Field>
        )}
      </For>
      <Show when={props.error}>
        <Notice theme={props.theme} testId="zova-form-error" text={props.error!} />
      </Show>
      <Show when={props.running}>
        <Text style={{ ...SHORT_TEXT, color: props.theme().textMuted }}>
          {props.running!.progress ?? "Working…"}
        </Text>
      </Show>
      <View style={{ display: "flex", flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Show
          when={props.running}
          fallback={
            <>
              <ActionButton theme={props.theme} testId="zova-form-cancel" label="Cancel" onClick={() => props.onClose()} />
              <ActionButton
                theme={props.theme}
                testId="zova-form-submit"
                label={props.action.label.replace("…", "")}
                kind={props.action.kind ?? "primary"}
                onClick={() => props.onSubmit(values)}
              />
            </>
          }
        >
          <Show when={props.action.canStop}>
            <ActionButton theme={props.theme} testId="zova-form-stop" label="Stop" onClick={() => props.onStop()} />
          </Show>
        </Show>
      </View>
    </View>
  )
}

/** The actions' room, which the heading leaves free so that its columns line up with the cells. */
function actionsWidth(actions: readonly ToolAction[]): number {
  return actions.reduce((width, { label }) => width + 30 + label.length * 7, 0)
}

function ListRow(props: {
  row: ToolRow
  widths?: readonly number[]
  actionsWidth: number
  actions: readonly ToolAction[]
  onOpen: () => void
  onAction: (action: ToolAction) => void
  theme: Theme
}) {
  const cell = (text: string, colour: string, grow: number) => (
    <Text style={{ ...ONE_LINE, flexGrow: grow, flexBasis: 0, width: 0, fontSize: 12, color: colour }}>{text}</Text>
  )
  const grow = (index: number) => props.widths?.[index] ?? 1
  const first = () => props.row.cells[0] ?? ""
  return (
    <View
      testId={`zova-row-${props.row.id}`}
      onMouseDown={onRightClick(() => [
        props.row.open ? [{ id: "row.open", label: "Open", run: () => props.onOpen() }] : [],
        props.actions.map((action) => ({
          id: action.id,
          label: action.label,
          run: () => props.onAction(action),
        })),
        [{ id: "row.copy", label: "Copy name", run: () => writeClipboardText(first()) }],
      ])}
      style={{
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        minHeight: 34,
        flexShrink: 0,
        gap: 10,
        paddingLeft: 10,
        paddingRight: 6,
        borderBottomWidth: 1,
        borderColor: props.theme().border,
      }}
    >
      <Show when={props.row.open} fallback={cell(first(), props.theme().text, grow(0))}>
        <Button
          testId={`zova-open-${props.row.id}`}
          tabIndex={0}
          onClick={() => props.onOpen()}
          style={{
            flexGrow: grow(0),
            flexBasis: 0,
            width: 0,
            height: 26,
            justifyContent: "flex-start",
            paddingLeft: 0,
            paddingRight: 0,
            paddingTop: 0,
            paddingBottom: 0,
            borderWidth: 1,
            borderRadius: 4,
            borderColor: "transparent",
            backgroundColor: "transparent",
            cursor: "pointer",
            hover: { backgroundColor: props.theme().hoverBg },
            focusVisible: { borderColor: props.theme().accentText },
          }}
        >
          {cell(first(), props.theme().accentText, 1)}
        </Button>
      </Show>
      <For each={props.row.cells.slice(1)}>{(text, index) => cell(text, props.theme().text, grow(index() + 1))}</For>
      <Show when={props.actionsWidth > 0}>
        <View
          style={{
            display: "flex",
            flexDirection: "row",
            justifyContent: "flex-end",
            width: props.actionsWidth,
            flexShrink: 0,
            gap: 6,
          }}
        >
          <For each={props.actions}>
            {(action) => (
              <ActionButton
                theme={props.theme}
                testId={action.id}
                label={action.label}
                kind={action.kind}
                onClick={() => props.onAction(action)}
              />
            )}
          </For>
        </View>
      </Show>
    </View>
  )
}

function List(props: {
  list: ToolList
  allowed: (actions?: readonly ToolAction[]) => readonly ToolAction[]
  tools: () => ZovaToolsController | null
  theme: Theme
}) {
  const room = () => Math.max(0, ...props.list.rows.map((row) => actionsWidth(props.allowed(row.actions))))
  return (
    <View style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>
      <Show when={props.list.title}>
        <Text style={{ paddingBottom: 6, fontSize: 13, fontWeight: 600, color: props.theme().text }}>
          {props.list.title!}
        </Text>
      </Show>
      <Show
        when={props.list.rows.length > 0}
        fallback={<Text style={{ ...SHORT_TEXT, color: props.theme().textMuted }}>{props.list.empty}</Text>}
      >
        <View
          style={{
            display: "flex",
            flexDirection: "row",
            gap: 10,
            paddingLeft: 10,
            paddingRight: 6,
            paddingBottom: 5,
            flexShrink: 0,
            borderBottomWidth: 1,
            borderColor: props.theme().border,
          }}
        >
          <For each={props.list.columns}>
            {(name, index) => (
              <Text
                style={{ ...ONE_LINE, flexGrow: props.list.widths?.[index()] ?? 1, flexBasis: 0, width: 0, fontSize: 11, fontWeight: 600, color: props.theme().textMuted }}
              >
                {name}
              </Text>
            )}
          </For>
          <Show when={room() > 0}>
            <View style={{ width: room(), flexShrink: 0 }} />
          </Show>
        </View>
        <For each={props.list.rows}>
          {(row) => (
            <ListRow
              row={row}
              widths={props.list.widths}
              actionsWidth={room()}
              actions={props.allowed(row.actions)}
              onOpen={() => void props.tools()?.open(row.open!)}
              onAction={(action) => void props.tools()?.start(action)}
              theme={props.theme}
            />
          )}
        </For>
      </Show>
      <Show when={props.list.next}>
        <View style={{ display: "flex", flexDirection: "row", paddingTop: 10 }}>
          <ActionButton
            theme={props.theme}
            testId="zova-next"
            label="Next page"
            onClick={() => void props.tools()?.open(props.list.next!)}
          />
        </View>
      </Show>
    </View>
  )
}

function Page(props: ZovaPaneProps & { page: ToolPage }) {
  const allowed = (actions: readonly ToolAction[] = []) =>
    actions.filter(({ writes }) => props.view.canWrite || !writes)
  return (
    <>
      <For each={props.page.notes ?? []}>
        {(note) => <Text style={{ ...SHORT_TEXT, flexShrink: 0, color: props.theme().textMuted }}>{note}</Text>}
      </For>
      <For each={props.page.warnings ?? []}>{(warning) => <Notice theme={props.theme} text={warning} />}</For>
      <Show when={allowed(props.page.actions).length > 0}>
        <View style={{ display: "flex", flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
          <For each={allowed(props.page.actions)}>
            {(action) => (
              <ActionButton
                theme={props.theme}
                testId={action.id}
                label={action.label}
                kind={action.kind}
                onClick={() => void props.tools()?.start(action)}
              />
            )}
          </For>
        </View>
      </Show>
      <Show when={props.page.facts?.length}>
        <View style={{ display: "flex", flexDirection: "column", gap: 5, flexShrink: 0 }}>
          <For each={props.page.facts ?? []}>
            {([label, value]) => (
              <View style={{ display: "flex", flexDirection: "row", gap: 10 }}>
                <Text style={{ width: 190, flexShrink: 0, fontSize: 12, lineHeight: 17, color: props.theme().textMuted }}>
                  {label}
                </Text>
                <Text style={{ flexGrow: 1, width: 0, fontSize: 12, lineHeight: 17, color: props.theme().text }}>
                  {value}
                </Text>
              </View>
            )}
          </For>
        </View>
      </Show>
      <For each={props.page.lists ?? []}>
        {(list) => <List list={list} allowed={allowed} tools={props.tools} theme={props.theme} />}
      </For>
      <Show when={props.page.text}>
        <textarea
          testId="zova-text"
          readOnly
          value={props.page.text}
          theme={soloTheme(props.theme())}
          style={{
            height: 420,
            flexShrink: 0,
            padding: 10,
            borderWidth: 1,
            borderRadius: 6,
            borderColor: props.theme().border,
            backgroundColor: props.theme().bg,
            fontFamily: MONO_FONT,
            fontSize: 12,
            color: props.theme().text,
          }}
        />
      </Show>
      <Show when={props.page.image}>
        {/* @ts-expect-error Solo's types leave out `src` and `objectFit`. */}
        <img
          testId="zova-image"
          src={props.page.image}
          objectFit="scaleDown"
          style={{ width: "100%", height: 420, flexShrink: 0 }}
        />
      </Show>
      {/* Keyed, so another graph starts with its own layout. */}
      <Show when={props.page.graph} keyed>
        {(graph: NonNullable<ToolPage["graph"]>) => (
          <DiagramCanvas model={graph.model} summary={graph.summary} theme={props.theme} />
        )}
      </Show>
    </>
  )
}

/** Zova's own features, which SQL does not reach. It takes the place of the editor. */
export function ZovaPane(props: ZovaPaneProps) {
  const theme = () => props.theme()
  return (
    // Takes the focus, so that typing does not change the hidden editor's text.
    <View
      testId="zova"
      trapFocus={props.view.form === null}
      onKeyDown={(event) => {
        if (event.key === "escape" && !props.view.form) props.onClose()
      }}
      style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}
    >
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          height: 40,
          flexShrink: 0,
          gap: 8,
          paddingLeft: 14,
          paddingRight: 10,
          backgroundColor: theme().sidebarBg,
          borderBottomWidth: 1,
          borderColor: theme().border,
        }}
      >
        <Show when={props.view.canGoBack}>
          <ActionButton theme={props.theme} testId="zova-back" label="Back" onClick={() => void props.tools()?.back()} />
        </Show>
        <Text style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 13, fontWeight: 600, color: theme().text }}>
          {props.view.page?.title ?? ZOVA_SECTIONS.find(({ id }) => id === props.view.section)!.label}
        </Text>
        <IconButton
          theme={props.theme}
          testId="zova-reload"
          icon="refresh"
          label="Load again"
          onClick={() => void props.tools()?.reload()}
        />
        <IconButton
          theme={props.theme}
          testId="zova-close"
          icon="close"
          label="Close Zova features"
          onClick={() => props.onClose()}
        />
      </View>
      <View style={{ display: "flex", flexDirection: "row", flexGrow: 1, height: 0, minHeight: 0 }}>
        <View
          style={{
            display: "flex",
            flexDirection: "column",
            width: 170,
            flexShrink: 0,
            gap: 2,
            padding: 8,
            borderRightWidth: 1,
            borderColor: theme().border,
            overflowY: "scroll",
          }}
        >
          <For each={ZOVA_SECTIONS}>
            {({ id, label }) => (
              <Button
                testId={`zova-section-${id}`}
                tabIndex={0}
                onClick={() => void props.tools()?.showSection(id)}
                style={{
                  height: 28,
                  flexShrink: 0,
                  justifyContent: "flex-start",
                  paddingLeft: 8,
                  paddingRight: 8,
                  paddingTop: 0,
                  paddingBottom: 0,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: "transparent",
                  backgroundColor: props.view.section === id ? theme().selectedBg : "transparent",
                  hover: { backgroundColor: theme().hoverBg },
                  focusVisible: { borderColor: theme().accentText },
                }}
              >
                <Text style={{ ...ONE_LINE, fontSize: 13, color: theme().text }}>{label}</Text>
              </Button>
            )}
          </For>
        </View>
        <View
          testId="zova-page"
          style={{
            display: "flex",
            flexDirection: "column",
            flexGrow: 1,
            width: 0,
            minHeight: 0,
            gap: 14,
            padding: 16,
            // The wheel moves a graph instead.
            overflowY: props.view.page?.graph ? "hidden" : "scroll",
          }}
        >
          <Show when={!props.view.canWrite}>
            <Text style={{ ...SHORT_TEXT, flexShrink: 0, color: theme().textMuted }}>
              This connection is read-only, so nothing can be changed here. To allow changes, edit the connection and turn
              off "Open file read-only" and "Read-only connection".
            </Text>
          </Show>
          <Show when={props.view.error}>
            <Notice theme={props.theme} testId="zova-error" text={props.view.error!} />
          </Show>
          <Show when={props.view.message}>
            <Text testId="zova-message" style={{ ...SHORT_TEXT, flexShrink: 0, color: theme().success }}>
              {props.view.message!}
            </Text>
          </Show>
          <Show when={props.view.running && !props.view.form}>
            <View style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 0 }}>
              <Text testId="zova-progress" style={{ ...SHORT_TEXT, color: theme().text }}>
                {props.view.running!.progress ?? "Working…"}
              </Text>
              <Show when={props.view.running!.action.canStop}>
                <ActionButton theme={props.theme} testId="zova-stop" label="Stop" onClick={() => props.tools()?.stop()} />
              </Show>
            </View>
          </Show>
          <Show when={props.view.loading && !props.view.page}>
            <Text style={{ ...SHORT_TEXT, color: theme().textMuted }}>Loading…</Text>
          </Show>
          <Show when={props.view.page}>
            <Page {...props} page={props.view.page!} />
          </Show>
        </View>
      </View>
      <Dialog
        testId="zova-form"
        open={props.view.form !== null}
        onOpenChange={(open) => {
          if (!open) props.tools()?.closeForm()
        }}
        title={props.view.form?.action.label.replace("…", "") ?? ""}
        theme={soloTheme(theme())}
        style={{ width: 460, backgroundColor: theme().raisedBg }}
      >
        {/* Mounted per action, so its values start over. */}
        <Show when={props.view.form !== null}>
          <ActionForm
            action={props.view.form!.action}
            error={props.view.form!.error}
            running={props.view.running}
            selectFile={props.selectFile}
            selectFolder={props.selectFolder}
            selectSavePath={props.selectSavePath}
            onSubmit={(values) => void props.tools()?.submit(values)}
            onStop={() => props.tools()?.stop()}
            onClose={() => props.tools()?.closeForm()}
            theme={props.theme}
          />
        </Show>
      </Dialog>
    </View>
  )
}
