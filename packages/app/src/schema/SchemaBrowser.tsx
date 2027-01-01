import { For, Show, type Accessor } from "solid-js"
import {
  Button,
  Text,
  View,
  writeClipboardText,
  type EventPayload,
} from "@solo/solid"
import { MONO_FONT, type ShellTheme } from "../shell/theme"
import { showMenu } from "../ui/context-menu"
import { IconButton, Notice, ONE_LINE, SectionHeading } from "../ui/controls"
import { Icon, type IconName } from "../ui/Icon"
import {
  getSchemaContextMenuItems,
  hasRows,
  objectKey,
  type DbObjectKind,
  type SchemaContextTarget,
  type SchemaTreeController,
} from "./schema-tree"
import type { TableRef } from "./table-query"

export interface SchemaBrowserProps {
  theme: Accessor<ShellTheme>
  controller: SchemaTreeController
  /** Shows the rows of a table or view. */
  onOpen?: (table: TableRef) => void
  onCopyName?: (name: string) => void
  onBackUp?: (scope: { schema: string; table?: string }) => void
  onDiagram?: (schema: string) => void
  onGenerate?: (scope: { schema: string; table?: string }) => void
}

const KIND_ICONS: Partial<Record<DbObjectKind, IconName>> = {
  view: "view",
  "materialized-view": "view",
}

/** A schema, table or view: a row that opens and closes. */
function TreeRow(props: {
  theme: Accessor<ShellTheme>
  testId: string
  icon: IconName
  label: string
  open: boolean
  indent: number
  onToggle: () => void
  /** A double click. */
  onOpen?: () => void
  onMenu: (event: EventPayload) => void
}) {
  return (
    <Button
      testId={props.testId}
      tabIndex={0}
      onClick={(event) => {
        // Both clicks of a double click toggle, which leaves the row as it was.
        props.onToggle()
        if (event.clickCount === 2) props.onOpen?.()
      }}
      onMouseDown={(event) => {
        if (event.button === 2) props.onMenu(event)
      }}
      style={{
        height: 26,
        flexShrink: 0,
        justifyContent: "flex-start",
        gap: 6,
        paddingLeft: 5 + props.indent,
        paddingRight: 6,
        paddingTop: 0,
        paddingBottom: 0,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: "transparent",
        backgroundColor: "transparent",
        hover: { backgroundColor: props.theme().hoverBg },
        focusVisible: { borderColor: props.theme().accentText },
      }}
    >
      <Icon
        name={props.open ? "chevronDown" : "chevronRight"}
        colour={props.theme().textFaint}
        size={12}
      />
      <Icon
        name={props.icon}
        colour={props.open ? props.theme().accentText : props.theme().textMuted}
      />
      <Text
        style={{ ...ONE_LINE, flexGrow: 1, width: 0, fontSize: 13, color: props.theme().text }}
      >
        {props.label}
      </Text>
    </Button>
  )
}

/** A column, index or constraint: a name with its details at the right. */
export function MemberRow(props: {
  theme: Accessor<ShellTheme>
  indent?: number
  icon: IconName
  accent?: boolean
  label: string
  detail: string
}) {
  return (
    <View
      style={{
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        height: 22,
        flexShrink: 0,
        gap: 6,
        paddingLeft: props.indent ?? 38,
        paddingRight: 8,
      }}
    >
      <Icon
        name={props.icon}
        colour={props.accent ? props.theme().accentText : props.theme().textFaint}
        size={12}
      />
      <Text
        style={{
          ...ONE_LINE,
          flexGrow: 1,
          width: 0,
          fontFamily: MONO_FONT,
          fontSize: 11,
          color: props.theme().text,
        }}
      >
        {props.label}
      </Text>
      <Text
        style={{ ...ONE_LINE, maxWidth: 130, fontSize: 11, color: props.theme().textFaint }}
      >
        {props.detail}
      </Text>
    </View>
  )
}

