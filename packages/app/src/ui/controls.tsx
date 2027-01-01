import { Show, type Accessor } from "solid-js"
import {
  Button,
  Text,
  Tooltip,
  View,
  type EventPayload,
  type SoloSolidNode,
  type StyleDesc,
} from "@solo/solid"
import { readableOn, soloTheme, type ShellTheme } from "../shell/theme"
import { Icon, type IconName } from "./Icon"

type Theme = Accessor<ShellTheme>

/** One line that ends in "…" when it does not fit. */
export const ONE_LINE: StyleDesc = {
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  overflow: "hidden",
}

/** For an element with a background inside a drop target, which it would otherwise cover. */
export const PASS_DROPS: StyleDesc = { pointerEvents: "none" }

export interface ActionButtonProps {
  theme: Theme
  label: string
  onClick: () => void
  /** "primary" is the one main action of a surface. */
  kind?: "primary" | "plain" | "danger"
  icon?: IconName
  /** A shortcut, already formatted for the platform. */
  hint?: string
  disabled?: boolean
  testId?: string
}

export function ActionButton(props: ActionButtonProps) {
  const theme = () => props.theme()
  const colour = () => {
    if (props.disabled) return theme().textFaint
    if (props.kind === "primary") return theme().onAccent
    return props.kind === "danger" ? theme().danger : theme().text
  }
  const filled = () => props.kind === "primary" && !props.disabled
  return (
    <Button
      testId={props.testId}
      tabIndex={props.disabled ? undefined : 0}
      onClick={() => {
        if (!props.disabled) props.onClick()
      }}
      style={{
        height: 28,
        flexShrink: 0,
        gap: 6,
        paddingLeft: 11,
        paddingRight: 11,
        paddingTop: 0,
        paddingBottom: 0,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: filled() ? theme().accent : theme().inputBorder,
        backgroundColor: filled() ? theme().accent : "transparent",
        cursor: props.disabled ? "default" : "pointer",
        hover: props.disabled
          ? {}
          : { backgroundColor: filled() ? theme().accentHover : theme().hoverBg },
        focusVisible: { borderColor: filled() ? theme().text : theme().accentText },
      }}
    >
      <Show when={props.icon}>
        <Icon name={props.icon!} colour={colour()} size={13} />
      </Show>
      <Text style={{ fontSize: 12, fontWeight: 500, whiteSpace: "nowrap", color: colour() }}>
        {props.label}
      </Text>
      <Show when={props.hint}>
        <Text
          style={{
            fontSize: 11,
            whiteSpace: "nowrap",
            color: filled() ? theme().onAccent : theme().textMuted,
          }}
        >
          {props.hint}
        </Text>
      </Show>
    </Button>
  )
}

export function IconButton(props: {
  theme: Theme
  icon: IconName
  /** Shown as a tooltip. */
  label: string
  onClick: () => void
  size?: number
  /** Lets a drop on the button reach the drop target around it. */
  passDrops?: boolean
  testId?: string
}) {
  return (
    <Tooltip content={props.label} side="bottom" theme={soloTheme(props.theme())}>
      <Button
        testId={props.testId}
        tabIndex={0}
        onClick={() => props.onClick()}
        style={{
          ...(props.passDrops ? PASS_DROPS : {}),
          width: props.size ?? 24,
          height: props.size ?? 24,
          flexShrink: 0,
          paddingLeft: 0,
          paddingRight: 0,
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
        <Icon name={props.icon} colour={props.theme().textMuted} />
      </Button>
    </Tooltip>
  )
}

/** A connection's label, filled with its colour. */
export function LabelChip(props: { theme: Theme; label: string; colour: string | null }) {
  const fill = () => props.colour ?? props.theme().selectedBg
  return (
    <View
      style={{
        ...PASS_DROPS,
        flexShrink: 0,
        paddingLeft: 5,
        paddingRight: 5,
        paddingTop: 1,
        paddingBottom: 1,
        borderRadius: 3,
        backgroundColor: fill(),
      }}
    >
      <Text style={{ fontSize: 10, fontWeight: 700, whiteSpace: "nowrap", color: readableOn(fill()) }}>
        {props.label}
      </Text>
    </View>
  )
}

/** A sidebar section's title with its actions. */
export function SectionHeading(props: {
  theme: Theme
  title: string
  onMouseDown?: (event: EventPayload) => void
  children?: SoloSolidNode
}) {
  return (
    <View
      onMouseDown={props.onMouseDown}
      style={{
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        height: 28,
        flexShrink: 0,
        paddingLeft: 8,
        gap: 2,
      }}
    >
      <Text
        style={{ flexGrow: 1, fontSize: 12, fontWeight: 600, color: props.theme().textMuted }}
      >
        {props.title}
      </Text>
      {props.children}
    </View>
  )
}

/** An error or another message that needs attention. */
export function Notice(props: { theme: Theme; text: string; testId?: string }) {
  return (
    <View
      style={{
        flexShrink: 0,
        paddingLeft: 10,
        paddingRight: 8,
        paddingTop: 6,
        paddingBottom: 6,
        borderLeftWidth: 3,
        borderColor: props.theme().danger,
      }}
    >
      <Text
        testId={props.testId}
        style={{ fontSize: 12, lineHeight: 17, color: props.theme().danger }}
      >
        {props.text}
      </Text>
    </View>
  )
}

export function Field(props: {
  theme: Theme
  label: string
  required?: boolean
  children?: SoloSolidNode
}) {
  return (
    <View style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <Text style={{ fontSize: 12, color: props.theme().textMuted }}>
        {props.required ? `${props.label} (required)` : props.label}
      </Text>
      {props.children}
    </View>
  )
}

export interface TextFieldProps {
  theme: Theme
  value: string
  onChange: (value: string) => void
  /** Runs when Enter is pressed. */
  onSubmit?: () => void
  placeholder?: string
  /** Draws a bullet for each character, for passwords. */
  masked?: boolean
  testId?: string
}

export function TextField(props: TextFieldProps) {
  return (
    <input
      testId={props.testId}
      value={props.value}
      placeholder={props.placeholder}
      masked={props.masked}
      onChange={(event) => props.onChange(event.value ?? "")}
      onSubmit={() => props.onSubmit?.()}
      theme={soloTheme(props.theme())}
      style={{
        height: 30,
        flexGrow: 1,
        minWidth: 0,
        paddingLeft: 9,
        paddingRight: 9,
        borderWidth: 1,
        borderRadius: 6,
        borderColor: props.theme().inputBorder,
        backgroundColor: props.theme().bg,
        fontSize: 13,
        color: props.theme().text,
        focus: { borderColor: props.theme().accentText },
      }}
    />
  )
}
