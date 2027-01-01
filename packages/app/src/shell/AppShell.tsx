import { createSignal, For, Show, type Accessor } from "solid-js"
import {
  Button,
  createSystemAppearance,
  Popover,
  registerApplicationCommand,
  Text,
  Tooltip,
  View,
  type ApplicationCommand,
  type SoloSolidNode,
  type SystemAppearance,
} from "@solo/solid"
import {
  createAppCommands,
  currentPlatform,
  formatShortcut,
  groupCommandsByMenu,
  shouldDrawInWindowMenuBar,
  type ShellCommandAvailability,
  type ShellCommandHandlers,
} from "./commands"
import { LogoMark } from "../ui/Icon"
import { Splitter } from "../ui/Splitter"
import { getShellTheme, soloTheme, type ShellTheme } from "./theme"

export interface AppShellProps {
  /** Override system appearance (defaults to Solo's `createSystemAppearance()`). */
  appearance?: Accessor<SystemAppearance>
  /** Override platform detection (defaults to `process.platform`). */
  platform?: string
  /** True while the window is in full screen, where macOS hides the window buttons. */
  fullscreen?: Accessor<boolean>
  handlers?: ShellCommandHandlers
  availability?: ShellCommandAvailability
  /** The list of connections. `compact` is true while the sidebar is closed to a narrow strip. */
  connections?: (compact: Accessor<boolean>) => SoloSolidNode
  schema?: SoloSolidNode
  /** The strip above the editor, which is also the window's title bar on macOS. */
  header?: SoloSolidNode
  /** Tints the strip above the editor. */
  headerColour?: Accessor<string>
  /** Takes the place of the editor and the results while it is set. */
  welcome?: Accessor<SoloSolidNode | null>
  /** Shown instead of the editor and the results, which stay as they are, while `covered`. */
  cover?: SoloSolidNode
  covered?: Accessor<boolean>
  editor?: SoloSolidNode
  results?: SoloSolidNode
  status?: SoloSolidNode
  dialogs?: SoloSolidNode
}

const HEADER_HEIGHT = 46
/** Room for the macOS window buttons, which sit inside the app's own title bar. */
const TRAFFIC_LIGHTS_WIDTH = 82
const TRAFFIC_LIGHTS_HEIGHT = 38
/** The closed sidebar's width where no window buttons need room. */
const CLOSED_SIDEBAR_WIDTH = 60

function isCommandEnabled(command: ApplicationCommand): boolean {
  if (typeof command.enabled === "function") return command.enabled()
  return command.enabled ?? true
}

function InWindowMenuBar(props: {
  commands: readonly ApplicationCommand[]
  platform: string
  theme: Accessor<ShellTheme>
}) {
  const [openMenu, setOpenMenu] = createSignal<string | null>(null)
  const groups = groupCommandsByMenu(props.commands)

  return (
    <View
      testId="in-window-menu-bar"
      style={{
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        height: 30,
        paddingLeft: 8,
        paddingRight: 8,
        gap: 4,
        backgroundColor: props.theme().sidebarBg,
        borderBottomWidth: 1,
        borderColor: props.theme().border,
      }}
    >
      <For each={groups}>
        {(group) => (
          <Popover
            open={openMenu() === group.menu}
            onOpenChange={(next) => setOpenMenu(next ? group.menu : null)}
            side="bottom"
            align="start"
            testId={`menu-dropdown-${group.menu}`}
            theme={soloTheme(props.theme())}
            trigger={
              <Button
                testId={`menu-trigger-${group.menu}`}
                style={{
                  paddingLeft: 8,
                  paddingRight: 8,
                  paddingTop: 4,
                  paddingBottom: 4,
                  borderRadius: 4,
                  backgroundColor:
                    openMenu() === group.menu ? props.theme().hoverBg : "transparent",
                }}
              >
                <Text style={{ fontSize: 12, color: props.theme().text }}>{group.menu}</Text>
              </Button>
            }
            style={{
              minWidth: 220,
              padding: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: props.theme().border,
              backgroundColor: props.theme().raisedBg,
              display: "flex",
              flexDirection: "column",
              gap: 2,
            }}
          >
            <For each={group.commands}>
              {(cmd) => (
                <Button
                  testId={`menu-item-${cmd.id}`}
                  onClick={() => {
                    if (!isCommandEnabled(cmd)) return
                    setOpenMenu(null)
                    cmd.run()
                  }}
                  style={{
                    display: "flex",
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    paddingLeft: 8,
                    paddingRight: 8,
                    paddingTop: 5,
                    paddingBottom: 5,
                    borderRadius: 4,
                    backgroundColor: "transparent",
                    hover: isCommandEnabled(cmd)
                      ? { backgroundColor: props.theme().hoverBg }
                      : {},
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      color: isCommandEnabled(cmd)
                        ? props.theme().text
                        : props.theme().textFaint,
                    }}
                  >
                    {cmd.label}
                  </Text>
                  <Show when={cmd.shortcut}>
                    <Text style={{ fontSize: 11, color: props.theme().textMuted }}>
                      {formatShortcut(cmd.shortcut!, props.platform)}
                    </Text>
                  </Show>
                </Button>
              )}
            </For>
          </Popover>
        )}
      </For>
    </View>
  )
}

