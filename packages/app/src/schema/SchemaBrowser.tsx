import { For, Show } from "solid-js"
import {
  Button,
  createContextMenu,
  Text,
  View,
  writeClipboardText,
  type EventPayload,
} from "@solo/solid"
import {
  getSchemaContextMenuItems,
  objectKey,
  type DbObjectKind,
  type SchemaContextTarget,
  type SchemaTreeController,
} from "./schema-tree"

export interface SchemaBrowserProps {
  controller: SchemaTreeController
  quoteIdentifier?: (name: string) => string
  onSelectTop100?: (sql: string) => void
  onCopyName?: (name: string) => void
  textColor?: string
  mutedColor?: string
  borderColor?: string
}

function objectKindBadge(kind: DbObjectKind): string {
  switch (kind) {
    case "table":
      return "T"
    case "view":
      return "V"
    case "materialized-view":
      return "MV"
    default:
      return "O"
  }
}

export function SchemaBrowser(props: SchemaBrowserProps) {
  const textColor = () => props.textColor ?? "#e6ebf2"
  const mutedColor = () => props.mutedColor ?? "#8f9aa8"
  const borderColor = () => props.borderColor ?? "#2a313c"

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
      quoteIdentifier: props.quoteIdentifier,
      onSelectTop100: props.onSelectTop100,
      onCopyName: copyName,
    })
    try {
      const menu = createContextMenu(
        items.map((item) => ({ id: item.id, label: item.label })),
        (selectedId) => {
          items.find((item) => item.id === selectedId)?.run()
        },
      )
      void menu
        .show(event)
        .catch((error) => {
          console.error("Failed to open schema context menu:", error)
        })
        .finally(() => menu.dispose())
    } catch {
      // Renderer without native context menu capability (e.g. minimal test mock)
    }
  }

  return (
    <View
      testId="schema-browser"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        flexGrow: 1,
      }}
    >
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingBottom: 4,
          borderBottomWidth: 1,
          borderColor: borderColor(),
        }}
      >
        <Text style={{ fontSize: 11, fontWeight: "bold", color: mutedColor() }}>SCHEMAS</Text>
        <Button
          testId="schema-refresh-button"
          onClick={() => void props.controller.refresh()}
          style={{
            paddingLeft: 6,
            paddingRight: 6,
            paddingTop: 2,
            paddingBottom: 2,
            borderRadius: 4,
            backgroundColor: "transparent",
          }}
        >
          <Text style={{ fontSize: 11, color: mutedColor() }}>Refresh</Text>
        </Button>
      </View>

      <Show when={props.controller.state().error}>
        <Text testId="schema-error" style={{ fontSize: 11, color: "#ef4444" }}>
          {props.controller.state().error}
        </Text>
      </Show>

      <For each={props.controller.state().schemas}>
        {(schema) => {
          const isExpanded = () => props.controller.state().expandedSchemas.has(schema)
          const objects = () => props.controller.state().objectsBySchema[schema] ?? []

          return (
            <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <Button
                testId={`schema-node-${schema}`}
                onClick={() => void props.controller.toggleSchema(schema)}
                onMouseDown={(event) => {
                  if (event.button === 2) {
                    openMenu({ kind: "schema", schema }, event)
                  }
                }}
                style={{
                  display: "flex",
                  flexDirection: "row",
                  justifyContent: "flex-start",
                  paddingLeft: 4,
                  paddingRight: 4,
                  paddingTop: 3,
                  paddingBottom: 3,
                  backgroundColor: "transparent",
                }}
              >
                <Text style={{ fontSize: 12, color: textColor() }}>
                  {isExpanded() ? "▾" : "▸"} {schema}
                </Text>
              </Button>

              <Show when={isExpanded()}>
                <View
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    paddingLeft: 12,
                    gap: 2,
                  }}
                >
                  <For each={objects()}>
                    {(obj) => {
                      const key = objectKey(schema, obj.name)
                      const objExpanded = () => props.controller.state().expandedObjects.has(key)
                      const detail = () => props.controller.state().detailsByObject[key]

                      return (
                        <View style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <Button
                            testId={`object-node-${schema}.${obj.name}`}
                            onClick={() => void props.controller.toggleObject(schema, obj.name)}
                            onMouseDown={(event) => {
                              if (event.button === 2) {
                                openMenu(
                                  {
                                    kind: "object",
                                    schema,
                                    name: obj.name,
                                    objectKind: obj.kind,
                                  },
                                  event,
                                )
                              }
                            }}
                            style={{
                              display: "flex",
                              flexDirection: "row",
                              justifyContent: "flex-start",
                              gap: 6,
                              paddingLeft: 4,
                              paddingRight: 4,
                              paddingTop: 2,
                              paddingBottom: 2,
                              backgroundColor: "transparent",
                            }}
                          >
                            <Text style={{ fontSize: 12, color: textColor() }}>
                              {objExpanded() ? "▾" : "▸"} [{objectKindBadge(obj.kind)}] {obj.name}
                            </Text>
                          </Button>

                          <Show when={objExpanded() && detail()}>
                            <View
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                paddingLeft: 14,
                                gap: 2,
                              }}
                            >
                              <Text style={{ fontSize: 10, color: mutedColor() }}>Columns</Text>
                              <For each={detail()?.columns ?? []}>
                                {(col) => (
                                  <Text style={{ fontSize: 11, color: textColor() }}>
                                    {col.primaryKey ? "🔑 " : ""}
                                    {col.name}: {col.type}
                                    {col.nullable ? "" : " NOT NULL"}
                                  </Text>
                                )}
                              </For>

                              <Show when={(detail()?.indexes.length ?? 0) > 0}>
                                <Text style={{ fontSize: 10, color: mutedColor() }}>Indexes</Text>
                                <For each={detail()?.indexes ?? []}>
                                  {(idx) => (
                                    <Text style={{ fontSize: 11, color: textColor() }}>
                                      {idx.unique ? "UNIQUE " : ""}
                                      {idx.name} ({idx.columns.join(", ")})
                                    </Text>
                                  )}
                                </For>
                              </Show>

                              <Show when={(detail()?.constraints.length ?? 0) > 0}>
                                <Text style={{ fontSize: 10, color: mutedColor() }}>
                                  Constraints
                                </Text>
                                <For each={detail()?.constraints ?? []}>
                                  {(con) => (
                                    <Text style={{ fontSize: 11, color: textColor() }}>
                                      [{con.kind}] {con.name} ({con.columns.join(", ")})
                                    </Text>
                                  )}
                                </For>
                              </Show>
                            </View>
                          </Show>
                        </View>
                      )
                    }}
                  </For>
                </View>
              </Show>
            </View>
          )
        }}
      </For>
    </View>
  )
}
