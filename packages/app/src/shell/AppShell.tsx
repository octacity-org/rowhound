import { createSignal, For, Show, type Accessor } from "solid-js"
import {
  Button,
  createSystemAppearance,
  registerApplicationCommand,
  Text,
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
import { getShellTheme, type ShellTheme } from "./theme"

export interface AppShellProps {
  /** Override system appearance (defaults to Solo's `createSystemAppearance()`). */
  appearance?: Accessor<SystemAppearance>
  /** Override platform detection (defaults to `process.platform`). */
  platform?: string
  handlers?: ShellCommandHandlers
  availability?: ShellCommandAvailability
  connections?: SoloSolidNode
  schema?: SoloSolidNode
  editor?: SoloSolidNode
  results?: SoloSolidNode
  status?: SoloSolidNode
}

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
        backgroundColor: props.theme().menuBarBg,
        borderBottomWidth: 1,
        borderColor: props.theme().border,
      }}
    >
      <For each={groups}>
        {(group) => (
          <View style={{ position: "relative" }}>
            <Button
              testId={`menu-trigger-${group.menu}`}
              onClick={() => setOpenMenu((prev) => (prev === group.menu ? null : group.menu))}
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

            <Show when={openMenu() === group.menu}>
              <View
                testId={`menu-dropdown-${group.menu}`}
                style={{
                  position: "absolute",
                  top: 28,
                  left: 0,
                  minWidth: 220,
                  padding: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: props.theme().border,
                  backgroundColor: props.theme().menuDropdownBg,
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
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          color: isCommandEnabled(cmd)
                            ? props.theme().text
                            : props.theme().textMuted,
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
              </View>
            </Show>
          </View>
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
  const [resultsOpen, setResultsOpen] = createSignal(true)

  const commands = createAppCommands(
    {
      ...props.handlers,
      onToggleSidebar: () => {
        setSidebarOpen((v) => !v)
        props.handlers?.onToggleSidebar?.()
      },
      onToggleResults: () => {
        setResultsOpen((v) => !v)
        props.handlers?.onToggleResults?.()
      },
    },
    props.availability,
  )

  for (const command of commands) {
    try {
      registerApplicationCommand(command)
    } catch {
      // Renderer without application command capability (e.g. minimal mock)
    }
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
      }}
    >
      <Show when={shouldDrawInWindowMenuBar(platform)}>
        <InWindowMenuBar commands={commands} platform={platform} theme={theme} />
      </Show>

      <View
        style={{
          flexGrow: 1,
          display: "flex",
          flexDirection: "row",
          minHeight: 0,
        }}
      >
        <Show when={sidebarOpen()}>
          <View
            testId="sidebar-pane"
            style={{
              width: 260,
              display: "flex",
              flexDirection: "column",
              backgroundColor: theme().sidebarBg,
              borderRightWidth: 1,
              borderColor: theme().border,
            }}
          >
            <View
              testId="connections-section"
              style={{
                flexGrow: 1,
                padding: 10,
                borderBottomWidth: 1,
                borderColor: theme().border,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "bold", color: theme().textMuted }}>
                CONNECTIONS
              </Text>
              {props.connections ?? (
                <Text style={{ fontSize: 12, color: theme().textMuted }}>
                  No connections yet
                </Text>
              )}
            </View>

            <View
              testId="schema-section"
              style={{
                flexGrow: 2,
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "bold", color: theme().textMuted }}>
                SCHEMA
              </Text>
              {props.schema ?? (
                <Text style={{ fontSize: 12, color: theme().textMuted }}>
                  Select a connection to browse schema
                </Text>
              )}
            </View>
          </View>
        </Show>

        <View
          testId="workspace-pane"
          style={{
            flexGrow: 1,
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
            backgroundColor: theme().surface,
          }}
        >
          <View
            testId="editor-pane"
            style={{
              flexGrow: 1,
              padding: 12,
              borderBottomWidth: resultsOpen() ? 1 : 0,
              borderColor: theme().border,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "bold", color: theme().textMuted }}>
              SQL EDITOR
            </Text>
            {props.editor ?? (
              <Text style={{ fontSize: 13, color: theme().textMuted }}>
                Write SQL and press {formatShortcut("cmd-enter", platform)} to run
              </Text>
            )}
          </View>

          <Show when={resultsOpen()}>
            <View
              testId="results-pane"
              style={{
                flexGrow: 1,
                padding: 12,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "bold", color: theme().textMuted }}>
                RESULTS
              </Text>
              {props.results ?? (
                <Text style={{ fontSize: 12, color: theme().textMuted }}>
                  Run a query to see results
                </Text>
              )}
            </View>
          </Show>
        </View>
      </View>

      <View
        testId="status-bar"
        style={{
          height: 24,
          paddingLeft: 10,
          paddingRight: 10,
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: theme().statusBarBg,
          borderTopWidth: 1,
          borderColor: theme().border,
        }}
      >
        {props.status ?? <Text style={{ fontSize: 11, color: theme().textMuted }}>Ready</Text>}
        <Text style={{ fontSize: 11, color: theme().textMuted }}>
          Theme: {appearance()}
        </Text>
      </View>
    </View>
  )
}