export function AppShell(props: AppShellProps) {
  const appearance = props.appearance ?? createSystemAppearance()
  const platform = props.platform ?? currentPlatform()
  const theme = () => getShellTheme(appearance())

  const [sidebarOpen, setSidebarOpen] = createSignal(true)
  const compact = () => !sidebarOpen()
  const [resultsOpen, setResultsOpen] = createSignal(true)
  const [sidebarWidth, setSidebarWidth] = createSignal(264)
  /** The editor's part of the height it shares with the results. */
  const [editorShare, setEditorShare] = createSignal(0.42)
  let panes = { top: 0, height: 0 }
  const showsWindowButtons = () => platform === "darwin" && !props.fullscreen?.()

  const toggleSidebar = () => {
    setSidebarOpen((v) => !v)
    props.handlers?.onToggleSidebar?.()
  }

  const commands = createAppCommands(
    {
      ...props.handlers,
      onToggleSidebar: toggleSidebar,
      onToggleResults: () => {
        setResultsOpen((v) => !v)
        props.handlers?.onToggleResults?.()
      },
    },
    props.availability,
  )

  for (const command of commands) {
    registerApplicationCommand(command)
  }

  return (
    <View
      testId="app-shell"
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        backgroundColor: theme().bg,
        // Text without a colour of its own inherits this; the native default is black.
        color: theme().text,
      }}
    >
      <Show when={shouldDrawInWindowMenuBar(platform)}>
        <InWindowMenuBar commands={commands} platform={platform} theme={theme} />
      </Show>

      <View
        style={{
          flexGrow: 1,
          height: 0,
          display: "flex",
          flexDirection: "row",
          minHeight: 0,
        }}
      >
        <View
          testId="sidebar-pane"
          style={{
            width: sidebarOpen()
              ? sidebarWidth()
              : showsWindowButtons()
                ? TRAFFIC_LIGHTS_WIDTH
                : CLOSED_SIDEBAR_WIDTH,
            flexShrink: 0,
            display: "flex",
            flexDirection: "column",
            backgroundColor: theme().sidebarBg,
            borderRightWidth: sidebarOpen() ? 0 : 1,
            borderColor: theme().border,
          }}
        >
          <Show when={showsWindowButtons()}>
            <View
              testId="window-buttons"
              windowDragRegion
              style={{ height: TRAFFIC_LIGHTS_HEIGHT, flexShrink: 0 }}
            />
          </Show>
          <View
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: sidebarOpen() ? "flex-start" : "center",
              height: HEADER_HEIGHT,
              flexShrink: 0,
              paddingLeft: sidebarOpen() ? 9 : 0,
            }}
          >
            <Tooltip
              content={`${sidebarOpen() ? "Close" : "Open"} the sidebar (${formatShortcut("cmd-b", platform)})`}
              side="bottom"
              theme={soloTheme(theme())}
            >
              <Button
                testId="sidebar-toggle"
                tabIndex={0}
                onClick={toggleSidebar}
                style={{
                  height: 36,
                  gap: 8,
                  paddingLeft: 6,
                  paddingRight: sidebarOpen() ? 10 : 6,
                  paddingTop: 0,
                  paddingBottom: 0,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: "transparent",
                  backgroundColor: "transparent",
                  hover: { backgroundColor: theme().hoverBg },
                  focusVisible: { borderColor: theme().accentText },
                }}
              >
                <LogoMark size={26} colour={theme().text} />
                <Show when={sidebarOpen()}>
                  <Text style={{ fontSize: 14, fontWeight: 700, color: theme().text }}>
                    Rowhound
                  </Text>
                </Show>
              </Button>
            </Tooltip>
            <Show when={sidebarOpen()}>
              <View windowDragRegion style={{ flexGrow: 1, height: "100%" }} />
            </Show>
          </View>

          <View
            testId="connections-section"
            style={{
              ...(sidebarOpen()
                ? { maxHeight: 320, flexShrink: 0 }
                : { flexGrow: 1, height: 0, minHeight: 0 }),
              overflowY: "scroll",
              padding: 8,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {props.connections?.(compact) ?? (
              <Text style={{ fontSize: 12, color: theme().textMuted }}>No connections yet</Text>
            )}
          </View>

          <Show when={sidebarOpen()}>
            <View
              style={{
                height: 1,
                flexShrink: 0,
                marginLeft: 16,
                marginRight: 11,
                backgroundColor: theme().border,
              }}
            />

            <View
              testId="schema-section"
              style={{
                flexGrow: 1,
                height: 0,
                minHeight: 0,
                overflowY: "scroll",
                padding: 8,
                display: "flex",
                flexDirection: "column",
              }}
            >
              {props.schema ?? (
                <Text style={{ fontSize: 12, color: theme().textMuted }}>
                  Select a connection to browse schema
                </Text>
              )}
            </View>
          </Show>
        </View>
        <Show when={sidebarOpen()}>
          <Splitter
            testId="sidebar-splitter"
            theme={theme}
            direction="row"
            onDrag={(x) => setSidebarWidth(Math.min(480, Math.max(200, Math.round(x))))}
          />
        </Show>

        <View
          testId="workspace-pane"
          style={{
            flexGrow: 1,
            width: 0,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <View
            testId="header"
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              height: HEADER_HEIGHT,
              flexShrink: 0,
              paddingLeft: 14,
              paddingRight: 10,
              backgroundColor: props.headerColour?.() ?? theme().bg,
            }}
          >
            {props.header ?? <View windowDragRegion style={{ flexGrow: 1, height: "100%" }} />}
          </View>

          <Show
            when={!props.welcome?.()}
            fallback={
              <View style={{ display: "flex", flexGrow: 1, height: 0, minHeight: 0 }}>
                {props.welcome?.()}
              </View>
            }
          >
            <Show when={props.covered?.()}>
              <View
                testId="cover-pane"
                style={{ display: "flex", flexDirection: "column", flexGrow: 1, height: 0, minHeight: 0 }}
              >
                {props.cover}
              </View>
            </Show>
            <View
              onLayout={(event) => {
                panes = { top: event.y ?? 0, height: event.height ?? 0 }
              }}
              style={{
                flexGrow: props.covered?.() ? 0 : 1,
                height: 0,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              <View
                testId="editor-pane"
                style={{
                  flexGrow: resultsOpen() ? editorShare() : 1,
                  height: 0,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                {props.editor ?? (
                  <Text style={{ fontSize: 13, color: theme().textMuted, padding: 14 }}>
                    {`Write SQL and press ${formatShortcut("cmd-enter", platform)} to run`}
                  </Text>
                )}
              </View>

              <Show when={resultsOpen()}>
                <Splitter
                  testId="results-splitter"
                  theme={theme}
                  direction="column"
                  onDrag={(y) => {
                    if (panes.height === 0) return
                    setEditorShare(Math.min(0.85, Math.max(0.15, (y - panes.top) / panes.height)))
                  }}
                />
                <View
                  testId="results-pane"
                  style={{
                    flexGrow: 1 - editorShare(),
                    height: 0,
                    minHeight: 0,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {props.results ?? (
                    <Text style={{ fontSize: 12, color: theme().textMuted, padding: 14 }}>
                      Run a query to see results
                    </Text>
                  )}
                </View>
              </Show>
            </View>
          </Show>
        </View>
      </View>

      <View
        testId="status-bar"
        style={{
          height: 26,
          flexShrink: 0,
          paddingLeft: 14,
          paddingRight: 14,
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: theme().sidebarBg,
          borderTopWidth: 1,
          borderColor: theme().border,
        }}
      >
        {props.status ?? <Text style={{ fontSize: 11, color: theme().textMuted }}>Ready</Text>}
      </View>
      {props.dialogs}
    </View>
  )
}
