import { For, Show, type Accessor } from "solid-js"
import { Text, View } from "@solo/solid"
import { MONO_FONT, type ShellTheme } from "../shell/theme"
import { ONE_LINE } from "../ui/controls"
import type { CompletionItem } from "./completion"

const VISIBLE_ROWS = 9
const ROW_HEIGHT = 24

export interface CompletionListProps {
  theme: Accessor<ShellTheme>
  items: readonly CompletionItem[]
  selected: number
  /** Below the caret, in window coordinates. */
  position: { x: number; y: number }
  onAccept: (index: number) => void
  onClose: () => void
}

/** The completion list at the caret. The editor keeps the focus and handles the keys. */
export function CompletionList(props: CompletionListProps) {
  const theme = () => props.theme()
  /** The rows around the selected one. */
  const first = () =>
    Math.max(
      0,
      Math.min(props.selected - VISIBLE_ROWS + 2, props.items.length - VISIBLE_ROWS),
    )
  const rows = () =>
    props.items.slice(first(), first() + VISIBLE_ROWS).map((item, i) => ({ item, index: first() + i }))
  return (
    <anchored position={props.position} anchor="topLeft" deferred priority={1}>
      <div
        testId="completion-list"
        onMouseDownOutside={() => props.onClose()}
        style={{
          display: "flex",
          flexDirection: "column",
          width: 340,
          padding: 4,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme().border,
          backgroundColor: theme().raisedBg,
        }}
      >
        <For each={rows()}>
          {(row) => (
            <View
              testId={`completion-${row.index}`}
              onClick={() => props.onAccept(row.index)}
              style={{
                display: "flex",
                flexDirection: "row",
                alignItems: "center",
                height: ROW_HEIGHT,
                gap: 12,
                paddingLeft: 8,
                paddingRight: 8,
                borderRadius: 5,
                cursor: "pointer",
                backgroundColor: row.index === props.selected ? theme().selectedBg : "transparent",
              }}
            >
              <Text
                style={{
                  ...ONE_LINE,
                  flexGrow: 1,
                  width: 0,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                  color: row.item.kind === "keyword" ? theme().syntax.keyword : theme().text,
                }}
              >
                {row.item.label}
              </Text>
              <Show when={row.item.detail}>
                <Text style={{ ...ONE_LINE, fontSize: 11, color: theme().textMuted }}>
                  {row.item.detail}
                </Text>
              </Show>
            </View>
          )}
        </For>
      </div>
    </anchored>
  )
}