export function SchemaBrowser(props: SchemaBrowserProps) {
  const copyName = (name: string) => {
    if (props.onCopyName) {
      props.onCopyName(name)
      return
    }
    try {
      writeClipboardText(name)
    } catch {
      // Clipboard unavailable outside live Solo runtime
    }
  }

  const openMenu = (target: SchemaContextTarget, event: EventPayload) => {
    const items = getSchemaContextMenuItems(target, {
      onOpen: props.onOpen,
      onCopyName: copyName,
      onBackUp: props.onBackUp,
      onDiagram: props.onDiagram,
      onGenerate: props.onGenerate,
    })
    showMenu(event, [items])
  }

  const state = () => props.controller.state()

  return (
    <View
      testId="schema-browser"
      style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}
    >
      <SectionHeading theme={props.theme} title="Schema">
        <IconButton
          theme={props.theme}
          testId="schema-refresh-button"
          icon="refresh"
          label="Refresh schema"
          onClick={() => void props.controller.refresh()}
        />
      </SectionHeading>

      <Show when={state().error}>
        <Notice theme={props.theme} testId="schema-error" text={state().error!} />
      </Show>
      <Show when={state().loadingSchemas && state().schemas.length === 0}>
        <Text style={{ fontSize: 12, paddingLeft: 8, color: props.theme().textMuted }}>
          Loading…
        </Text>
      </Show>

      <For each={state().schemas}>
        {(schema) => {
          const isExpanded = () => state().expandedSchemas.has(schema)
          const objects = () => state().objectsBySchema[schema] ?? []

          return (
            <View style={{ display: "flex", flexDirection: "column" }}>
              <TreeRow
                theme={props.theme}
                testId={`schema-node-${schema}`}
                icon="schema"
                label={schema}
                open={isExpanded()}
                indent={0}
                onToggle={() => void props.controller.toggleSchema(schema)}
                onMenu={(event) => openMenu({ kind: "schema", schema }, event)}
              />

              <Show when={isExpanded()}>
                <For each={objects()}>
                  {(obj) => {
                    const key = objectKey(schema, obj.name)
                    const objExpanded = () => state().expandedObjects.has(key)
                    const detail = () => state().detailsByObject[key]

                    return (
                      <View style={{ display: "flex", flexDirection: "column" }}>
                        <TreeRow
                          theme={props.theme}
                          testId={`object-node-${schema}.${obj.name}`}
                          icon={KIND_ICONS[obj.kind] ?? "table"}
                          label={obj.name}
                          open={objExpanded()}
                          indent={14}
                          onToggle={() => void props.controller.toggleObject(schema, obj.name)}
                          onOpen={() => {
                            if (hasRows(obj.kind)) {
                              props.onOpen?.({ schema, name: obj.name, kind: obj.kind })
                            }
                          }}
                          onMenu={(event) =>
                            openMenu(
                              { kind: "object", schema, name: obj.name, objectKind: obj.kind },
                              event,
                            )
                          }
                        />

                        <Show when={objExpanded() && detail()}>
                          <For each={detail()?.columns ?? []}>
                            {(col) => (
                              <MemberRow
                                theme={props.theme}
                                icon={col.primaryKey ? "key" : "column"}
                                accent={col.primaryKey}
                                label={col.name}
                                detail={`${col.type}${col.nullable ? "" : " not null"}`}
                              />
                            )}
                          </For>
                          <For each={detail()?.indexes ?? []}>
                            {(idx) => (
                              <MemberRow
                                theme={props.theme}
                                icon="index"
                                label={idx.name}
                                detail={`${idx.unique ? "unique " : ""}(${idx.columns.join(", ")})`}
                              />
                            )}
                          </For>
                          <For each={detail()?.constraints ?? []}>
                            {(con) => (
                              <MemberRow
                                theme={props.theme}
                                icon="constraint"
                                label={con.name}
                                detail={`${con.kind} (${con.columns.join(", ")})`}
                              />
                            )}
                          </For>
                        </Show>
                      </View>
                    )
                  }}
                </For>
              </Show>
            </View>
          )
        }}
      </For>
    </View>
  )
}
